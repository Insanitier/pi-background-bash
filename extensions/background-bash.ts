import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { openSync, closeSync, fstatSync, readSync, unlinkSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { StringEnum } from "@earendil-works/pi-ai";
import {
  keyHint,
  truncateToVisualLines,
  type ExtensionAPI,
  type ExtensionUIContext,
} from "@earendil-works/pi-coding-agent";
import { Box, Text, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { showLiveLog } from "../lib/live-log.ts";

// ── Constants ──────────────────────────────────────────────────────────────
const ROOT_DIR = join(tmpdir(), "pi-background-bash");
// Every excerpt is the head and the tail of the log, split evenly, so a table's header
// survives next to the error at the end. Failure cards carry evidence — a traceback or an
// error block — so they get a larger budget than the other cards, which are pointers to a
// log the model can read. The sizes come from real command output: an 8 KB failure excerpt
// covers 97% of it whole, and the 32 KB it replaced only reached 99%.
const MAX_OUTPUT_BYTES = 8 * 1024;
const MAX_OUTPUT_LINES = 100;
const CARD_EXCERPT_CHARS = 1024;
const CARD_EXCERPT_LINES = 20;
// How long `wait` may block before handing control back with a snapshot. The point is
// that a wait must never be able to hide the model from a task for 40 minutes.
const WAIT_DEFAULT_SECONDS = 30;
const WAIT_MAX_SECONDS = 60;
// Overridable so the verify script can exercise the auto-background path.
const AUTO_BG_TIMEOUT_MS = Number(process.env.BACKGROUND_BASH_AUTO_BG_MS ?? 120_000);
const QUICK_COMPLETION_MS = 2_000;
const STOP_TIMEOUT_MS = 3_000;
const FORCE_STOP_TIMEOUT_MS = 750;
// The foreground return is the only view of a command that finished — its log is deleted
// right after — so this tier is not a pointer and must not be sized like one. 4 KB is the
// knee of the coverage curve: 91% of real command output fits whole, against 60% at 1 KB.
const FOREGROUND_EXCERPT_BYTES = 4_096;
const FOREGROUND_EXCERPT_LINES = 80;
const PREVIEW_CHARS = 40;
// Python tooling is routed through uv, the way mitsuhiko/agent-stuff's uv extension does
// it: a PATH shim for anything the model types, plus a spawn-time check for explicit paths
// (`.venv/bin/python -m pip`) that a PATH shim cannot see. Unconditional, as upstream: no
// setting, no env var.
const SHIM_DIR = join(ROOT_DIR, "shims");

// ── Types ──────────────────────────────────────────────────────────────────
type ExitOutcome = { code: number | null; signal?: NodeJS.Signals };
type StopRequest = { force: boolean; user: boolean; reason?: string };
type JobStatus = "done" | "failed" | "killed";
type Task = {
  id: string;
  toolCallId: string;
  command: string;
  pid: number;
  startedAt: number;
  logPath: string;
  backgrounded?: boolean;
  done?: boolean;
  outcome?: ExitOutcome;
  status?: JobStatus;
  endTime?: number;
  stop?: StopRequest;
  stopWatcher?: NodeJS.Timeout;
  waiters: Map<() => void, boolean>; // true when this waiter delivers the result to the model
};

/** One directory per session, holding one log file per task. Keyed by session so two Pi
 *  sessions never share a path. Nothing is restored from it: a task's process is killed on
 *  shutdown, so after a reload its log file is all that is left. */
const logDir = (sessionId: string): string =>
  join(ROOT_DIR, Buffer.from(sessionId).toString("base64url"));

// ── Direct spawn helper ────────────────────────────────────────────────────
function spawnWithFileOutput(command: string, cwd: string, logPath: string): {
  proc: ChildProcess;
  pid: number;
  exit: Promise<ExitOutcome>;
} {
  mkdirSync(dirname(logPath), { recursive: true });
  const fd = openSync(logPath, "w");
  // The single spawn path, whether the command finishes up front or moves to the background.
  // The card still shows the command the model asked for, not this prefix.
  const shellCommand = `export PATH=${JSON.stringify(SHIM_DIR)}:"$PATH"\n${command}`;
  let proc: ChildProcess;
  try {
    proc = spawn("bash", ["-c", shellCommand], {
      stdio: ["ignore", fd, fd],
      cwd,
      detached: true,
      env: { ...process.env },
    });
  } finally {
    closeSync(fd);
  }

  const exit = new Promise<ExitOutcome>((resolve) => {
    proc.once("close", (code, signal) => resolve({ code, signal: signal ?? undefined }));
    proc.once("error", () => resolve({ code: 1 }));
  });
  if (!proc.pid) {
    try { unlinkSync(logPath); } catch { /* ok */ }
    throw new Error("Failed to spawn process");
  }

  return { proc, pid: proc.pid, exit };
}

/** Kill a task's whole process group, the way the built-in bash tool does on abort.
 *  SIGKILL, not SIGTERM: an interrupted foreground command is meant to be gone now. */
function killTree(pid: number): void {
  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    try { process.kill(pid, "SIGKILL"); } catch { /* already gone */ }
  }
}

/** What a killed foreground command reports: the tail it managed to print, then where the rest is. */
function groupExists(pid: number): boolean {
  try {
    process.kill(-pid, 0);
    return true;
  } catch (error) {
    return errnoOf(error) !== "ESRCH";
  }
}

function waitForTask(task: Task, ms: number, signal?: AbortSignal, deliversResult = true): Promise<boolean> {
  if (signal?.aborted) return Promise.resolve(false);
  if (task.done) return Promise.resolve(true);
  if (ms <= 0) return Promise.resolve(false);
  return new Promise((resolve) => {
    const settle = (done: boolean) => {
      task.waiters.delete(onEnd);
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      resolve(done);
    };
    const onEnd = () => settle(true);
    const onAbort = () => settle(false);
    const timer = setTimeout(onAbort, ms);
    task.waiters.set(onEnd, deliversResult);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function abortMessage(tail: string, logPath: string): string {
  return ["Command aborted.", tail.trim(), `Log: ${logPath}`].filter(Boolean).join("\n");
}

/* No uv on PATH? The two halves differ on purpose. `python`/`python3` are a routing
 * choice, so the shim falls back to the interpreter that was already first on PATH —
 * a machine without uv keeps a working python. Blocking pip is the policy itself, so it
 * stays blocked (the error names the uv command to use instead), exactly like upstream. */

/** Python tooling uv replaces, refused before anything is spawned. Mirrors the checks in
 *  mitsuhiko/agent-stuff's uv extension, including explicit interpreter paths. */
function uvBlockedMessage(command: string): string | null {
  const at = String.raw`(?:^|\n|[;|&]{1,2})\s*(?:\S+\/)?`;
  const python = String.raw`python(?:3(?:\.\d+)?)?\b[^\n;|&]*`;
  const pip = (name: string): string => [
    `Error: ${name} is disabled. Use uv instead:`,
    "",
    "  To install a package for a script: uv run --with PACKAGE python script.py",
    "  To add a dependency to the project: uv add PACKAGE",
  ].join("\n");
  const rules: Array<[RegExp, string]> = [
    [new RegExp(`${at}pip\\s*(?:$|\\s)`, "m"), pip("pip")],
    [new RegExp(`${at}pip3\\s*(?:$|\\s)`, "m"), pip("pip3")],
    [new RegExp(`${at}poetry\\s*(?:$|\\s)`, "m"), [
      "Error: poetry is disabled. Use uv instead:",
      "",
      "  To initialize a project: uv init",
      "  To add a dependency: uv add PACKAGE",
      "  To sync dependencies: uv sync",
      "  To run commands: uv run COMMAND",
    ].join("\n")],
    [new RegExp(`${at}${python}(?:\\s-m\\s*pip\\b|\\s-mpip\\b)`, "m"), pip("'python -m pip'")],
    [new RegExp(`${at}${python}(?:\\s-m\\s*venv\\b|\\s-mvenv\\b)`, "m"), [
      "Error: 'python -m venv' is disabled. Use uv instead:",
      "",
      "  To create a virtual environment: uv venv",
    ].join("\n")],
    [new RegExp(`${at}${python}(?:\\s-m\\s*py_compile\\b|\\s-mpy_compile\\b)`, "m"), [
      "Error: 'python -m py_compile' is disabled because it writes .pyc files to __pycache__.",
      "",
      "  To verify syntax without bytecode output: uv run python -m ast path/to/file.py >/dev/null",
    ].join("\n")],
  ];
  for (const [pattern, message] of rules) if (pattern.test(command)) return message;
  return null;
}

/** The shim scripts, written once into SHIM_DIR. PATH interception is what makes the
 *  redirect robust: `xargs python3`, a pipeline, a nested `bash -c` all hit the shim. */
function shimScripts(): Record<string, string> {
  const refuse = (title: string, lines: string[]): string =>
    `#!/usr/bin/env bash\n` +
    `echo "Error: ${title} is disabled. Use uv instead:" >&2\n` +
    lines.map((line) => `echo "  ${line}" >&2\n`).join("") +
    "exit 1\n";
  const interpreter = (name: string): string => `#!/usr/bin/env bash
# Run this interpreter through uv, on the environment uv itself would have picked.
#
# Which Python a project runs on is uv's call — its own .venv, an activated venv, uv's
# chosen interpreter — and --python does not merely pick an interpreter: uv rebuilds that
# environment around the one it is handed, and whatever was installed in there is gone.
# So the shim names an interpreter only when it can name the one uv would have named.
#
# uv identifies every python it finds on PATH by running it, so uv must never meet this
# directory: the lookup below runs with it off PATH. The command itself keeps the PATH as
# it is, so the shim still intercepts whatever that command spawns.
shim_dir="$(cd "$(dirname "$0")" && pwd)"

# The interpreter that was already first on PATH, this shim skipped: the last resort.
real=""
while IFS= read -r candidate; do
  [ -n "$candidate" ] || continue
  [ "$(cd "$(dirname "$candidate")" && pwd)" = "$shim_dir" ] && continue
  real="$candidate"
  break
done < <(type -aP python3 2>/dev/null || type -aP python 2>/dev/null)

if command -v uv >/dev/null 2>&1; then
  # An activated environment is the environment: run in it, the way the activated python
  # on PATH would, instead of rebuilding the project's environment around it.
  if [ -n "\${VIRTUAL_ENV:-}" ] && { [ -x "$VIRTUAL_ENV/bin/python" ] || [ -x "$VIRTUAL_ENV/bin/python3" ]; }; then
    exec uv run --active python "$@"
  fi
  # Otherwise let uv name the interpreter it would use — asked with this directory off
  # PATH, so the question cannot come back here. Inside a project that is the project's
  # own Python, so --python reuses its environment rather than recreating it.
  clean_path=":$PATH:"
  clean_path="\${clean_path//:$shim_dir:/:}"
  clean_path="\${clean_path#:}"
  clean_path="\${clean_path%:}"
  target="$(PATH="$clean_path" uv python find 2>/dev/null || true)"
  [ -n "$target" ] || target="$real"
  if [ -n "$target" ]; then
    exec uv run --python "$target" python "$@"
  fi
  exec uv run python "$@"
fi
# No uv: fall back to the interpreter that was already first on PATH.
if [ -n "$real" ]; then
  exec "$real" "$@"
fi
echo "Error: neither uv nor a real ${name} interpreter was found on PATH." >&2
exit 1
`;
  return {
    pip: refuse("pip", [
      "To install a package for a script: uv run --with PACKAGE python script.py",
      "To add a dependency to the project: uv add PACKAGE",
    ]),
    pip3: refuse("pip3", [
      "To install a package for a script: uv run --with PACKAGE python script.py",
      "To add a dependency to the project: uv add PACKAGE",
    ]),
    poetry: refuse("poetry", [
      "To initialize a project: uv init",
      "To add a dependency: uv add PACKAGE",
      "To sync dependencies: uv sync",
      "To run commands: uv run COMMAND",
    ]),
    python: interpreter("python"),
    python3: interpreter("python3"),
  };
}

let shimsReady = false;
async function ensureShims(): Promise<void> {
  if (shimsReady) return;
  mkdirSync(SHIM_DIR, { recursive: true });
  // Always rewrite: skipping existing files would freeze the first version ever written,
  // so a shim fix in a later release would never take effect.
  for (const [name, body] of Object.entries(shimScripts())) {
    await writeFile(join(SHIM_DIR, name), body, { mode: 0o755 });
  }
  shimsReady = true;
}

// ── Output reading ─────────────────────────────────────────────────────────
/** One end of a log, read as bytes. It distinguishes "nothing to show" from "could not read
 *  it", because an unreadable log must never be reported as an empty command. */
type LogSlice = { readonly ok: true; readonly text: string } | { readonly ok: false; readonly reason: string };

function errnoOf(error: unknown): string {
  if (error instanceof Error && "code" in error && typeof error.code === "string") return error.code;
  return error instanceof Error ? error.message : "unknown error";
}

function readEnd(logPath: string, from: "start" | "end", maxChars: number): LogSlice {
  let fd: number;
  try {
    fd = openSync(logPath, "r");
  } catch (error) {
    return { ok: false, reason: errnoOf(error) };
  }
  try {
    const { size } = fstatSync(fd);
    if (size === 0) return { ok: true, text: "" };
    const toRead = Math.min(size, maxChars);
    const buf = Buffer.alloc(toRead);
    readSync(fd, buf, 0, toRead, from === "end" ? Math.max(0, size - toRead) : 0);
    return { ok: true, text: buf.toString("utf-8") };
  } catch (error) {
    return { ok: false, reason: errnoOf(error) };
  } finally {
    closeSync(fd);
  }
}

/** Strip terminal escapes and control characters; keep tabs and newlines.
 *  Without this a progress bar or a colouring library floods the card. */
function sanitize(text: string): string {
  let out = "";
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code === 0x1b) {
      const next = text.charCodeAt(i + 1);
      if (next === 0x5b) {
        i += 1;
        while (i + 1 < text.length && (text.charCodeAt(++i) < 0x40 || text.charCodeAt(i) > 0x7e)) { /* skip */ }
      } else if (next === 0x5d) {
        i += 1;
        while (i + 1 < text.length) {
          const c = text.charCodeAt(++i);
          if (c === 0x07) break;
          if (c === 0x1b && text.charCodeAt(i + 1) === 0x5c) { i += 1; break; }
        }
      } else {
        i += 1;
      }
      continue;
    }
    if (code === 0x0a || code === 0x09) out += text[i];
    else if (code === 0x0d) out += "\n";
    else if (code >= 0x20 && (code < 0x7f || code > 0x9f)) out += text[i];
  }
  return out;
}

/** Whole lines from one end of a chunk, stopping before the budget rather than cutting a
 *  line in half. One over-long line is still kept, then clamped, rather than dropped. */
function completeLines(text: string, maxLines: number, maxChars: number, fromEnd: boolean): string {
  const lines = text.split("\n").filter((line) => line.trim() !== "");
  const ordered = fromEnd ? [...lines].reverse() : lines;
  const kept: string[] = [];
  let used = 0;
  for (const line of ordered) {
    const cost = Buffer.byteLength(line, "utf8") + (kept.length === 0 ? 0 : 1);
    if (kept.length > 0 && (kept.length >= maxLines || used + cost > maxChars)) break;
    kept.push(line);
    used += cost;
  }
  const joined = (fromEnd ? kept.reverse() : kept).join("\n");
  return Buffer.byteLength(joined, "utf8") <= maxChars
    ? joined
    : fromEnd ? joined.slice(-maxChars) : joined.slice(0, maxChars);
}

/** Head and tail of a log — sanitized, whole lines, bounded — so the top of the output and
 *  the bottom of it both reach the model. Says so whenever it is not the whole story, and
 *  says why when there is nothing to show at all. */
function excerptLines(logPath: string, maxLines: number, maxChars: number): string {
  const headChars = Math.ceil(maxChars / 2);
  const tailChars = maxChars - headChars;
  const headLines = Math.ceil(maxLines / 2);
  const tailLines = maxLines - headLines;
  // Over-read both windows so whole-line trimming still has lines left to drop.
  const head = readEnd(logPath, "start", headChars * 2);
  const tail = readEnd(logPath, "end", tailChars * 2);
  if (!head.ok) return `…(excerpt unavailable: ${head.reason})`;
  if (!tail.ok) return `…(excerpt unavailable: ${tail.reason})`;
  if (head.text === "" && tail.text === "") return "";
  const cleanHead = sanitize(head.text);
  const cleanTail = sanitize(tail.text);
  // Both windows saw the same bytes, so the log fits in one window: show it whole.
  if (cleanHead === cleanTail) return completeLines(cleanHead, maxLines, maxChars, false);
  const headText = completeLines(cleanHead, headLines, headChars, false);
  const tailText = completeLines(cleanTail, tailLines, tailChars, true);
  if (headText === "" || tailText === "") return headText || tailText;
  return `${headText}\n…(middle omitted)\n${tailText}`;
}

// ── Formatting ──────────────────────────────────────────────────────────────
function formatDuration(ms: number): string {
  const totalSecs = Math.floor(ms / 1000);
  const mins = Math.floor(totalSecs / 60);
  const secs = totalSecs % 60;
  return mins > 0 ? `${mins}m${secs}s` : `${secs}s`;
}

const shortCommand = (command: string): string =>
  command.length > 60 ? `${command.slice(0, 57)}...` : command;

/** Every card has the same shape: description (command, id) → tail → log → outcome last. */
function taskCard(task: Task, opts: { tail?: string; logPath?: string; status: string; duration?: number }): string {
  const shown = opts.duration ?? Date.now() - task.startedAt;
  const lines = [`"${shortCommand(task.command)}" (${formatDuration(shown)}, ${task.id})`];
  if (opts.tail) lines.push(opts.tail);
  if (opts.logPath) lines.push(`Log: ${opts.logPath}`);
  lines.push(`Status: ${opts.status}`);
  return lines.join("\n");
}

/** The three decisions a running task actually poses, on every card that leaves one running.
 *  Deliberately not "looks stuck → kill": a quiet log is not evidence of a hung job. */
function runningHints(id: string): string {
  return [
    `Depends on this result? → background_task wait ${id} [seconds] — status, tail, log path; the task keeps running`,
    "Otherwise, continue independent work or end the turn; completion is reported automatically.",
    `Need a progress check? → background_task wait ${id} 0, or read the log path above`,
    `Decided it is wrong or unwanted? → background_task kill ${id}`,
  ].join("\n");
}

/** A task that just moved to the background: what it is, what it printed so far, how to leave it. */
function backgroundCard(task: Task, logPath: string): string {
  const tail = excerptLines(logPath, CARD_EXCERPT_LINES, CARD_EXCERPT_CHARS);
  const seconds = Math.max(1, Math.round(AUTO_BG_TIMEOUT_MS / 1000));
  return [
    `⟳ "${shortCommand(task.command)}" (${task.id}) — auto-backgrounded after ${seconds}s; still running; full log: ${logPath}`,
    ...(tail ? [tail] : []),
    runningHints(task.id),
  ].join("\n");
}

// ── Status bar ──────────────────────────────────────────────────────────────
let sidebarLastKey: string | undefined;
let sidebarTicker: NodeJS.Timeout | undefined;

function renderSidebar(tasks: Map<string, Task>, ui: ExtensionUIContext): void {
  const running: Task[] = [];
  let doneCount = 0;
  let failCount = 0;
  for (const task of tasks.values()) {
    if (task.done) {
      if (task.status === "failed") failCount++;
      else if (task.status === "done") doneCount++;
    } else {
      running.push(task);
    }
  }

  // Finished tasks only feed the counts: once nothing runs, the widget and status line
  // go away instead of lingering for the rest of the session.
  if (running.length === 0) {
    if (sidebarTicker) {
      clearInterval(sidebarTicker);
      sidebarTicker = undefined;
    }
    if (sidebarLastKey !== undefined) {
      sidebarLastKey = undefined;
      ui.setWidget("background-tasks", undefined);
      ui.setStatus("background-tasks", undefined);
    }
    return;
  }

  const pills: string[] = [];
  for (const t of running) {
    const dur = formatDuration(Date.now() - t.startedAt);
    pills.push(`▶ ${t.id.slice(-6)}: ${t.command.slice(0, PREVIEW_CHARS)} (${dur})`);
  }

  const parts: string[] = [];
  if (running.length > 0) parts.push(`${running.length} running`);
  if (doneCount > 0) parts.push(`${doneCount} done`);
  if (failCount > 0) parts.push(`${failCount} failed`);
  const statusText = `▶ ${parts.join(", ")}`;
  const key = `${pills.join("\n")}|${statusText}`;
  if (key !== sidebarLastKey) {
    sidebarLastKey = key;
    ui.setWidget("background-tasks", pills);
    ui.setStatus("background-tasks", statusText);
  }

  if (!sidebarTicker) {
    sidebarTicker = setInterval(() => renderSidebar(tasks, ui), 1000);
    sidebarTicker.unref();
  }
}

function stopSidebarTicker(): void {
  if (sidebarTicker) {
    clearInterval(sidebarTicker);
    sidebarTicker = undefined;
  }
}

// ── The card the user sees ───────────────────────────────────────────────────
// pi hands a custom renderer's component straight to the transcript and wraps it in
// nothing. It also skips its own customMessageBg box here: a registered renderer is taken
// to handle its own styling, so the frame is this renderer's job, not pi's. Hence a Box
// around the shape the built-in tool cards use: a title row, muted metadata, a body that
// collapses to a preview behind the real "ctrl+o to expand" hint, and a muted footer. Its
// colour follows the outcome by the tool cards' own rule — a failure gets toolErrorBg,
// anything else toolSuccessBg — and a card with no outcome keeps customMessageBg. `details` carries the pieces; `content` stays the model-facing
// text, and it remains the fallback for entries written before this renderer existed, so
// replaying an old session still works.
interface CompletionCardDetails {
  taskId: string;
  status?: string;
  exitCode?: number;
  reason?: string;
  command?: string;
  durationMs?: number;
  logPath?: string;
  tail?: string;
  backgroundJob?: {
    toolCallId: string;
    id: string;
    status: JobStatus;
    exitCode: number | null;
    signal?: NodeJS.Signals;
    endTime: number;
  };
}

/** Visual lines a collapsed card shows, the same count the built-in bash card uses. */
const CARD_PREVIEW_LINES = 5;

// ── Extension entry ──────────────────────────────────────────────────────────
export default function (pi: ExtensionAPI) {
  pi.registerMessageRenderer<CompletionCardDetails>(
    "background-bash-completion",
    (message, options, theme) => {
      const d = message.details;
      const pad = Math.max(0, options.outputPad ?? 1);
      // The frame lives here, not in pi — see the comment above. Padding comes from the
      // Box, so nothing below indents by hand and every child renders at the inner width.
      // `killed by user` is not a failure: the kill that did it reports success, and so
      // does this card, which is why the test is the status text and not an exit code.
      const status = d?.status;
      const frameBg = !status
        ? "customMessageBg"
        : status.startsWith("failed")
          ? "toolErrorBg"
          : "toolSuccessBg";
      const card = new Box(pad, 1, (line) => theme.bg(frameBg, line));
      // No details: an entry from before this card existed. Render its text as it was.
      if (!d?.status) {
        const text = typeof message.content === "string" ? message.content
          : message.content.flatMap((part) => part.type === "text" ? [part.text] : []).join("\n");
        card.addChild(new Text(text, 0, 0));
        return card;
      }

      const muted = (text: string): string => theme.fg("muted", text);
      // One row, cut to the width so a long command cannot wrap the card out of shape.
      const row = (text: string) => ({
        render: (width: number) => [truncateToWidth(text, Math.max(1, width), "…")],
        invalidate: () => {},
      });

      card.addChild(
        new Text(theme.fg("toolTitle", theme.bold(`⏵ ${d.taskId} · Status: ${d.status}`)), 0, 0),
      );
      if (d.command) card.addChild(row(muted(`$ ${d.command}`)));

      const tail = (d.tail ?? "").trimEnd();
      if (tail) {
        const styled = tail
          .split("\n")
          .map((line) => theme.fg("toolOutput", line))
          .join("\n");
        if (options.expanded) {
          card.addChild(new Text(styled, 0, 0));
        } else {
          card.addChild({
            render: (width: number) => {
              const preview = truncateToVisualLines(styled, CARD_PREVIEW_LINES, Math.max(1, width));
              if (!preview.skippedCount) return preview.visualLines;
              const hint =
                muted(`... (${preview.skippedCount} earlier lines,`) +
                ` ${keyHint("app.tools.expand", "to expand")}` +
                muted(")");
              return [hint, ...preview.visualLines];
            },
            invalidate: () => {},
          });
        }
      }

      if (d.logPath) {
        const took = d.durationMs !== undefined ? ` · took ${formatDuration(d.durationMs)}` : "";
        card.addChild(new Text(muted(`Log: ${d.logPath}${took}`), 0, 0));
      }
      return card;
    },
  );

  const tasks = new Map<string, Task>();
  let shuttingDown = false;
  let sessionStale = false;

  const finalStatus = (task: Task): string => {
    if (task.status === "done") return "completed";
    if (task.stop?.user) return task.stop.reason ? `killed by user: ${task.stop.reason}` : "killed by user";
    if (task.stop) return "killed";
    return task.outcome?.signal ? `killed (${task.outcome.signal})` : `failed (exit ${task.outcome?.code ?? "?"})`;
  };

  const completeTask = (task: Task, outcome: ExitOutcome, ui: ExtensionUIContext): void => {
    if (sessionStale || task.done) return;
    // The shell can close before its children. For requested stops, keep tracking
    // the group until it is gone, including after a kill tool has timed out.
    if (task.stop && groupExists(task.pid)) {
      if (!task.stopWatcher) {
        task.stopWatcher = setInterval(() => completeTask(task, outcome, ui), 100);
        task.stopWatcher.unref();
      }
      return;
    }
    if (task.stopWatcher) clearInterval(task.stopWatcher);
    task.stopWatcher = undefined;
    task.done = true;
    task.outcome = outcome;
    task.endTime = Date.now();
    task.status = task.stop || outcome.signal ? "killed" : outcome.code === 0 ? "done" : "failed";
    const deliveredByWait = [...task.waiters.values()].includes(true);
    for (const settle of task.waiters.keys()) settle();

    const status = finalStatus(task);
    const logPath = task.logPath;
    const failed = task.status === "failed";
    const tail = excerptLines(logPath, failed ? MAX_OUTPUT_LINES : CARD_EXCERPT_LINES,
      failed ? MAX_OUTPUT_BYTES : CARD_EXCERPT_CHARS);
    const shown = task.endTime - task.startedAt;
    const details: CompletionCardDetails = {
      taskId: task.id,
      status,
      exitCode: outcome.code ?? undefined,
      reason: task.stop?.reason,
      command: task.command,
      durationMs: shown,
      logPath,
      tail,
      backgroundJob: {
        toolCallId: task.toolCallId, id: task.id, status: task.status,
        exitCode: outcome.code, signal: outcome.signal, endTime: task.endTime,
      },
    };
    // Always renderable: idle custom messages on Pi 1.7 can reach Tidy first
    // during rendering, not through its message_start hook. Tidy then folds the
    // report under the job. Visibility and starting another model turn are separate.
    const wake = !shuttingDown && !deliveredByWait && (!task.stop || task.stop.user);
    pi.sendMessage({
      customType: "background-bash-completion",
      content: taskCard(task, { tail, logPath, status, duration: shown }),
      details,
      display: true,
    }, wake ? { deliverAs: "steer", triggerTurn: true } : { triggerTurn: false });
    if (!shuttingDown) renderSidebar(tasks, ui);
  };

  const stopTask = async (task: Task, request: StopRequest, signal?: AbortSignal): Promise<boolean> => {
    if (task.done) return true;
    if (signal?.aborted) return false;
    try {
      process.kill(-task.pid, request.force ? "SIGKILL" : "SIGTERM");
      if (!task.stop?.user || request.user) task.stop = request;
    } catch (error) {
      if (errnoOf(error) !== "ESRCH") throw error;
      // No signal was delivered; let the already-exiting shell report its real outcome.
    }
    return waitForTask(task, request.force ? FORCE_STOP_TIMEOUT_MS : STOP_TIMEOUT_MS, signal, false);
  };

  // ── Foreground execution with auto-background ────────────────────────────
  const runForeground = async (
    toolCallId: string,
    command: string,
    ui: ExtensionUIContext,
    cwd: string,
    logDirPath: string,
    signal: AbortSignal | undefined,
    onUpdate?: (update: { content: { type: "text"; text: string }[]; details: undefined }) => void,
  ) => {
    if (signal?.aborted) throw new Error("Command aborted.");

    const id = `bg-${randomBytes(4).toString("hex")}`;
    const logPath = join(logDirPath, `${id}.log`);

    const { proc, pid, exit } = spawnWithFileOutput(command, cwd, logPath);

    const task: Task = { id, toolCallId, command, pid, startedAt: Date.now(), logPath, waiters: new Map() };
    tasks.set(id, task);
    renderSidebar(tasks, ui);

    // Escape during a foreground command still kills it, rather than backgrounding it.
    let stopListening = (): void => { /* no signal, nothing to remove */ };
    const aborted = new Promise<{ source: "abort" }>((resolve) => {
      if (!signal) return; // an arm that never settles
      const onAbort = (): void => {
        killTree(pid);
        resolve({ source: "abort" });
      };
      if (signal.aborted) onAbort();
      else {
        signal.addEventListener("abort", onAbort, { once: true });
        stopListening = () => signal.removeEventListener("abort", onAbort);
      }
    });
    // Keep the UI quiet for quick commands. The background deadline starts at
    // spawn, independent of the grace period before streaming updates.
    let pollTimer: NodeJS.Timeout | undefined;
    let lastOutput = "";
    const update = () => {
      const tail = excerptLines(logPath, FOREGROUND_EXCERPT_LINES, FOREGROUND_EXCERPT_BYTES);
      if (!tail || tail === lastOutput) return;
      lastOutput = tail;
      onUpdate?.({ content: [{ type: "text", text: tail }], details: undefined });
    };
    const progressDelay = onUpdate && setTimeout(() => {
      update();
      pollTimer = setInterval(update, 1000);
    }, QUICK_COMPLETION_MS);
    let backgroundTimer: NodeJS.Timeout | undefined;
    const deadline = new Promise<{ source: "timeout" }>((resolve) => {
      backgroundTimer = setTimeout(() => resolve({ source: "timeout" }), AUTO_BG_TIMEOUT_MS);
    });
    const result = await Promise.race([exit.then((outcome) => ({ source: "exit" as const, outcome })), aborted, deadline]);
    stopListening();
    clearTimeout(backgroundTimer);
    clearTimeout(progressDelay);
    clearInterval(pollTimer);

    if (result.source !== "timeout") {
      tasks.delete(id);
      if (!shuttingDown) renderSidebar(tasks, ui);
      const output = excerptLines(logPath, FOREGROUND_EXCERPT_LINES, FOREGROUND_EXCERPT_BYTES);
      if (result.source === "abort") throw new Error(abortMessage(output, logPath));
      try { unlinkSync(logPath); } catch { /* best-effort */ }
      if (result.outcome.signal) {
        throw new Error([`Command terminated by ${result.outcome.signal}`, output].filter(Boolean).join("\n"));
      }
      if (result.outcome.code !== 0) throw new Error(output || `Command exited with code ${result.outcome.code ?? "?"}`);
      return { content: [{ type: "text" as const, text: output || "(no output)" }], details: undefined };
    }

    // Keep the same PID and log; only the wait on the tool call ends here.
    task.backgrounded = true;
    proc.unref();
    void exit.then((outcome) => completeTask(task, outcome, ui));
    return {
      content: [{ type: "text" as const, text: backgroundCard(task, logPath) }],
      details: { backgroundJobs: [{ id, name: shortCommand(command), startTime: task.startedAt, command, cwd }] },
    };
  };

  // ── Schema ───────────────────────────────────────────────────────────────
  const bashParamSchema = Type.Object({
    command: Type.String({ description: "Bash command to execute" }),
  }, { additionalProperties: false });

  const taskSchema = Type.Object({
    action: StringEnum(["list", "kill", "wait"] as const),
    taskId: Type.Optional(Type.String({ description: "Task ID" })),
    seconds: Type.Optional(Type.Number({
      description: "wait only: how long to block before returning a snapshot (default 30, max 60, 0 = look now)",
    })),
    force: Type.Optional(Type.Boolean({ description: "kill only: force-stop a task that did not exit after a normal stop" })),
  });

  // ── Register tools ───────────────────────────────────────────────────────

  // bash — override with auto-background
  pi.registerTool({
    name: "bash",
    label: "bash",
    description: "Run a bash command. Long-running foreground commands auto-background after 120s and keep running.",
    promptSnippet: "Run shell commands (long-running ones auto-background after 120s)",
    parameters: bashParamSchema,
    async execute(toolCallId, params, signal, onUpdate, ctx) {
      await ensureShims();
      const blocked = uvBlockedMessage(params.command);
      if (blocked) throw new Error(blocked);
      return runForeground(toolCallId, params.command, ctx.ui, ctx.cwd, logDir(ctx.sessionManager.getSessionId()), signal, onUpdate);
    },
  });

  // background_task — manage work that has already moved to the background
  pi.registerTool({
    name: "background_task",
    label: "background_task",
    description: "List, kill, or wait for existing background tasks. Wait returns the outcome or a snapshot without stopping the task. Kill confirms that the task stopped or reports a timeout and keeps its log.",
    promptSnippet: "Manage background tasks: list, kill, wait",
    parameters: taskSchema,
    async execute(_toolCallId, params, signal, _onUpdate, ctx) {
      const ui = ctx.ui;

      if (params.action === "list") {
        const lines: string[] = [];
        for (const task of tasks.values()) {
          if (task.done || !task.backgrounded) continue;
          const seconds = Math.floor((Date.now() - task.startedAt) / 1000);
          lines.push(`${task.id} ${seconds}s`);
        }
        renderSidebar(tasks, ui);
        return {
          content: [{ type: "text" as const, text: lines.length ? lines.join("\n") : "No running background tasks." }],
          details: { tasks: lines.length },
        };
      }

      if (params.action === "wait") {
        if (!params.taskId) throw new Error("taskId is required for wait.");
        const task = tasks.get(params.taskId);
        if (!task?.backgrounded) throw new Error(`Unknown background task: ${params.taskId}`);

        const seconds = Math.min(WAIT_MAX_SECONDS, Math.max(0, params.seconds ?? WAIT_DEFAULT_SECONDS));
        const waitStarted = Date.now();
        const handedOver = await waitForTask(task, seconds * 1_000, signal);
        const waited = formatDuration(Date.now() - waitStarted);
        const logPath = task.logPath;
        const failed = handedOver && task.status === "failed";
        const tail = excerptLines(logPath, failed ? MAX_OUTPUT_LINES : CARD_EXCERPT_LINES,
          failed ? MAX_OUTPUT_BYTES : CARD_EXCERPT_CHARS);
        const status = handedOver
          ? finalStatus(task)
          : signal?.aborted
            ? `wait cancelled after ${waited}; still running, unaffected`
            : `still running after ${waited} (not a failure; the task is unaffected)`;
        return {
          content: [{
            type: "text" as const,
            text: taskCard(task, { tail, logPath, status, duration: (task.endTime ?? Date.now()) - task.startedAt }),
          }],
          details: undefined,
        };
      }

      // Cards carry the output the model needs; the log path on each card is the way
      // back to the rest. Fail loudly instead of falling into the kill branch.
      if (params.action !== "kill") throw new Error(`Unsupported action: ${params.action}`);
      if (!params.taskId) throw new Error("taskId is required for kill.");
      const task = tasks.get(params.taskId);
      if (!task?.backgrounded) throw new Error(`Unknown background task: ${params.taskId}`);
      const force = params.force ?? false;
      const status = task.done ? "already finished"
        : await stopTask(task, { force, user: false }, signal) ? "stopped"
          : signal?.aborted ? "stop wait cancelled; the task remains tracked"
            : `stop timed out; the task remains tracked${force ? "" : "; retry with force: true if needed"}`;
      return {
        content: [{ type: "text" as const, text: `Background task ${task.id}: ${status}. Log: ${task.logPath}` }],
        details: undefined,
      };
    },
  });

  // ── /bg command — interactive task manager ────────────────────────────────
  pi.registerCommand("bg", {
    description: "Open the interactive background task manager",
    handler: async (_args, ctx) => {
      const ui = ctx.ui as ExtensionUIContext;

      while (true) {
        const running = [...tasks.values()].filter(t => t.backgrounded && !t.done)
          .sort((a, b) => b.startedAt - a.startedAt);
        const terminal = [...tasks.values()].filter(t => t.backgrounded && t.done)
          .sort((a, b) => b.startedAt - a.startedAt);
        const all = [...running, ...terminal];

        if (all.length === 0) {
          ui.notify("No background tasks", "info");
          return;
        }

        const items = all.map(t => {
          const isTerminal = t.done;
          const icon = t.status === "failed" ? "✗" : t.status === "killed" ? "■" : isTerminal ? "✓" : "▶";
          const cmd = truncateToWidth(sanitize(t.command).replace(/\s+/g, " "), 40, "…");
          const status = isTerminal ? finalStatus(t) : t.stop ? "stop requested" : `running (${formatDuration(Date.now() - t.startedAt)})`;
          return `${icon} ${t.id.slice(-8)}: ${cmd} · ${status}`;
        });

        const choice = await ui.select("Background Tasks", items);
        if (choice === undefined) return;

        const idx = items.indexOf(choice);
        const task = all[idx];
        if (!task) return;

        // Show actions for selected task
        const label = task.id.slice(-8);
        const isRunning = !task.done;

        const stopAction = task.stop ? "Force kill" : "Kill";
        const actions = isRunning
          ? ["Show Output", stopAction, "← Back"]
          : ["Show Output", "Remove", "← Back"];

        const cmdTitle = truncateToWidth(sanitize(task.command).replace(/\s+/g, " "), 40, "…");
        const action = await ui.select(`▶ ${label}: ${cmdTitle}`, actions);
        if (action === undefined) return;

        if (action === "← Back") continue;

        if (action === "Show Output") {
          await showLiveLog(ui, task, sanitize);
          continue;
        }

        if (action === "Kill" || action === "Force kill") {
          const reason = await ui.input(`${action} task ${label}?`, "Reason (sent to agent, optional)");
          if (reason === undefined) continue;
          try {
            if (!await stopTask(task, { force: action === "Force kill", user: true, reason: reason.trim() || task.stop?.reason })) {
              ui.notify("Stop timed out; the task and its log are still tracked", "warning");
            }
          } catch (error) {
            ui.notify(`Could not stop task: ${errnoOf(error)}`, "error");
          }
          continue;
        }

        if (action === "Remove") {
          try { unlinkSync(task.logPath); } catch { /* ok */ }
          tasks.delete(task.id);
          renderSidebar(tasks, ui);
          ui.notify(`Removed ${label}`, "info");
          continue;
        }
      }
    },
  });

  // ── Event hooks ───────────────────────────────────────────────────────────
  pi.on("session_shutdown", async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    stopSidebarTicker();
    // No live task is restored. Do not signal finished groups (their IDs may
    // have been reused); keep all retained logs for later inspection.
    const live = [...tasks.values()].filter((task) => !task.done);
    await Promise.all(live.map(async (task) => {
      if (task.backgrounded) {
        try { await stopTask(task, { force: true, user: false }); } catch { /* best-effort */ }
      } else {
        killTree(task.pid);
      }
    }));
    sessionStale = true;
    for (const task of live) if (task.stopWatcher) clearInterval(task.stopWatcher);
    tasks.clear();
  });

  pi.on("agent_start", async (_event, ctx) => {
    renderSidebar(tasks, ctx.ui);
  });

  pi.on("agent_end", async (_event, ctx) => {
    renderSidebar(tasks, ctx.ui);
  });
}

// ── Self-tests ──────────────────────────────────────────────────────────────
if (process.env.BACKGROUND_BASH_SELF_TEST === "1") {
  const lines = new Text("x".repeat(308), 0, 0).render(95);
  if (lines.some((line) => visibleWidth(line) > 95)) {
    throw new Error("completion renderer self-check failed");
  }

  const stripped = sanitize("\u001b[31mred\u001b[0m\tplain\u0007done");
  if (stripped !== "red\tplaindone") throw new Error(`sanitize self-check failed: ${JSON.stringify(stripped)}`);

  if (uvBlockedMessage("echo hi") !== null) throw new Error("uv self-check: plain command blocked");
  if (uvBlockedMessage("pip install requests") === null) throw new Error("uv self-check: pip not blocked");
  if (uvBlockedMessage(".venv/bin/python -m pip install requests") === null) {
    throw new Error("uv self-check: explicit interpreter path not blocked");
  }
  if (uvBlockedMessage("python3 train.py --epochs 6") !== null) {
    throw new Error("uv self-check: a plain python3 run must be redirected, not blocked");
  }

  if (formatDuration(0) !== "0s") throw new Error("formatDuration 0");
  if (formatDuration(5000) !== "5s") throw new Error("formatDuration 5s");
  if (formatDuration(65000) !== "1m5s") throw new Error("formatDuration 65s");

  console.log("All self-checks passed.");
}
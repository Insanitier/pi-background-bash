/**
 * Live log viewer for background tasks.
 *
 * `/bg` → "Show Output" opened a static editor with the whole file. This module keeps a
 * bounded tail of a growing log on screen instead: it follows the end while the task runs,
 * lets the user scroll back without being yanked to the bottom, and leaves the full log on
 * disk untouched.
 *
 * The extension only imports `showLiveLog`. The rest of the exports exist for the tests in
 * `test/live-log.mjs` (and for anyone reading the module): the read is a plain fs tail, the
 * component's clock is injectable, and the viewport height is a pure function of the
 * terminal rows.
 */
import { closeSync, fstatSync, openSync, readSync } from "node:fs";
import type { ExtensionUIContext, Theme } from "@earendil-works/pi-coding-agent";
import { Key, matchesKey, stripTerminalSequences, truncateToWidth } from "@earendil-works/pi-tui";
import type { Component } from "@earendil-works/pi-tui";

// The tail is bounded so a chatty task cannot make every poll read the whole file. 128 KiB
// is several screens of output, and the path on the header/footer always reaches the rest.
export const LIVE_LOG_MAX_TAIL_BYTES = 128 * 1024;
export const LIVE_LOG_POLL_MS = 250;

// Body rows are derived from the terminal instead of a fixed number, but bounded on both
// sides: an inline custom component must not push the footer off a short terminal, and a
// huge window must not ask the TUI to lay out hundreds of log lines.
export const LIVE_LOG_CHROME_LINES = 3;
export const LIVE_LOG_MIN_BODY_LINES = 3;
export const LIVE_LOG_MAX_BODY_LINES = 24;
export const LIVE_LOG_RESERVED_ROWS = 7;

export function viewportHeightForRows(rows: number): number {
  const usable = Math.floor(rows) - LIVE_LOG_RESERVED_ROWS;
  return Math.min(LIVE_LOG_MAX_BODY_LINES, Math.max(LIVE_LOG_MIN_BODY_LINES, usable));
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function errnoOf(error: unknown): string {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  if (typeof code === "string" && code.length > 0) return code;
  const message = (error as Error | undefined)?.message;
  return typeof message === "string" && message.length > 0 ? message : "read failed";
}

function singleLine(text: string): string {
  return stripTerminalSequences(text).replace(/[\r\n\t]+/g, " ").replace(/[\x00-\x1f\x7f-\x9f]/g, "");
}

function formatBytes(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  if (bytes >= 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${bytes} B`;
}

export type LiveLogTask = {
  id: string;
  command: string;
  pid: number;
  logPath: string;
  startedAt: number;
  done?: boolean;
};

/** End offset that does not split a UTF-8 character (a poll can catch a half-written one). */
function alignedUtf8End(buffer: Buffer, end: number): number {
  let lead = end - 1;
  let continuations = 0;
  while (lead >= 0 && continuations < 4 && (buffer[lead] & 0xc0) === 0x80) {
    lead -= 1;
    continuations += 1;
  }
  if (lead < 0) return end;
  const first = buffer[lead];
  const expected = first >= 0xf0 ? 4 : first >= 0xe0 ? 3 : first >= 0xc0 ? 2 : 1;
  return end - lead < expected ? lead : end;
}

export type LiveLogTailRead =
  | { ok: true; text: string; totalBytes: number; truncated: boolean }
  | { ok: false; reason: string };

/**
 * Read at most `maxBytes` from the end of the log. The read starts on a UTF-8 character
 * boundary and, unless that boundary is also the start of a line, drops the leading partial
 * line — a viewer that opens with half a line of garbage is worse than one line less.
 * The file is opened read-only and never truncated, so the full log stays where it was.
 */
export function readLogTail(logPath: string, maxBytes = LIVE_LOG_MAX_TAIL_BYTES): LiveLogTailRead {
  let fd: number | undefined;
  try {
    fd = openSync(logPath, "r");
    const { size } = fstatSync(fd);
    if (size === 0) return { ok: true, text: "", totalBytes: 0, truncated: false };

    const length = Math.min(size, Math.max(1, maxBytes));
    const start = size - length;
    const buffer = Buffer.allocUnsafe(length);
    let read = 0;
    while (read < length) {
      const count = readSync(fd, buffer, read, length - read, start + read);
      if (count <= 0) break;
      read += count;
    }

    // Skip UTF-8 continuation bytes so the first code point is not replaced by U+FFFD.
    let offset = 0;
    if (start > 0) {
      while (offset < read && (buffer[offset] & 0xc0) === 0x80) offset += 1;
    }
    const textStart = start + offset;
    let text = buffer.subarray(offset, alignedUtf8End(buffer, read)).toString("utf-8");

    // A tail that begins mid-line starts with a fragment. Drop it so the first visible line
    // is a whole one (and so a paused viewport keeps a stable line identity as the window
    // slides). If the window is a single enormous line, keep the fragment instead of
    // showing nothing: the renderer clips it to the pane width anyway.
    if (textStart > 0) {
      const previous = Buffer.allocUnsafe(1);
      const seen = readSync(fd, previous, 0, 1, textStart - 1);
      if (seen === 1 && previous[0] !== 0x0a) {
        const newline = text.indexOf("\n");
        if (newline !== -1 && newline < text.length - 1) text = text.slice(newline + 1);
      }
    }

    return { ok: true, text, totalBytes: size, truncated: length < size };
  } catch (error) {
    return { ok: false, reason: errnoOf(error) };
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function splitTailLines(text: string): string[] {
  if (text === "") return [];
  const lines = text.split("\n");
  while (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  return lines;
}

/** How many lines the previous window lost off the front. Used to keep a paused viewport
 *  anchored to the same text while the bounded tail window slides forward.
 *
 *  Both windows start on a whole line, so the new window's first line is found somewhere
 *  in the old one (or nowhere, when the log rotated or the content was replaced). Confirm
 *  the position with the lines after it, capped so a log full of duplicate lines cannot
 *  turn one poll into quadratic work. */
function droppedFromFront(previous: readonly string[], next: readonly string[]): number {
  if (previous.length === 0 || next.length === 0) return previous.length;
  const second = next.length > 1 ? next[1] : undefined;
  let candidates = 0;
  for (let shift = 0; shift < previous.length; shift += 1) {
    if (previous[shift] !== next[0]) continue;
    if (second !== undefined && previous[shift + 1] !== second) continue;
    candidates += 1;
    const limit = Math.min(previous.length - shift, next.length, 512);
    let matched = 0;
    while (matched < limit && previous[shift + matched] === next[matched]) matched += 1;
    if (matched === limit) return shift;
    if (candidates >= 16) break;
  }
  return previous.length;
}

export type LiveLogClock = {
  setInterval(callback: () => void, ms: number): unknown;
  clearInterval(handle: unknown): void;
};

const systemClock: LiveLogClock = {
  setInterval: (callback, ms) => setInterval(callback, ms),
  clearInterval: (handle) => clearInterval(handle as ReturnType<typeof setInterval>),
};

export type LiveLogTui = {
  requestRender(): void;
  terminal?: { readonly rows?: number };
};

export type LiveLogViewOptions = {
  tui: LiveLogTui;
  theme: Theme;
  task: LiveLogTask;
  sanitize: (text: string) => string;
  /** Called when the user closes the viewer (Escape/q). */
  onClose?: () => void;
  /** Poll interval; `0` disables polling (tests drive `refresh()` instead). */
  pollMs?: number;
  clock?: LiveLogClock;
  /** Body rows, overriding the terminal-derived height (tests). */
  viewportHeight?: number;
};

export class LiveLogView implements Component {
  private readonly tui: LiveLogTui;
  private readonly theme: Theme;
  private readonly task: LiveLogTask;
  private readonly sanitize: (text: string) => string;
  private readonly onClose?: () => void;
  private readonly pollMs: number;
  private readonly clock: LiveLogClock;
  private readonly fixedViewportHeight?: number;

  private lines: string[] = [];
  private lastRaw: string | undefined;
  private scrollTop = 0;
  private following = true;
  private errorReason: string | undefined;
  private truncated = false;
  private totalBytes = 0;
  private finished: boolean;
  private version = 0;

  private pollHandle: unknown;
  private closed = false;
  private cachedKey: string | undefined;
  private cachedLines: readonly string[] = [];

  constructor(options: LiveLogViewOptions) {
    this.tui = options.tui;
    this.theme = options.theme;
    this.task = options.task;
    this.sanitize = options.sanitize;
    this.onClose = options.onClose;
    this.pollMs = options.pollMs ?? LIVE_LOG_POLL_MS;
    this.clock = options.clock ?? systemClock;
    this.fixedViewportHeight = options.viewportHeight;
    this.finished = options.task.done === true;
    // First paint has content even before the first tick; the TUI renders after mount.
    this.readNow();
    this.startPolling();
  }

  /** Body rows available to the log text. */
  private bodyHeight(): number {
    if (this.fixedViewportHeight !== undefined) {
      return clamp(Math.floor(this.fixedViewportHeight), 1, 500);
    }
    const rows = this.tui.terminal?.rows;
    return viewportHeightForRows(typeof rows === "number" && Number.isFinite(rows) && rows > 0 ? rows : 24);
  }

  private maxScrollTop(): number {
    return Math.max(0, this.lines.length - this.bodyHeight());
  }

  /**
   * Re-read the tail and request a redraw only when what is on screen actually changed.
   * This is both the poll tick and the public entry the tests drive.
   */
  refresh(): void {
    if (this.closed) return;
    const changed = this.readNow();
    let finishedNow = false;
    if (!this.finished && this.task.done === true) {
      this.finished = true;
      finishedNow = true;
    }
    if (changed || finishedNow) {
      this.version += 1;
      this.cachedKey = undefined;
      this.tui.requestRender();
    }
    // A finished task's log is final. Stop the timer instead of polling forever.
    if (this.finished) this.stopPolling();
  }

  private readNow(): boolean {
    const read = readLogTail(this.task.logPath);
    if (!read.ok) {
      const changed = this.errorReason !== read.reason || this.lines.length > 0 || this.lastRaw !== undefined;
      this.errorReason = read.reason;
      this.lines = [];
      this.lastRaw = undefined;
      this.truncated = false;
      this.totalBytes = 0;
      this.following = true;
      this.scrollTop = 0;
      return changed;
    }

    const recovered = this.errorReason !== undefined;
    // Nothing new in the window: skip sanitizing and splitting the same 128 KiB again.
    if (!recovered && read.text === this.lastRaw && read.truncated === this.truncated) return false;

    const lines = splitTailLines(this.sanitize(read.text));
    const previous = this.lines;
    const wasFollowing = this.following;
    this.errorReason = undefined;
    this.lastRaw = read.text;
    this.truncated = read.truncated;
    this.totalBytes = read.totalBytes;
    this.lines = lines;

    if (recovered) {
      this.following = true;
    } else if (!wasFollowing) {
      // Keep the same text under the cursor while the bounded window slides forward.
      this.scrollTop -= droppedFromFront(previous, lines);
    }

    const maxTop = this.maxScrollTop();
    if (this.following) {
      this.scrollTop = maxTop;
    } else {
      this.scrollTop = clamp(this.scrollTop, 0, maxTop);
      // Reaching the bottom is following again, the same as pressing Down there.
      if (this.scrollTop >= maxTop) this.following = true;
    }
    return true;
  }

  private startPolling(): void {
    if (this.closed || this.finished || this.pollMs <= 0 || this.pollHandle !== undefined) return;
    this.pollHandle = this.clock.setInterval(() => this.refresh(), this.pollMs);
  }

  private stopPolling(): void {
    if (this.pollHandle === undefined) return;
    const handle = this.pollHandle;
    this.pollHandle = undefined;
    this.clock.clearInterval(handle);
  }

  private scrollBy(delta: number): boolean {
    const maxTop = this.maxScrollTop();
    if (maxTop === 0) return false;
    const next = clamp(this.scrollTop + delta, 0, maxTop);
    const nextFollowing = next >= maxTop;
    if (next === this.scrollTop && nextFollowing === this.following) return false;
    this.scrollTop = next;
    this.following = nextFollowing;
    return true;
  }

  private scrollToEnd(): boolean {
    const maxTop = this.maxScrollTop();
    if (this.following && this.scrollTop === maxTop) return false;
    this.following = true;
    this.scrollTop = maxTop;
    return true;
  }

  handleInput(data: string): void {
    if (this.closed) return;
    if (matchesKey(data, Key.escape) || data === "q" || data === "Q") {
      this.close();
      return;
    }
    let moved = false;
    if (matchesKey(data, Key.up)) moved = this.scrollBy(-1);
    else if (matchesKey(data, Key.down)) moved = this.scrollBy(1);
    else if (matchesKey(data, Key.pageUp)) moved = this.scrollBy(-this.bodyHeight());
    else if (matchesKey(data, Key.pageDown)) moved = this.scrollBy(this.bodyHeight());
    else if (matchesKey(data, Key.end)) moved = this.scrollToEnd();
    if (moved) this.tui.requestRender();
  }

  private close(): void {
    if (this.closed) return;
    this.closed = true;
    this.stopPolling();
    this.onClose?.();
  }

  /** The TUI calls this after `done()` resolves, and on teardown. It must stay idempotent. */
  dispose(): void {
    this.closed = true;
    this.stopPolling();
    this.cachedKey = undefined;
    this.cachedLines = [];
  }

  invalidate(): void {
    this.cachedKey = undefined;
    this.cachedLines = [];
  }

  render(width: number): readonly string[] {
    const columns = Math.max(0, Math.floor(width));
    const height = this.bodyHeight();
    const maxTop = Math.max(0, this.lines.length - height);
    if (this.following) this.scrollTop = maxTop;
    else if (this.scrollTop > maxTop) this.scrollTop = maxTop;

    const cacheKey = `${columns}\u0000${height}\u0000${this.version}\u0000${this.scrollTop}\u0000${this.following}`;
    if (cacheKey === this.cachedKey) return this.cachedLines;
    this.cachedKey = cacheKey;

    if (columns === 0) {
      this.cachedLines = [];
      return this.cachedLines;
    }

    // Every line goes through truncateToWidth: it counts terminal cells (wide characters,
    // combining marks, ANSI), so a narrow console never gets a line that wraps or bleeds.
    const clip = (line: string): string => truncateToWidth(line, columns);
    const header = clip(this.theme.fg("accent", this.theme.bold(`▶ ${singleLine(this.task.command)}`)));
    const status = clip(this.theme.fg("muted", this.statusText()));

    const body: string[] = [];
    if (this.lines.length === 0) {
      const isError = this.errorReason !== undefined;
      const message = isError
        ? `cannot read log: ${this.errorReason}`
        : this.finished
          ? "(log is empty)"
          : "(waiting for output)";
      body.push(clip(this.theme.fg(isError ? "error" : "muted", message)));
    } else {
      for (const line of this.lines.slice(this.scrollTop, this.scrollTop + height)) {
        body.push(clip(line));
      }
    }
    // Fixed-size pane: the footer does not jump up when the log has fewer lines than rows.
    while (body.length < height) body.push("");

    const footer = clip(this.theme.fg("dim", "↑/↓ scroll · PgUp/PgDn page · End follow · q/Esc close"));
    this.cachedLines = [header, status, ...body, footer];
    return this.cachedLines;
  }

  private statusText(): string {
    const parts: string[] = [];
    if (this.errorReason !== undefined) {
      parts.push(`read error: ${this.errorReason}`);
    } else {
      parts.push(this.finished ? "finished" : this.following ? "following" : "paused");
      parts.push(`${this.lines.length} ${this.lines.length === 1 ? "line" : "lines"}`);
      if (this.truncated) {
        parts.push(`last ${Math.round(LIVE_LOG_MAX_TAIL_BYTES / 1024)} KiB of ${formatBytes(this.totalBytes)}`);
      }
    }
    // Keep status visible when a long path has to be clipped on a narrow terminal.
    parts.push(`Log: ${singleLine(this.task.logPath)}`);
    return parts.join(" · ");
  }
}

/**
 * Show the log of a background task, updating until the user closes it with Escape or q.
 * The full log remains at `task.logPath`; this only ever reads a bounded tail.
 */
export async function showLiveLog(
  ui: ExtensionUIContext,
  task: LiveLogTask,
  sanitize: (text: string) => string,
): Promise<void> {
  if (typeof ui.custom !== "function") {
    ui.notify("The live log needs interactive mode", "warning");
    return;
  }
  await ui.custom<void>((tui, theme, _keybindings, done) =>
    new LiveLogView({
      tui,
      theme,
      task,
      sanitize,
      onClose: () => done(undefined),
    }),
  );
}

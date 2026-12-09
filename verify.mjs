#!/usr/bin/env node
/**
 * verify.mjs — the regression net for this extension.
 *
 * One entry and one exit. `bash` takes a single `command`; a command still running
 * BACKGROUND_BASH_AUTO_BG_MS after it was *spawned* (400 ms here) keeps its pid and its
 * log and is handed to the background. Every backgrounded job — however it ends — sends
 * exactly one report carrying `details.backgroundJob`: either a waking steer, when the
 * outcome has to reach the model as a turn, or a quiet report, when the model already
 * got the outcome from a wait or from a deliberate stop.
 *
 * Covered here:
 *   1. the module loads (type stripping plus the whole import graph, the /bg viewer
 *      included)
 *   2. `bash` takes `command` and nothing else — no run_in_background, no description, no
 *      guidelines telling the model to hand-detach work with nohup/setsid/&
 *   3. ordinary shell lookup is unchanged: use the caller's PATH without routing Python
 *      through uv or refusing pip
 *   5. a short command answers directly: no job metadata, no task, no report
 *   6. the auto-background deadline runs from spawn: a command still alive at 400 ms is
 *      backgrounded at 400 ms — not after the 2 s streaming grace — and the card names the
 *      task, shows its tail, its full log and the ways out
 *   7. a foreground command is not a background task until it moves: `list` does not
 *      mention it, and once it does move, the wait that sees the outcome leaves the
 *      report quiet (no second wake)
 *   8. `bg kill` waits for the whole process group, answers in one line
 *      (`Background task ID: stopped. Log: …`) and keeps the log, so the path on the card
 *      stays valid
 *   9. a stop the process group ignores times out — while the shell is already dead and
 *      its TERM-ignoring child is not — and only the /bg menu can escalate
 *  10. one report per job, always: the report carries the job id and the exact toolCallId
 *      that spawned it, and a deliberate stop does not wake the agent
 *  11. aborting a wait releases the caller without stopping the job or suppressing the report
 *  12. /bg stops directly without asking for input, releases an active wait, and opens
 *      the shared live-log viewer with Show Output
 *  13. result snapshots do not claim an outcome; finished results suppress a pending
 *      wake, and wait remains pending until exit or cancellation
 *  14. cards: description (command, id) -> tail -> log -> outcome LAST, evidence-sized for
 *      a failure, head-and-tail with the middle named, terminal escapes stripped
 *  15. a foreground command: abort (Escape) kills its whole group, a death by signal is
 *      reported as such with the output it managed to print, a non-zero exit throws
 *  16. no widget is shown; the footer status clears once nothing is running
 *  17. shutdown awaits the process group, kills every live task and reports without waking
 *  18. the completion notice renders as a card (Status title, command row, collapsed body
 *      behind the real expand hint, log footer), the frame follows the outcome, and an
 *      entry written before the card existed still renders its text
 *
 * Isolation: HOME, TMPDIR and PI_CODING_AGENT_DIR point into a throwaway tree,
 * which is removed at the end. Run it with
 * `PI_SDK_DIR=... npm test` (or `node verify.mjs`); it takes about half a minute, the
 * force-stop checks waiting out their timeouts like the real ones.
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const EXTENSION = join(HERE, "extensions", "background-bash.ts");

// ── 0. Locate the Pi SDK so its bare imports resolve outside the Pi runtime ──
const sdkRoot = (() => {
	if (process.env.PI_SDK_DIR) return process.env.PI_SDK_DIR;
	const bin = execFileSync("readlink", ["-f", execFileSync("which", ["pi"], { encoding: "utf-8" }).trim()], {
		encoding: "utf-8",
	}).trim();
	for (let dir = dirname(bin); dir !== "/"; dir = dirname(dir)) {
		const manifest = join(dir, "package.json");
		if (!existsSync(manifest)) continue;
		if (JSON.parse(readFileSync(manifest, "utf-8")).name === "@earendil-works/pi-coding-agent") return dir;
	}
	throw new Error("cannot locate @earendil-works/pi-coding-agent; set PI_SDK_DIR");
})();

registerHooks({
	resolve(specifier, context, next) {
		// Anchor the SDK's bare specifiers at its own node_modules, the way the Pi
		// runtime resolves them for an extension.
		if (specifier.startsWith("@earendil-works/") || specifier === "typebox") {
			return next(specifier, {
				...context,
				parentURL: pathToFileURL(join(sdkRoot, "node_modules", "anchor.mjs")).href,
			});
		}
		return next(specifier, context);
	},
});

// ── 1. A throwaway HOME, a random session, and a 400 ms background window ────
const AUTO_BG_MS = 400;
// Make privacy checks independent of the caller's umask.
process.umask(0o022);
const HOME = mkdtempSync(join(tmpdir(), "pi-background-bash-verify-"));
const AGENT_DIR = join(HOME, ".pi", "agent");
const TEMP_ROOT = join(HOME, "tmp");
mkdirSync(AGENT_DIR, { recursive: true });
mkdirSync(TEMP_ROOT);
process.env.TMPDIR = TEMP_ROOT;
process.env.HOME = HOME;
process.env.PI_CODING_AGENT_DIR = AGENT_DIR;
process.env.BACKGROUND_BASH_AUTO_BG_MS = String(AUTO_BG_MS);
// Let the extension's own inline self-check run as part of this harness.
process.env.BACKGROUND_BASH_SELF_TEST = "1";

const SESSION_ID = `verify-${process.pid}-${Math.random().toString(16).slice(2, 10)}`;
const WORK_DIR = join(HOME, "work");
mkdirSync(WORK_DIR, { recursive: true });
// The card can only say whole seconds; 400 ms rounds down, so the floor is what it prints.
const AUTO_BG_LABEL = `${Math.max(1, Math.round(AUTO_BG_MS / 1000))}s`;

const checks = [];
const check = (name, ok, detail) => {
	checks.push([name, ok]);
	console.log(`${ok ? "✅" : "✗"} ${name}${ok || detail === undefined ? "" : `\n     ${String(detail).slice(0, 400)}`}`);
};
const until = async (predicate, timeoutMs = 8_000) => {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (predicate()) return true;
		await new Promise((resolve) => setTimeout(resolve, 40));
	}
	return predicate();
};
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// ── 2. A stub Pi host: record tools, messages and UI frames ─────────────────
const tools = new Map();
const messageRenderers = new Map();
const commands = new Map();
const calls = { messages: [], status: [], widgets: [] };
let pickedKill = false;
const selectCalls = [];
const ui = {
	setWidget: (key, value) => calls.widgets.push([key, value]),
	setStatus: (key, value) => calls.status.push([key, value]),
	notify: () => {},
	select: async (title, items) => {
		selectCalls.push({ title, items });
		if (pickedKill) return undefined;
		const kill = items.find((item) => item === "Kill" || item === "Force kill");
		if (kill !== undefined) {
			pickedKill = true;
			return kill;
		}
		return items[0];
	},
	input: async () => { throw new Error("/bg should not ask for text when stopping a task"); },
	editor: async () => {},
};
const handlers = new Map();
const pi = {
	registerTool: (def) => tools.set(def.name, def),
	registerMessageRenderer: (type, renderer) => messageRenderers.set(type, renderer),
	registerCommand: (name, def) => commands.set(name, def),
	on: (event, handler) => handlers.set(event, handler),
	sendMessage: (message, opts) => calls.messages.push({ ...message, opts }),
};
const ctx = { ui, cwd: WORK_DIR, sessionManager: { getSessionId: () => SESSION_ID } };

const cards = () => calls.messages.filter((m) => m.customType === "background-bash-completion");
const cardsFor = (id) => cards().filter((m) => m.details?.taskId === id);
const isAlivePid = (pid) => {
	try {
		return !readFileSync(`/proc/${pid}/stat`, "utf-8").split(" ")[2].startsWith("Z");
	} catch {
		return false;
	}
};
const groupAlive = (pid) => {
	try {
		process.kill(-pid, 0);
		return true;
	} catch {
		return false;
	}
};
const lastStatus = () => calls.status.at(-1)?.[1];

// ── 3. Call the two tools the way Pi does: a distinct toolCallId per call ────
// Every backgrounded job is remembered with the toolCallId that spawned it, so the
// reports can be matched back to the exact call instead of to a count.
const jobs = new Map();
const jobOf = (result) => result.details?.backgroundJobs?.[0];
let toolCalls = 0;
const bash = async (command, signal, onUpdate) => {
	const toolCallId = `verify-call-${++toolCalls}`;
	const startedAt = Date.now();
	const result = await tools.get("bash").execute(toolCallId, { command }, signal, onUpdate, ctx);
	const job = jobOf(result);
	if (job) jobs.set(job.id, toolCallId);
	return { toolCallId, result, job, id: job?.id, text: String(result.content[0].text), elapsed: Date.now() - startedAt };
};
const task = async (params, signal) => {
	const result = await tools
		.get("bg")
		.execute(`verify-task-${++toolCalls}`, params, signal, undefined, ctx);
	return String(result.content[0].text);
};
const lastLine = (text) => String(text).split("\n").at(-1);
// The card shows the command the model asked for, shortened the way taskCard does it.
const shortOf = (command) => (command.length > 60 ? `${command.slice(0, 57)}...` : command);
const listed = (text, id) => String(text).split("\n").some((line) => line.startsWith(`${id} `));

// ── 4. Load the extension and register its tools ────────────────────────────
try {
	const module = await import(pathToFileURL(EXTENSION).href);
	module.default(pi);
	check(
		"the module loads and registers bash + bg",
		tools.size === 2 && tools.has("bash") && tools.has("bg"),
		[...tools.keys()].join(", "),
	);
} catch (error) {
	check("the module loads and registers bash + bg", false, error.stack);
	const hint = /live-log/.test(String(error?.stack))
		? "\n     (/bg's viewer is imported from lib/live-log.ts; the extension cannot load without it)"
		: "";
	console.log(`\nFAIL: the extension did not load${hint}`);
	rmSync(HOME, { recursive: true, force: true });
	process.exit(1);
}

// ── 4b. `bash` is one parameter, and nothing invites hand-detaching ─────────
const bashTool = tools.get("bash");
const bashParams = bashTool.parameters;
check(
	"bash takes `command` and nothing else: no run_in_background, no description",
	JSON.stringify(Object.keys(bashParams.properties ?? {})) === '["command"]' &&
		bashParams.additionalProperties === false &&
		JSON.stringify(bashParams.required) === '["command"]' &&
		!/run_in_background|no[hu]up|setsid|disown/i.test(bashTool.description),
	JSON.stringify({ properties: Object.keys(bashParams.properties ?? {}), additional: bashParams.additionalProperties, description: bashTool.description }),
);
check(
	"bash carries no guidelines and no background parameter in any form",
	(bashTool.promptGuidelines ?? []).length === 0 &&
		!/run_in_background/.test(JSON.stringify(bashTool.parameters)),
	JSON.stringify(bashTool.promptGuidelines),
);
check(
	"bash advertises the configured handover delay",
	[bashTool.description, bashTool.promptSnippet].every((text) => text?.includes(`after ${AUTO_BG_LABEL}`)),
);

// Load a separate module instance for each invalid Node timer value.
const advertisedFallbacks = [];
try {
	for (const invalid of ["180000ms", "0", "2147483648"]) {
		process.env.BACKGROUND_BASH_AUTO_BG_MS = invalid;
		const url = pathToFileURL(EXTENSION);
		url.searchParams.set("deadline", invalid);
		const { default: register } = await import(url.href);
		register({
			registerTool(def) { if (def.name === "bash") advertisedFallbacks.push(def.promptSnippet); },
			registerCommand() {}, registerMessageRenderer() {}, on() {},
		});
	}
} finally {
	process.env.BACKGROUND_BASH_AUTO_BG_MS = String(AUTO_BG_MS);
}
check(
	"invalid or out-of-range handover delays fall back to 180s",
	advertisedFallbacks.length === 3 && advertisedFallbacks.every((text) => text?.includes("after 180s")),
	JSON.stringify(advertisedFallbacks),
);

// ── 4c. The shell inherits PATH and does not intercept Python tools ────────
const pathBin = join(WORK_DIR, "bin");
mkdirSync(pathBin);
for (const [name, body] of Object.entries({
	pip: 'printf "pip %s\\n" "$*"',
	python3: 'printf "python3 %s\\n" "$*"',
	uv: 'echo "unexpected uv invocation" >&2; exit 90',
})) {
	writeFileSync(join(pathBin, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
}
const originalPath = process.env.PATH;
const fixturePath = `${pathBin}:${originalPath}`;
let lookupText;
try {
	process.env.PATH = fixturePath;
	lookupText = (await bash('set -e; printf "%s\\n" "$PATH"; pip --version; python3 -m pip --version')).text;
} catch (error) {
	lookupText = String(error);
} finally {
	process.env.PATH = originalPath;
}
check(
	"bash inherits PATH unchanged and runs pip and python3 without uv interception",
	lookupText === `${fixturePath}\npip --version\npython3 -m pip --version`,
	lookupText,
);

const shortCallStart = calls.messages.length;
const plainCommand = await bash("echo plain-command-fine");
check(
	"a short command answers directly: no job metadata, no task, no report",
	plainCommand.id === undefined &&
		plainCommand.result.details === undefined &&
		calls.messages.length === shortCallStart &&
		/^plain-command-fine$/m.test(plainCommand.text) &&
		!/auto-backgrounded/.test(plainCommand.text),
	JSON.stringify({ id: plainCommand.id, details: plainCommand.result.details, messages: calls.messages.length - shortCallStart, text: plainCommand.text }),
);

// ── 5. Auto-background: the deadline runs from spawn, and the card says it ──
// `exec` on purpose: the pid that ran the command is the pid of the sleep, so the kill
// check below has one process group and no orphaned half of a pipeline to explain.
const autoPidFile = join(HOME, "auto-bg-pid");
const autoCommand = `echo $$ > ${autoPidFile}; echo warming up; exec sleep 30`;
const autoBg = await bash(autoCommand);
const autoPid = Number(readFileSync(autoPidFile, "utf-8").trim());
const autoLines = autoBg.text.split("\n");
const autoLogPath = String(autoLines[0].split("full log: ")[1] ?? "");
const TASK_ROOT = dirname(autoLogPath);
const dirMode = statSync(TASK_ROOT).mode & 0o777;
const logMode = statSync(autoLogPath).mode & 0o777;
check(
	"task logs and their session directory are private even under a permissive umask",
	TASK_ROOT.startsWith(`${TEMP_ROOT}/pi-background-bash-`) && dirMode === 0o700 && logMode === 0o600,
	JSON.stringify({ dir: TASK_ROOT, dirMode: dirMode.toString(8), logMode: logMode.toString(8) }),
);
check(
	"a command still running at BACKGROUND_BASH_AUTO_BG_MS is backgrounded at that deadline, counted from spawn",
	autoBg.id !== undefined &&
		/^bg-[0-9a-f]{8}$/.test(autoBg.id) &&
		autoBg.elapsed >= AUTO_BG_MS - 100 &&
		autoBg.elapsed < 2_000 &&
		isAlivePid(autoPid),
	JSON.stringify({ id: autoBg.id, elapsed: autoBg.elapsed, alive: isAlivePid(autoPid), text: autoBg.text.slice(0, 200) }),
);
check(
	"the auto-background card names the task, its tail, its full log and the ways out",
	autoLines.length === 6 &&
		autoLines[0] ===
			`⟳ "${shortOf(autoCommand)}" (${autoBg.id}) — auto-backgrounded after ${AUTO_BG_LABEL}; still running; full log: ${TASK_ROOT}/${autoBg.id}.log` &&
		autoLines[1] === "warming up" &&
		autoLines[2] ===
			`Need the final result before continuing? → bg result ${autoBg.id} with wait: true` &&
		autoLines[3] === "Otherwise, continue independent work or end the turn; completion is reported automatically." &&
		autoLines[4] === `Need a snapshot? → bg result ${autoBg.id}` &&
		autoLines[5] === `Need to stop the task? → bg kill ${autoBg.id}`,
	JSON.stringify({ lines: autoLines }),
);
const autoJob = jobOf(autoBg.result);
check(
	"the auto-background answer hands the job metadata back to Pi, once",
	Boolean(autoBg.result.details?.backgroundJobs) &&
		autoBg.result.details.backgroundJobs.length === 1 &&
		autoJob.id === autoBg.id &&
		autoJob.command === autoCommand &&
		autoJob.name === shortOf(autoCommand) &&
		autoJob.cwd === WORK_DIR &&
		typeof autoJob.startTime === "number",
	JSON.stringify(autoJob),
);
const listRightAfterMove = await task({ action: "list" });
check(
	"a backgrounded task is listed by id and age",
	listed(listRightAfterMove, autoBg.id),
	listRightAfterMove,
);

// ── 6. kill waits for the group, answers in one line, keeps the log ─────────
const stoppedText = await task({ action: "kill", taskId: autoBg.id });
check(
	"kill waits for the whole group and says stopped with the log path",
	stoppedText === `Background task ${autoBg.id}: stopped. Log: ${autoLogPath}` &&
		// Read straight after the tool returned: the group is already gone, not dying.
		!isAlivePid(autoPid) &&
		!groupAlive(autoPid),
	JSON.stringify({ text: stoppedText, alive: isAlivePid(autoPid), group: groupAlive(autoPid) }),
);
await until(() => cardsFor(autoBg.id).length === 1);
const stopReport = cardsFor(autoBg.id)[0];
check(
	"a deliberate tool stop leaves one renderable Tidy report without a steer",
	cardsFor(autoBg.id).length === 1 &&
		stopReport?.display === true &&
		stopReport?.opts?.deliverAs === undefined &&
		stopReport?.opts?.triggerTurn === false &&
		lastLine(String(stopReport?.content)) === "Status: killed" &&
		stopReport?.details?.backgroundJob?.status === "killed",
	JSON.stringify({ reports: cardsFor(autoBg.id).length, display: stopReport?.display, opts: stopReport?.opts, lines: String(stopReport?.content).split("\n") }),
);
check(
	"the log of a task stopped on purpose survives, so its card path stays valid",
	existsSync(autoLogPath),
	autoLogPath,
);

// ── 7. A wait that sees the outcome leaves a quiet report ───────────────
const waitedCall = await bash("echo wait-me; sleep 2.5");
const waitText = await task({ action: "result", taskId: waitedCall.id, wait: true });
await until(() => cardsFor(waitedCall.id).length === 1);
const waitedReport = cardsFor(waitedCall.id)[0];
check(
	"a wait that got the outcome reports it, and the report does not wake the model again",
	waitText ===
		`"echo wait-me; sleep 2.5" (2s, ${waitedCall.id})\nwait-me\nLog: ${TASK_ROOT}/${waitedCall.id}.log\nStatus: completed` &&
		cardsFor(waitedCall.id).length === 1 &&
		waitedReport?.display === true &&
		waitedReport?.opts?.deliverAs === undefined &&
		waitedReport?.opts?.triggerTurn === false &&
		waitedReport?.details?.backgroundJob?.status === "done" &&
		waitedReport?.details?.backgroundJob?.exitCode === 0,
	JSON.stringify({ id: waitedCall.id, wait: waitText, reports: cardsFor(waitedCall.id).length, opts: waitedReport?.opts }),
);
check(
	"waiting on a finished task returns the same shape, immediately",
	(await task({ action: "result", taskId: waitedCall.id, wait: true })) === waitText &&
		(await task({ action: "result", taskId: waitedCall.id })) === waitText,
	waitText,
);

// ── 7b. A snapshot does not resolve a wait; cancellation leaves the job alive ──
const releaseCancelled = join(WORK_DIR, "release-cancelled");
const cancelCall = await bash(`echo cancel-me; while [ ! -f ${JSON.stringify(releaseCancelled)} ]; do sleep 0.05; done; echo finished-after-cancel`);
const cancelController = new AbortController();
let waitSettled = false;
const cancelledWait = task({ action: "result", taskId: cancelCall.id, wait: true }, cancelController.signal)
	.then((text) => { waitSettled = true; return text; });
const duringWait = await task({ action: "result", taskId: cancelCall.id });
check(
	"a snapshot returns while another result call is waiting on the same task",
	lastLine(duringWait) === "Status: running" && !waitSettled,
	JSON.stringify({ duringWait, waitSettled }),
);
cancelController.abort();
const cancelledText = await cancelledWait;
const runningAfterCancel = await task({ action: "result", taskId: cancelCall.id });
writeFileSync(releaseCancelled, "");
const cancelReported = await until(() => cardsFor(cancelCall.id).length === 1);
const cancelReport = cardsFor(cancelCall.id)[0];
check(
	"an aborted wait leaves the task running and still lets the eventual completion wake the agent",
	lastLine(cancelledText) === "Status: wait cancelled; task still running" &&
		lastLine(runningAfterCancel) === "Status: running" &&
		cancelReported &&
		cardsFor(cancelCall.id).length === 1 &&
		cancelReport?.display === true &&
		cancelReport?.opts?.deliverAs === "steer" &&
		cancelReport?.opts?.triggerTurn === true &&
		String(cancelReport?.content).includes("finished-after-cancel") &&
		lastLine(String(cancelReport?.content)) === "Status: completed",
	JSON.stringify({ id: cancelCall.id, wait: cancelledText, runningAfterCancel, report: cancelReport }),
);

// ── 7d. A foreground task is not a background task yet ─────────────────────
// Started without awaiting: while it is still the tool call's own command, nothing may
// list it or wait on it. It moves at the deadline all the same, and the wait after that
// hands the outcome over without a second wake (checked in 7).
const foregroundCall = bash("exec sleep 2.5");
await until(() => (calls.status.at(-1)?.[1] ?? "").includes("running"));
const listWhileForeground = await task({ action: "list" });
const movedCall = await foregroundCall;
check(
	"a foreground command is not listed as a background task; once it moves, it is",
	listWhileForeground === "No running background tasks." &&
		movedCall.id !== undefined &&
		movedCall.elapsed < 2_000 &&
		listed(await task({ action: "list" }), movedCall.id),
	JSON.stringify({ during: listWhileForeground, id: movedCall.id, elapsed: movedCall.elapsed }),
);
check(
	"the command that moved is the one the tool answered with, and its wait still reports once",
	(await task({ action: "result", taskId: movedCall.id, wait: true })).includes(movedCall.id) &&
		(await until(() => cardsFor(movedCall.id).length === 1)) &&
		cardsFor(movedCall.id).length === 1 &&
		cardsFor(movedCall.id)[0]?.opts?.triggerTurn === false &&
		cardsFor(movedCall.id)[0]?.details?.backgroundJob?.toolCallId === movedCall.toolCallId,
	JSON.stringify({ id: movedCall.id, reports: cardsFor(movedCall.id).length, job: cardsFor(movedCall.id)[0]?.details?.backgroundJob }),
);

// ── 8. A stop the group ignores: timeout, then manual escalation in /bg ─────
// The shell dies on SIGTERM, its child does not (SIG_IGN survives exec), so the group
// outlives the shell. A kill that answered "stopped" here would be lying: the tool must
// wait for the group, give up at its timeout with the retry hint, and force must finish it.
const stubbornShell = join(HOME, "stubborn-shell-pid");
const stubbornChild = join(HOME, "stubborn-child-pid");
const stubbornCall = await bash(
	`echo $$ > ${stubbornShell}; ( trap '' TERM; exec sleep 30 ) & echo $! > ${stubbornChild}; wait`,
);
const stubbornShellPid = Number(readFileSync(stubbornShell, "utf-8").trim());
const stubbornChildPid = Number(readFileSync(stubbornChild, "utf-8").trim());
const stubbornTimedOut = await task({ action: "kill", taskId: stubbornCall.id });
const stubbornStillListed = await task({ action: "list" });
check(
	"a stop the group ignores waits for the group, then times out with the force hint",
	stubbornTimedOut ===
		`Background task ${stubbornCall.id}: stop timed out; the task remains tracked; force stop is available in /bg. Log: ${TASK_ROOT}/${stubbornCall.id}.log` &&
		// The shell is gone, its TERM-ignoring child is not: only the group explains the timeout.
		!isAlivePid(stubbornShellPid) &&
		isAlivePid(stubbornChildPid) &&
		listed(stubbornStillListed, stubbornCall.id),
	JSON.stringify({ text: stubbornTimedOut, shell: isAlivePid(stubbornShellPid), child: isAlivePid(stubbornChildPid), list: stubbornStillListed }),
);
await commands.get("bg").handler(undefined, ctx);
await until(() => cardsFor(stubbornCall.id).length === 1);
const stubbornReport = cardsFor(stubbornCall.id)[0];
const forceMenu = selectCalls.find(({ title }) => title.includes(stubbornCall.id.slice(-8)));
check(
	"/bg offers Force kill after a normal stop times out and records the result quietly",
	forceMenu?.items.includes("Force kill") && !forceMenu.items.includes("Kill") &&
		!isAlivePid(stubbornChildPid) &&
		!groupAlive(stubbornShellPid) &&
		cardsFor(stubbornCall.id).length === 1 &&
		stubbornReport?.display === true &&
		stubbornReport?.opts?.triggerTurn === false &&
		stubbornReport?.details?.backgroundJob?.status === "killed",
	JSON.stringify({ forceMenu, child: isAlivePid(stubbornChildPid), report: stubbornReport?.details?.backgroundJob }),
);
check(
	"killing a task that already finished reports that instead of signalling a reused pid",
	(await task({ action: "kill", taskId: waitedCall.id })) ===
		`Background task ${waitedCall.id}: already finished. Log: ${TASK_ROOT}/${waitedCall.id}.log`,
	await task({ action: "kill", taskId: waitedCall.id }),
);

// ── 9. /bg: stop without asking for input, and release an active wait ───────
const victimCall = await bash("echo about-to-be-killed; exec sleep 30");
pickedKill = false;
const victimMenuStart = selectCalls.length;
await commands.get("bg").handler(undefined, ctx);
await until(() => cardsFor(victimCall.id).length === 1);
const killReport = cardsFor(victimCall.id)[0];
const killLines = String(killReport?.content ?? "").split("\n");
// The line just above `Log: ` is the tail; the outcome is always the last line.
const killLogIndex = killLines.findIndex((line) => line.startsWith("Log: "));
check(
	"a user kill from /bg stops directly and records the outcome without waking the agent",
	killReport !== undefined &&
		killLines[0].includes(victimCall.id) &&
		killLines.at(-1) === "Status: killed" &&
		killLogIndex > 0 &&
		killLines[killLogIndex - 1] === "about-to-be-killed" &&
		killReport.display === true &&
		killReport.opts?.deliverAs === undefined &&
		killReport.opts?.triggerTurn === false &&
		killReport.details?.backgroundJob?.toolCallId === victimCall.toolCallId,
	JSON.stringify({ id: victimCall.id, lines: killLines, opts: killReport?.opts }),
);
const menuItems = selectCalls[victimMenuStart]?.items ?? [];
const actions = selectCalls[victimMenuStart + 1]?.items ?? [];
check(
	"/bg shows task ids and states, and offers only normal Kill for an untouched task",
	menuItems.some((item) => item.includes(victimCall.id.slice(-8)) && /· running \(\d+s\)/.test(item)) &&
		menuItems.some((item) => item.includes(stubbornCall.id.slice(-8)) && /· killed$/.test(item)) &&
		actions.includes("Kill") && !actions.includes("Force kill"),
	JSON.stringify({ menuItems, actions }),
);
const waitingVictim = await bash("exec sleep 30");
const waitingOnVictim = task({ action: "result", taskId: waitingVictim.id, wait: true });
pickedKill = false;
await commands.get("bg").handler(undefined, ctx);
const stoppedWait = await waitingOnVictim;
const stoppedWaitReports = cardsFor(waitingVictim.id);
check(
	"a user kill completes the active wait with a killed status and no second wake",
	lastLine(stoppedWait) === "Status: killed" &&
		stoppedWaitReports.length === 1 && stoppedWaitReports[0]?.opts?.triggerTurn === false,
	JSON.stringify({ stoppedWait, reports: stoppedWaitReports }),
);

// The output view moved out of this extension: /bg must be calling the shared viewer, so
// nothing here draws its own editor any more.
const viewer = await import(pathToFileURL(join(HERE, "lib", "live-log.ts")).href).catch((error) => ({ error }));
check(
	"/bg's Show Output is the viewer from lib/live-log.ts",
	typeof viewer?.showLiveLog === "function",
	String(viewer?.error ?? typeof viewer?.showLiveLog),
);

// ── 10. Cards: outcome last, evidence, one head-and-tail excerpt ────────────
// `sleep 2.5` keeps every one of these fixtures alive past the 400 ms deadline, so each
// ends as a background job with a report — the only place a card is rendered from.
const wide = (tag) =>
	`sleep 2.5; echo HEAD-${tag}; for i in $(seq 1 4000); do echo "pad-$i-xxxxxxxxxxxxxxxxxxxxxxxx"; done; echo TAIL-${tag}`;
const failedCall = await bash("sleep 2.5; echo boom; exit 3");
const successCall = await bash("sleep 2.5; echo slow-enough-to-report");
const failedWideCall = await bash(`${wide("FAIL")}; exit 3`);
const okWideCall = await bash(wide("OK"));
const coloredCall = await bash("sleep 2.5; printf '\\033[31mred\\033[0m done\\n'");
const lineLimited = [];
for (const [total, limit, exit] of [[24, 20, 0], [110, 100, 3]]) {
	const call = await bash(`sleep 2.5; printf 'L%03d\\n' {1..${total}}; exit ${exit}`);
	lineLimited.push({ id: call.id, total, limit });
}
const repeatedCall = await bash("sleep 2.5; printf '🙂%.0s' {1..1024}");
for (const id of [failedCall.id, successCall.id, failedWideCall.id, okWideCall.id, coloredCall.id,
	...lineLimited.map((c) => c.id), repeatedCall.id]) {
	await until(() => cardsFor(id).length === 1, 10_000);
}
for (const { id, total, limit } of lineLimited) {
	const expectedTail = `L${String(total).padStart(3, "0")}`;
	const report = cardsFor(id)[0];
	const waited = await task({ action: "result", taskId: id });
	check(
		`a ${total}-line log under the byte cap keeps both ends in the card and wait result`,
		[report?.content ?? "", waited].every((text) => {
			const rows = text.match(/^L\d+$/gm) ?? [];
			return rows.length === limit && rows[0] === "L001" && rows.at(-1) === expectedTail &&
				text.includes("\n…(middle omitted)\n");
		}),
		JSON.stringify({ id, report: report?.content }),
	);
}
const repeatedExcerpt = cardsFor(repeatedCall.id)[0]?.details?.tail?.split("\n");
check(
	"identical head and tail windows still show an omission and clip an overlong UTF-8 line by bytes",
	repeatedExcerpt?.length === 3 && repeatedExcerpt[1] === "…(middle omitted)" &&
		repeatedExcerpt[0] === "🙂".repeat(128) && repeatedExcerpt[2] === "🙂".repeat(128),
	JSON.stringify(repeatedExcerpt?.map((line) => [line.slice(0, 16), Buffer.byteLength(line)])),
);
const successReport = cardsFor(successCall.id)[0];
const successLines = String(successReport?.content ?? "").split("\n");
check(
	"a success card is description -> tail -> log -> outcome last",
	successLines.length >= 4 &&
		/^".*" \(.*, bg-[0-9a-f]{8}\)$/.test(successLines[0]) &&
		String(successReport?.content).includes("slow-enough-to-report") &&
		successLines.at(-2)?.startsWith("Log: ") === true &&
		successLines.at(-1) === "Status: completed" &&
		successReport?.display === true &&
		successReport?.opts?.deliverAs === "steer",
	JSON.stringify({ lines: successLines, opts: successReport?.opts }),
);
const failedReport = cardsFor(failedCall.id)[0];
check(
	"a failure card ends with the exit code",
	failedCall.id !== undefined &&
		String(failedReport?.content).includes("boom") &&
		lastLine(String(failedReport?.content)) === "Status: failed (exit 3)" &&
		failedReport?.details?.backgroundJob?.status === "failed" &&
		failedReport?.details?.backgroundJob?.exitCode === 3,
	JSON.stringify({ id: failedCall.id, card: failedReport?.content, job: failedReport?.details?.backgroundJob }),
);
check(
	"a truncated failure excerpt keeps the first line and the last line, and names the omission",
	failedWideCall.id !== undefined &&
		String(cardsFor(failedWideCall.id)[0]?.content).includes("HEAD-FAIL") &&
		String(cardsFor(failedWideCall.id)[0]?.content).includes("TAIL-FAIL") &&
		String(cardsFor(failedWideCall.id)[0]?.content).includes("…(middle omitted)"),
	JSON.stringify({ id: failedWideCall.id, card: String(cardsFor(failedWideCall.id)[0]?.content).slice(0, 300) }),
);
check(
	"a success card gets the 1 KB head-and-tail excerpt, and drops the middle",
	okWideCall.id !== undefined &&
		String(cardsFor(okWideCall.id)[0]?.content).includes("HEAD-OK") &&
		String(cardsFor(okWideCall.id)[0]?.content).includes("TAIL-OK") &&
		String(cardsFor(okWideCall.id)[0]?.content).includes("…(middle omitted)") &&
		!String(cardsFor(okWideCall.id)[0]?.content).includes("pad-2000-"),
	JSON.stringify({ id: okWideCall.id, card: String(cardsFor(okWideCall.id)[0]?.content).slice(0, 300) }),
);
check(
	"a card strips terminal escapes but keeps the text",
	coloredCall.id !== undefined &&
		!String(cardsFor(coloredCall.id)[0]?.content).includes("\u001b") &&
		String(cardsFor(coloredCall.id)[0]?.content).includes("red done"),
	JSON.stringify({ id: coloredCall.id, card: cardsFor(coloredCall.id)[0]?.content }),
);
check(
	"an auto-backgrounded task ends in the same card shape as any other",
	String(cardsFor(successCall.id)[0]?.details?.logPath ?? "").startsWith(TASK_ROOT) &&
		successLines.at(-1) === "Status: completed",
	JSON.stringify({ logPath: cardsFor(successCall.id)[0]?.details?.logPath }),
);

// ── 11. A running snapshot does not claim future completion ────────────────
const releaseSnapshot = join(WORK_DIR, "release-snapshot");
const snapshotCall = await bash(`echo started-work; while [ ! -f ${JSON.stringify(releaseSnapshot)} ]; do sleep 0.05; done; echo finished-work`);
const peekText = await task({ action: "result", taskId: snapshotCall.id });
check(
	"result returns a snapshot without waiting for exit by default",
	snapshotCall.id !== undefined &&
		peekText.includes("started-work") &&
		peekText.includes("Log: ") &&
		lastLine(peekText) === "Status: running",
	JSON.stringify({ id: snapshotCall.id, text: peekText }),
);
writeFileSync(releaseSnapshot, "");
const snapshotReported = await until(() => cardsFor(snapshotCall.id).length === 1, 10_000);
const snapshotReport = cardsFor(snapshotCall.id)[0];
check(
	"after a snapshot, an unclaimed completion still wakes the agent exactly once",
	snapshotReported &&
		cardsFor(snapshotCall.id).length === 1 &&
		snapshotReport?.opts?.triggerTurn === true &&
		String(snapshotReport?.content).includes("finished-work") &&
		lastLine(String(snapshotReport?.content)) === "Status: completed",
	JSON.stringify({ id: snapshotCall.id, card: snapshotReport }),
);

// Read immediately when the footer reports no running tasks, before the completion notice.
const releaseJustFinished = join(WORK_DIR, "release-just-finished");
const justFinishedCall = await bash(`while [ ! -f ${JSON.stringify(releaseJustFinished)} ]; do sleep 0.05; done; echo ready-to-claim; exit 7`);
const originalSetStatus = ui.setStatus;
let pendingBeforeRead = false;
const readOnExit = new Promise((resolve, reject) => {
	ui.setStatus = (key, value) => {
		originalSetStatus(key, value);
		if (key !== "background-tasks" || value !== undefined) return;
		// Read in the exit callback, without depending on wall-clock scheduling.
		pendingBeforeRead = cardsFor(justFinishedCall.id).length === 0;
		task({ action: "result", taskId: justFinishedCall.id }).then(resolve, reject);
	};
});
let readFinished;
try {
	writeFileSync(releaseJustFinished, "");
	readFinished = await Promise.race([readOnExit, sleep(2500).then(() => "")]);
} finally {
	ui.setStatus = originalSetStatus;
}
const claimedReport = cardsFor(justFinishedCall.id)[0];
check(
	"a non-waiting result that reads a finished job suppresses the pending wake, not the card",
	pendingBeforeRead && readFinished.includes("ready-to-claim") &&
		lastLine(readFinished) === "Status: failed (exit 7)" &&
		cardsFor(justFinishedCall.id).length === 1 && claimedReport?.display === true &&
		claimedReport?.opts?.triggerTurn === false &&
		claimedReport?.details?.backgroundJob?.toolCallId === justFinishedCall.toolCallId,
	JSON.stringify({ pendingBeforeRead, readFinished, claimedReport }),
);

// ── 12. Foreground: Escape kills, a signal is named, a failure throws ───────
// The abort arm only exists while the call is still foreground, so this escapes inside
// the 400 ms window, as soon as the shell has written its pid.
const fgPidFile = join(HOME, "foreground-pid");
const fgController = new AbortController();
const pendingForeground = bash(`echo $$ > ${fgPidFile}; sleep 30`, fgController.signal);
const fgPid = (await until(() => {
	try {
		return readFileSync(fgPidFile, "utf-8").trim().length > 0;
	} catch {
		return false;
	}
}, 4_000))
	? Number(readFileSync(fgPidFile, "utf-8").trim())
	: 0;
const fgWasAlive = fgPid > 0 && isAlivePid(fgPid);
fgController.abort();
let fgError;
try {
	await pendingForeground;
} catch (error) {
	fgError = error;
}
await until(() => fgPid > 0 && !isAlivePid(fgPid), 3_000);
check(
	"aborting a foreground command kills it and reports Command aborted",
	fgWasAlive && /Command aborted/.test(String(fgError?.message)) && !isAlivePid(fgPid),
	JSON.stringify({ pid: fgPid, alive: isAlivePid(fgPid), error: String(fgError?.message).slice(0, 160) }),
);

let signalError;
try {
	await bash("echo before-signal; kill -TERM $$");
} catch (error) {
	signalError = error;
}
check(
	"a foreground command killed by a signal is reported by name, with its output",
	/Command terminated by SIGTERM/.test(String(signalError?.message)) &&
		String(signalError?.message).includes("before-signal"),
	JSON.stringify({ error: String(signalError?.message).slice(0, 160) }),
);

let exitError;
try {
	await bash("echo fine; exit 4");
} catch (error) {
	exitError = error;
}
check(
	"a foreground command that exits non-zero throws its output",
	String(exitError?.message) === "fine",
	JSON.stringify({ error: String(exitError?.message) }),
);

// ── 13. `output` is gone; unknown actions fail loudly ──────────────────────
let outputGone = false;
try {
	await task({ action: "output", taskId: waitedCall.id });
} catch (error) {
	outputGone = /Unsupported action/.test(String(error?.message));
}
const taskTool = tools.get("bg");
check(
	"bg exposes list, result and kill, with optional wait only for result",
	outputGone &&
		(taskTool.promptGuidelines ?? []).length === 0 &&
		taskTool.promptSnippet === undefined &&
		taskTool.parameters.properties.action.enum?.join(",") === "list,result,kill" &&
		taskTool.parameters.properties.wait.type === "boolean" &&
		Object.keys(taskTool.parameters.properties).join(",") === "action,taskId,wait" &&
		taskTool.parameters.additionalProperties === false,
	JSON.stringify({ outputGone, snippet: taskTool.promptSnippet, schema: taskTool.parameters }),
);
const invalidWaitErrors = [];
for (const action of ["list", "kill"]) {
	try {
		await task({ action, taskId: waitedCall.id, wait: true });
	} catch (error) {
		invalidWaitErrors.push(String(error?.message));
	}
}
check(
	"wait is rejected on list and kill rather than silently ignored",
	invalidWaitErrors.length === 2 && invalidWaitErrors.every((text) => /wait is only valid for result/.test(text)),
	JSON.stringify(invalidWaitErrors),
);

// ── 14. Drain: the footer clears and no widget was mounted ────────────────
const leftovers = (await task({ action: "list" })).match(/bg-[0-9a-f]{8}/g) ?? [];
for (const id of leftovers) await task({ action: "kill", taskId: id }).catch(() => {});
const cleared = await until(() => lastStatus() === undefined, 8_000);
check(
	"the footer clears when nothing is running and no widget is shown",
	cleared && calls.status.some(([, value]) => value?.includes("running")) && calls.widgets.length === 0,
	JSON.stringify({ status: calls.status.slice(-4), widgets: calls.widgets.slice(-4) }),
);

// ── 14b. One report per job, naming the exact tool call that started it ────
await until(() => [...jobs.keys()].every((id) => cardsFor(id).length >= 1), 8_000);
const perJob = [...jobs.entries()].map(([id, toolCallId]) => ({ id, toolCallId, reports: cardsFor(id) }));
check(
	"every backgrounded job reports exactly once, carrying its job id and origin toolCallId",
	perJob.length >= 8 &&
		perJob.every(
			({ id, toolCallId, reports }) =>
				reports.length === 1 &&
				reports[0].details.backgroundJob?.id === id &&
				reports[0].details.backgroundJob?.toolCallId === toolCallId &&
				reports[0].details.taskId === id,
		),
	JSON.stringify(perJob.map(({ id, toolCallId, reports }) => [id, toolCallId, reports.length, reports[0]?.details?.backgroundJob?.toolCallId])),
);

// ── 14c. Reports are visible to Tidy, independent of waking the model ──────
check(
	"each report can render, but only an unclaimed outcome uses steer and wakes the model",
	calls.messages.every((m) => m.display === true) &&
		calls.messages.every(
			(m) => (m.opts?.deliverAs === "steer" && m.opts?.triggerTurn === true) ||
				(m.opts?.deliverAs === undefined && m.opts?.triggerTurn === false),
		) &&
		calls.messages.some((m) => m.opts?.triggerTurn === true) &&
		calls.messages.some((m) => m.opts?.triggerTurn === false),
	JSON.stringify(calls.messages.map((m) => [m.display, m.opts])),
);

// ── 15. Shutdown awaits the group and records the outcome quietly ──────────
// Both kinds of live task are backgrounded in this build, so both go through the stop path
// that waits for the group. Each writes its own pid, so the check does not depend on how
// the shell rewrites its command line.
const shutdownPids = join(HOME, "shutdown-pids");
const shutdownCalls = [];
for (const name of ["a", "b"]) {
	shutdownCalls.push(await bash(`echo $$ >> ${shutdownPids}; exec sleep 30`));
}
const shutdownPidList = readFileSync(shutdownPids, "utf-8").trim().split("\n").filter(Boolean).map(Number);
const bothAlive = shutdownPidList.length === 2 && shutdownPidList.every(isAlivePid);
const beforeShutdown = calls.messages.length;
const shutdownStarted = Date.now();
await handlers.get("session_shutdown")();
const shutdownMs = Date.now() - shutdownStarted;
check(
	"shutdown kills every task of this session and waits for the group",
	bothAlive &&
		shutdownPidList.every((pid) => !isAlivePid(pid)) &&
		shutdownPidList.every((pid) => !groupAlive(pid)) &&
		shutdownMs < 5_000,
	JSON.stringify({ pids: shutdownPidList, bothAlive, alive: shutdownPidList.map(isAlivePid), shutdownMs }),
);
const shutdownReports = calls.messages.slice(beforeShutdown);
check(
	"reports sent during shutdown can be replayed by Tidy without waking the agent",
	shutdownReports.length === 2 &&
		shutdownReports.every(
			(m) =>
				m.display === true &&
				m.opts?.triggerTurn === false &&
				m.opts?.deliverAs === undefined &&
				m.details?.backgroundJob?.status === "killed" &&
				shutdownCalls.some((call) => call.id === m.details?.backgroundJob?.id),
		),
	JSON.stringify(shutdownReports.map((m) => [m.display, m.opts, m.details?.backgroundJob])),
);

// ── 16. The completion notice as a card, not raw text ──────────────────────
// pi hands a custom renderer's component straight to the transcript and wraps it in
// nothing, which is where "it looks like a message typed into my conversation" came from.
// Render the component here and assert on the lines it produces.
const { initTheme } = await import("@earendil-works/pi-coding-agent");
let themeReady = true;
try {
	initTheme();
} catch {
	themeReady = false;
}
const messageRenderer = messageRenderers.get("background-bash-completion");
// `bg` is required now: the card builds its own Box, so the renderer calls theme.bg.
const fakeTheme = { fg: (_color, text) => text, bold: (text) => text, bg: (_color, text) => text };
const renderCard = (message, expanded) =>
	messageRenderer
		? String(messageRenderer(message, { expanded, outputPad: 1 }, fakeTheme).render(100).join("\n"))
		: "";
const synthetic = {
	customType: "background-bash-completion",
	content: "raw fallback text",
	details: {
		taskId: "bg-12345678",
		status: "completed",
		command: "echo hi",
		durationMs: 1500,
		logPath: "/tmp/example.log",
		tail: Array.from({ length: 12 }, (_, i) => `line ${i + 1}`).join("\n"),
	},
};
const collapsed = renderCard(synthetic, false);
const expanded = renderCard(synthetic, true);
check(
	"the completion card is a card: Status title, command row, collapsed body, log footer",
	Boolean(messageRenderer) &&
		/⏵ bg-12345678 · Status: completed/.test(collapsed) &&
		collapsed.includes("$ echo hi") &&
		collapsed.includes("Log: /tmp/example.log") &&
		(!themeReady || /\(7 earlier lines,/.test(collapsed)) &&
		!/^line 1$/m.test(collapsed),
	JSON.stringify({ themeReady, collapsed: collapsed.slice(0, 400) }),
);
check(
	"expanding the card drops the hint and shows the whole tail",
	expanded.includes("line 12") &&
		(!themeReady || !/earlier lines/.test(expanded)) &&
		expanded.split("\n").length > collapsed.split("\n").length,
	JSON.stringify({ expanded: expanded.slice(0, 400) }),
);
// pi skips its own customMessageBg box as soon as a renderer is registered, so the frame
// has to be drawn by the renderer. Tag the background and require it on every line: that
// is a whole frame — no line of the card left outside it, top and bottom padding included.
const bgTheme = {
	fg: (_color, text) => text,
	bold: (text) => text,
	bg: (_color, text) => `<bg>${text}</bg>`,
};
const framed = messageRenderer
	? String(messageRenderer(synthetic, { expanded: false, outputPad: 1 }, bgTheme).render(100).join("\n")).split("\n")
	: [];
check(
	"the card draws its own frame: every line sits inside the background box",
	framed.length > 0 && framed.every((line) => line.startsWith("<bg>") && line.endsWith("</bg>")),
	JSON.stringify(framed.slice(0, 3)),
);
// The frame's colour follows the outcome, by the tool cards' own rule. Read the colour off
// the theme instead of the lines, so the check survives a theme where two panels are close.
const frameKeys = (message) => {
	const seen = new Set();
	const keyTheme = { fg: (_color, text) => text, bold: (text) => text, bg: (color, text) => (seen.add(color), text) };
	messageRenderer(message, { expanded: false, outputPad: 1 }, keyTheme).render(100);
	return [...seen].join(",");
};
const withStatus = (status) => ({ ...synthetic, details: { ...synthetic.details, status } });
check(
	"the frame colour follows the outcome, as pi's tool cards do",
	frameKeys(synthetic) === "toolSuccessBg" &&
		frameKeys(withStatus("failed (exit 1)")) === "toolErrorBg" &&
		frameKeys(withStatus("killed by user: swapped branch")) === "toolSuccessBg" &&
		frameKeys({ ...synthetic, details: { taskId: "bg-x" } }) === "customMessageBg",
	JSON.stringify({
		completed: frameKeys(synthetic),
		failed: frameKeys(withStatus("failed (exit 1)")),
		killed: frameKeys(withStatus("killed by user: swapped branch")),
		stale: frameKeys({ ...synthetic, details: { taskId: "bg-x" } }),
	}),
);
check(
	"an entry written before the card existed still renders its text",
	renderCard({ content: "old card\nStatus: completed", details: { taskId: "bg-x" } }, false).includes("old card"),
	"fallback path",
);
const notice = cards().find((m) => m.details?.status === "completed" && m.details?.logPath);
check(
	"the completion notice carries what the card needs (status, command, log, tail, job)",
	Boolean(notice) &&
		typeof notice.details.command === "string" &&
		typeof notice.details.durationMs === "number" &&
		typeof notice.details.tail === "string" &&
		notice.details.tail.length > 0 &&
		typeof notice.details.backgroundJob?.endTime === "number",
	JSON.stringify(notice?.details ?? null).slice(0, 300),
);

const { liveLogChecks } = await import("./test/live-log.mjs");
await liveLogChecks(check);

// ── 17. Cleanup ─────────────────────────────────────────────────────────────
// TMPDIR lives under HOME, so this removes only the test's log and config tree.
rmSync(HOME, { recursive: true, force: true });

const failed = checks.filter(([, ok]) => !ok);
console.log(`\n${failed.length === 0 ? "PASS" : "FAIL"}: ${checks.length - failed.length}/${checks.length} checks`);
if (failed.length > 0) {
	for (const [name] of failed) console.log(`  ✗ ${name}`);
	process.exit(1);
}

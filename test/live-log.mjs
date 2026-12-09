#!/usr/bin/env node
/**
 * test/live-log.mjs — behavioural checks for lib/live-log.ts.
 *
 * The module is not an extension (extensions/ is the only scanned directory), so this file
 * exports `liveLogChecks(check)` for verify.mjs to call with its own `check`, and also runs
 * standalone (`node test/live-log.mjs`, with PI_SDK_DIR set or a pi binary that carries its
 * node_modules) for a tight loop while working on the viewer.
 *
 * The checks use a real temp log and real fs reads. The poll timer is injected, so "while
 * it is open" means: append to the file, fire the captured interval callback, render.
 */
import { execFileSync } from "node:child_process";
import { appendFileSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const TEST_FILE = fileURLToPath(import.meta.url);
const IS_MAIN = process.argv[1] !== undefined && resolve(process.argv[1]) === TEST_FILE;

function locateSdkRoot() {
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
}

if (IS_MAIN) {
	// Same anchoring as verify.mjs, so a standalone run resolves the extension's bare imports.
	// With a node_modules next to this package, normal resolution already works and the hook
	// is unnecessary; locating the SDK then stays a convenience, not a requirement.
	let sdkRoot;
	try {
		sdkRoot = locateSdkRoot();
	} catch {
		sdkRoot = undefined;
	}
	if (sdkRoot && existsSync(join(sdkRoot, "node_modules", "@earendil-works", "pi-coding-agent"))) {
		registerHooks({
			resolve(specifier, context, next) {
				if (specifier.startsWith("@earendil-works/") || specifier === "typebox") {
					return next(specifier, {
						...context,
						parentURL: pathToFileURL(join(sdkRoot, "node_modules", "anchor.mjs")).href,
					});
				}
				return next(specifier, context);
			},
		});
	}
}

let loaded;

async function load() {
	if (loaded) return loaded;
	const [liveLog, tui] = await Promise.all([
		import(pathToFileURL(join(HERE, "..", "lib", "live-log.ts")).href),
		import("@earendil-works/pi-tui"),
	]);
	loaded = { liveLog, visibleWidth: tui.visibleWidth, stripAnsi: tui.stripTerminalSequences };
	return loaded;
}

// The extension's sanitize is private; this is the same contract (strip escapes and control
// characters, keep tabs/newlines, CR becomes a newline). The viewer receives it, so the test
// proves the viewer applies whatever sanitizer the caller passed.
function sanitize(text) {
	let out = "";
	for (let i = 0; i < text.length; i++) {
		const code = text.charCodeAt(i);
		if (code === 0x1b) {
			const next = text.charCodeAt(i + 1);
			if (next === 0x5b) {
				i += 1;
				while (i + 1 < text.length && (text.charCodeAt(++i) < 0x40 || text.charCodeAt(i) > 0x7e)) {
					/* skip */
				}
			} else if (next === 0x5d) {
				i += 1;
				while (i + 1 < text.length) {
					const c = text.charCodeAt(++i);
					if (c === 0x07) break;
					if (c === 0x1b && text.charCodeAt(i + 1) === 0x5c) {
						i += 1;
						break;
					}
				}
			} else {
				i += 1;
			}
			continue;
		}
		if (code === 0x0a || code === 0x09) out += text[i];
		else if (code === 0x0d) out += "\n";
		else if (code >= 0x20 && code !== 0x7f) out += text[i];
	}
	return out;
}

const theme = { fg: (_color, text) => text, bold: (text) => text };

const makeTui = (rows = 12) => {
	const tui = {
		renders: 0,
		requestRender() {
			this.renders += 1;
		},
		terminal: { rows, columns: 80 },
	};
	return tui;
};

const makeTask = (logPath, extra = {}) => ({
	id: "bg-0123456789abcdef",
	command: "python train.py",
	pid: 4242,
	logPath,
	startedAt: Date.now(),
	...extra,
});

/** A fake clock: the view registers its interval, the test fires it by hand and sees clears. */
const makeClock = () => {
	const state = { interval: undefined, ms: undefined, cleared: [] };
	return {
		state,
		clock: {
			setInterval(callback, ms) {
				state.interval = callback;
				state.ms = ms;
				return 7;
			},
			clearInterval(handle) {
				state.cleared.push(handle);
			},
		},
	};
};

const bodyFor = (view, width, height) => view.render(width).slice(2, 2 + height);
const nonBlank = (lines) => lines.filter((line) => line.trim() !== "");
const timeouts = () => (process.getActiveResourcesInfo?.() ?? []).filter((name) => name === "Timeout").length;

export async function liveLogChecks(check) {
	const { liveLog, visibleWidth, stripAnsi } = await load();
	const dir = mkdtempSync(join(tmpdir(), "pi-live-log-"));
	const pathFor = (name) => join(dir, name);

	try {
		// ── 1. Bounded read ────────────────────────────────────────────────────
		const bigLine = "x".repeat(100);
		let bigText = `EARLY-MARKER ${bigLine}\n`;
		for (let i = 0; i < 4000; i++) bigText += `${bigLine} line-${i}\n`;
		bigText += "LATE-MARKER\n";
		const bigPath = pathFor("big.log");
		writeFileSync(bigPath, bigText);
		const bigSize = statSync(bigPath).size;

		const tail = liveLog.readLogTail(bigPath);
		const firstLine = tail.ok ? tail.text.split("\n").find((line) => line !== "") ?? "" : "";
		check(
			"readLogTail reads only a bounded, whole-line window from the end",
			tail.ok &&
				Buffer.byteLength(tail.text) <= liveLog.LIVE_LOG_MAX_TAIL_BYTES &&
				tail.truncated === true &&
				tail.totalBytes === bigSize &&
				tail.text.includes("LATE-MARKER") &&
				!tail.text.includes("EARLY-MARKER") &&
				firstLine.startsWith(bigLine) &&
				/^x{100} line-\d+$/.test(firstLine),
			JSON.stringify({ ok: tail.ok, bytes: tail.ok ? Buffer.byteLength(tail.text) : 0, firstLine: firstLine.length }),
		);
		check(
			"viewing does not touch the full log at the path",
			statSync(bigPath).size === bigSize && readFileSync(bigPath, "utf-8") === bigText,
			JSON.stringify({ size: statSync(bigPath).size, expected: bigSize }),
		);

		// A tail that starts inside a multi-byte character must not decode a replacement char.
		const utfPath = pathFor("utf.log");
		writeFileSync(utfPath, `header\n${"漢".repeat(50_000)}\n`);
		const utfTail = liveLog.readLogTail(utfPath);
		const utfFirstLine = utfTail.ok ? utfTail.text.split("\n")[0] : "";
		check(
			"the tail starts on a UTF-8 character boundary",
			utfTail.ok &&
				!utfTail.text.includes("\uFFFD") &&
				utfFirstLine.length > 0 &&
				[...utfFirstLine].every((char) => char === "漢"),
			JSON.stringify({ ok: utfTail.ok, chars: utfFirstLine.length, replacement: utfTail.ok && utfTail.text.includes("\uFFFD") }),
		);

		// ── 2. Empty vs read error, and the bounded window on screen ───────────
		const missingPath = pathFor("missing.log");
		const missingView = new liveLog.LiveLogView({
			tui: makeTui(),
			theme,
			task: makeTask(missingPath),
			sanitize,
			pollMs: 0,
			viewportHeight: 4,
		});
		const missingText = missingView.render(80).join("\n");
		check(
			"a missing log is a read error, not empty output",
			missingText.includes("cannot read log") &&
				missingText.includes("ENOENT") &&
				missingText.includes("read error: ENOENT") &&
				!missingText.includes("waiting for output"),
			JSON.stringify(missingView.render(80)),
		);
		missingView.dispose();

		const emptyPath = pathFor("empty.log");
		writeFileSync(emptyPath, "");
		const emptyView = new liveLog.LiveLogView({
			tui: makeTui(),
			theme,
			task: makeTask(emptyPath),
			sanitize,
			pollMs: 0,
			viewportHeight: 4,
		});
		const emptyText = emptyView.render(80).join("\n");
		check(
			"an empty log is distinct from a read error",
			emptyText.includes("(waiting for output)") && emptyText.includes("0 lines") && !emptyText.includes("ENOENT"),
			JSON.stringify(emptyView.render(80)),
		);
		emptyView.dispose();

		const bigView = new liveLog.LiveLogView({
			tui: makeTui(24),
			theme,
			task: makeTask(bigPath),
			sanitize,
			pollMs: 0,
			viewportHeight: 6,
		});
		const wideEnoughForPath = visibleWidth(bigPath) + 64;
		const bigLines = bigView.render(wideEnoughForPath);
		const bigBody = nonBlank(bodyFor(bigView, wideEnoughForPath, 6));
		check(
			"the viewer shows the end of a large log, names the window and the full path",
			bigBody.at(-1)?.includes("LATE-MARKER") &&
				!bigLines.join("\n").includes("EARLY-MARKER") &&
				bigLines.join("\n").includes(`Log: ${bigPath}`) &&
				bigLines.join("\n").includes("last 128 KiB of") &&
				bigLines.join("\n").includes("following"),
			JSON.stringify({ body: bigBody, status: bigLines[1] }),
		);
		check(
			"a clipped log path does not hide the viewer state",
			bigView.render(32)[1]?.includes("following") && !bigView.render(32)[1]?.includes(bigPath),
			bigView.render(32)[1],
		);
		bigView.dispose();

		// ── 3. Live append while open, redraw only on change, timer cleanup ────
		const livePath = pathFor("live.log");
		writeFileSync(livePath, "line-1\n");
		const liveTui = makeTui(12);
		const liveClock = makeClock();
		let closes = 0;
		const liveView = new liveLog.LiveLogView({
			tui: liveTui,
			theme,
			task: makeTask(livePath),
			sanitize,
			clock: liveClock.clock,
			viewportHeight: 5,
			onClose: () => {
				closes += 1;
			},
		});
		const firstPaint = liveView.render(80);
		check(
			"the viewer starts a poll and paints the current tail while following",
			liveClock.state.ms === liveLog.LIVE_LOG_POLL_MS &&
				typeof liveClock.state.interval === "function" &&
				nonBlank(bodyFor(liveView, 80, 5)).at(-1) === "line-1" &&
				firstPaint.join("\n").includes("following") &&
				liveTui.renders === 0,
			JSON.stringify({ ms: liveClock.state.ms, renders: liveTui.renders, firstPaint }),
		);

		appendFileSync(livePath, "line-2\n");
		liveClock.state.interval();
		const appendedText = liveView.render(80);
		check(
			"a real append appears while the viewer is open",
			liveTui.renders === 1 && nonBlank(bodyFor(liveView, 80, 5)).at(-1) === "line-2" && appendedText.join("\n").includes("line-2"),
			JSON.stringify({ renders: liveTui.renders, body: nonBlank(bodyFor(liveView, 80, 5)) }),
		);

		liveClock.state.interval();
		check("an unchanged poll does not request a redraw", liveTui.renders === 1, JSON.stringify({ renders: liveTui.renders }));

		liveView.handleInput("q");
		check(
			"q closes the view and clears its timer",
			closes === 1 && liveClock.state.cleared.length === 1 && liveClock.state.cleared[0] === 7 && liveTui.renders === 1,
			JSON.stringify({ closes, cleared: liveClock.state.cleared, renders: liveTui.renders }),
		);
		liveClock.state.interval();
		check("a stale timer callback after close changes nothing", liveTui.renders === 1, JSON.stringify({ renders: liveTui.renders }));
		liveView.dispose();
		check("dispose after close does not clear the timer twice", liveClock.state.cleared.length === 1, JSON.stringify(liveClock.state.cleared));

		// ── 4. Scrolling: pause without jumping, resume with End ───────────────
		const scrollPath = pathFor("scroll.log");
		writeFileSync(scrollPath, Array.from({ length: 30 }, (_, i) => `line-${i + 1}`).join("\n") + "\n");
		const scrollTui = makeTui(12);
		const scrollClock = makeClock();
		const scrollView = new liveLog.LiveLogView({
			tui: scrollTui,
			theme,
			task: makeTask(scrollPath),
			sanitize,
			clock: scrollClock.clock,
			viewportHeight: 5,
		});
		const atEnd = nonBlank(bodyFor(scrollView, 60, 5));
		check(
			"the viewer opens at the end of the log",
			atEnd.join(",") === "line-26,line-27,line-28,line-29,line-30" && scrollView.render(160).join("\n").includes("following"),
			JSON.stringify(atEnd),
		);

		scrollView.handleInput("\x1b[A");
		const afterUp = nonBlank(bodyFor(scrollView, 60, 5));
		check(
			"Up scrolls one line and pauses following",
			afterUp.join(",") === "line-25,line-26,line-27,line-28,line-29" && scrollView.render(160).join("\n").includes("paused"),
			JSON.stringify({ body: afterUp, status: scrollView.render(160)[1] }),
		);

		appendFileSync(scrollPath, "line-31\n");
		scrollClock.state.interval();
		const afterPausedAppend = nonBlank(bodyFor(scrollView, 60, 5));
		check(
			"a paused view does not jump when new output arrives",
			afterPausedAppend.join(",") === afterUp.join(",") && scrollView.render(160).join("\n").includes("paused"),
			JSON.stringify(afterPausedAppend),
		);

		scrollView.handleInput("\x1b[5~");
		const afterPageUp = nonBlank(bodyFor(scrollView, 60, 5));
		check("PgUp moves a whole page", afterPageUp.join(",") === "line-20,line-21,line-22,line-23,line-24", JSON.stringify(afterPageUp));

		scrollView.handleInput("\x1b[B");
		scrollView.handleInput("\x1b[B");
		const afterDown = nonBlank(bodyFor(scrollView, 60, 5));
		check("Down moves one line at a time", afterDown.join(",") === "line-22,line-23,line-24,line-25,line-26", JSON.stringify(afterDown));

		const beforeEndRenders = scrollTui.renders;
		scrollView.handleInput("\x1b[F");
		const afterEnd = nonBlank(bodyFor(scrollView, 60, 5));
		check(
			"End resumes following at the newest line",
			afterEnd.at(-1) === "line-31" && scrollView.render(160).join("\n").includes("following") && scrollTui.renders === beforeEndRenders + 1,
			JSON.stringify({ body: afterEnd, renders: scrollTui.renders }),
		);

		appendFileSync(scrollPath, "line-32\n");
		scrollClock.state.interval();
		check(
			"following keeps the newest line on screen after resume",
			nonBlank(bodyFor(scrollView, 60, 5)).at(-1) === "line-32",
			JSON.stringify(nonBlank(bodyFor(scrollView, 60, 5))),
		);

		const beforeBottomRenders = scrollTui.renders;
		scrollView.handleInput("\x1b[6~");
		scrollView.handleInput("\x1b[B");
		check(
			"PgDn/Down at the bottom neither move nor request a redraw",
			nonBlank(bodyFor(scrollView, 60, 5)).at(-1) === "line-32" && scrollTui.renders === beforeBottomRenders,
			JSON.stringify({ body: nonBlank(bodyFor(scrollView, 60, 5)), renders: scrollTui.renders }),
		);
		scrollView.dispose();

		// ── 4b. A paused viewport survives the bounded window sliding forward ──
		const slidePath = pathFor("slide.log");
		const slideLine = (i) => `line-${String(i).padStart(5, "0")}-${"x".repeat(48)}`;
		writeFileSync(slidePath, Array.from({ length: 2500 }, (_, i) => slideLine(i + 1)).join("\n") + "\n");
		const slideClock = makeClock();
		const slideView = new liveLog.LiveLogView({
			tui: makeTui(12),
			theme,
			task: makeTask(slidePath),
			sanitize,
			clock: slideClock.clock,
			viewportHeight: 5,
		});
		slideView.render(120);
		for (let i = 0; i < 10; i += 1) slideView.handleInput("\x1b[A");
		const pausedBody = nonBlank(bodyFor(slideView, 120, 5));
		appendFileSync(slidePath, [slideLine(2501), slideLine(2502), slideLine(2503)].join("\n") + "\n");
		slideClock.state.interval();
		const afterSlide = nonBlank(bodyFor(slideView, 120, 5));
		check(
			"a paused view stays on the same lines while the bounded window slides",
			pausedBody.length === 5 &&
				afterSlide.join("\n") === pausedBody.join("\n") &&
				slideView.render(120).join("\n").includes("paused"),
			JSON.stringify({ pausedBody, afterSlide }),
		);
		slideView.dispose();

		// ── 5. Safe width on a narrow console ──────────────────────────────────
		const narrowPath = pathFor("narrow.log");
		writeFileSync(narrowPath, `${"漢字".repeat(30)} tail\n${"a".repeat(300)}\n\u001b[31mred\u001b[0m done\n`);
		const narrowView = new liveLog.LiveLogView({
			tui: makeTui(8),
			theme,
			task: makeTask(narrowPath, { command: "cd /a/very/long/path && python some_script.py --with-a-long-argument" }),
			sanitize,
			pollMs: 0,
			viewportHeight: 4,
		});
		const widths = [1, 2, 3, 5, 8, 13, 20, 40, 80];
		const tooWide = [];
		let wrongShape = [];
		for (const width of widths) {
			const rendered = narrowView.render(width);
			if (rendered.length !== 4 + liveLog.LIVE_LOG_CHROME_LINES) wrongShape.push([width, rendered.length]);
			for (const line of rendered) {
				if (visibleWidth(line) > width) tooWide.push([width, visibleWidth(line), line]);
			}
		}
		check(
			"every rendered line fits the pane width, down to one column",
			tooWide.length === 0 && wrongShape.length === 0,
			JSON.stringify({ tooWide: tooWide.slice(0, 3), wrongShape }).slice(0, 400),
		);
		check("a zero-width pane renders nothing", narrowView.render(0).length === 0, JSON.stringify(narrowView.render(0)));
		const wideText = narrowView.render(80).join("\n");
		const widePlain = stripAnsi(wideText);
		check(
			"sanitized output reaches the pane without escape sequences",
			!wideText.includes("\u001b[31m") && widePlain.includes("red done") && widePlain.includes("漢字"),
			JSON.stringify(widePlain.split("\n").slice(0, 4)),
		);
		narrowView.dispose();

		// ── 6. An unchanged read is not sanitized again ────────────────────────
		let sanitizeCalls = 0;
		const countingView = new liveLog.LiveLogView({
			tui: makeTui(),
			theme,
			task: makeTask(narrowPath),
			sanitize: (text) => {
				sanitizeCalls += 1;
				return sanitize(text);
			},
			pollMs: 0,
			viewportHeight: 4,
		});
		const callsAfterPaint = sanitizeCalls;
		countingView.refresh();
		check(
			"a poll that finds nothing new skips sanitizing and redrawing",
			callsAfterPaint >= 1 && sanitizeCalls === callsAfterPaint,
			JSON.stringify({ callsAfterPaint, sanitizeCalls }),
		);
		countingView.dispose();

		// ── 7. A finished task stops polling and says so ───────────────────────
		const donePath = pathFor("done.log");
		writeFileSync(donePath, "done-line\n");
		const doneClock = makeClock();
		const doneView = new liveLog.LiveLogView({
			tui: makeTui(),
			theme,
			task: makeTask(donePath, { done: true }),
			sanitize,
			clock: doneClock.clock,
			viewportHeight: 4,
		});
		check(
			"a task that is already finished starts no timer and shows finished",
			doneClock.state.ms === undefined && doneView.render(80).join("\n").includes("finished"),
			JSON.stringify({ ms: doneClock.state.ms }),
		);
		doneView.dispose();

		const flipPath = pathFor("flip.log");
		writeFileSync(flipPath, "flip-line\n");
		const flipClock = makeClock();
		const flipTask = makeTask(flipPath);
		const flipView = new liveLog.LiveLogView({
			tui: makeTui(),
			theme,
			task: flipTask,
			sanitize,
			clock: flipClock.clock,
			viewportHeight: 4,
		});
		flipTask.done = true;
		flipClock.state.interval();
		check(
			"finishing while open stops the timer and marks the view finished",
			flipClock.state.cleared.length === 1 && flipView.render(80).join("\n").includes("finished"),
			JSON.stringify({ cleared: flipClock.state.cleared }),
		);
		flipView.dispose();
		check("dispose after finishing does not clear the timer twice", flipClock.state.cleared.length === 1, JSON.stringify(flipClock.state.cleared));

		// ── 8. The public entry point mounts through ui.custom and resolves ────
		const entryPath = pathFor("entry.log");
		writeFileSync(entryPath, "entry-line\n");
		const entryTui = makeTui(12);
		const timeoutsBefore = timeouts();
		let customCalls = 0;
		let notified = 0;
		let created;
		const ui = {
			custom(factory) {
				customCalls += 1;
				return new Promise((settle) => {
					created = factory(entryTui, theme, {}, (value) => settle(value));
				});
			},
			notify() {
				notified += 1;
			},
		};
		const pending = liveLog.showLiveLog(ui, makeTask(entryPath), sanitize);
		await Promise.resolve();
		check(
			"showLiveLog mounts a viewer through ui.custom",
			customCalls === 1 &&
				created !== undefined &&
				typeof created.render === "function" &&
				typeof created.handleInput === "function" &&
				typeof created.dispose === "function",
			JSON.stringify({ customCalls, hasRender: typeof created?.render }),
		);
		check("the mounted viewer shows the log", created.render(80).join("\n").includes("entry-line"), JSON.stringify(created.render(80)));
		created.handleInput("\x1b");
		const resolved = await pending;
		check(
			"Escape resolves showLiveLog and leaves no timer behind",
			resolved === undefined && notified === 0 && timeouts() === timeoutsBefore,
			JSON.stringify({ resolved, notified, before: timeoutsBefore, after: timeouts() }),
		);

		// ── 9. Non-interactive fallback ────────────────────────────────────────
		let fallbackNotices = 0;
		await liveLog.showLiveLog(
			{
				notify() {
					fallbackNotices += 1;
				},
			},
			makeTask(entryPath),
			sanitize,
		);
		check("a UI without custom() is told instead of throwing", fallbackNotices === 1, JSON.stringify({ fallbackNotices }));
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

if (IS_MAIN) {
	const results = [];
	const check = (name, ok, detail) => {
		results.push([name, ok]);
		console.log(`${ok ? "✅" : "✗"} ${name}${ok || detail === undefined ? "" : `\n     ${String(detail).slice(0, 400)}`}`);
	};
	liveLogChecks(check)
		.then(() => {
			const failed = results.filter(([, ok]) => !ok);
			console.log(`\n${failed.length === 0 ? "PASS" : "FAIL"}: ${results.length - failed.length}/${results.length} checks`);
			for (const [name] of failed) console.log(`  ✗ ${name}`);
			process.exitCode = failed.length === 0 ? 0 : 1;
		})
		.catch((error) => {
			console.error(error);
			process.exitCode = 1;
		});
}

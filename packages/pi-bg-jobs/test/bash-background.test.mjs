// bash-background behaviour tests. Run from the repository root with: npm test
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const register = (await import("../extensions/bash-background.ts")).default;
const { LOG_PREFIX, logFileName, normalizeTimeoutArg } = await import("../extensions/lib/background-args.ts");
const { BACKGROUND_JOB_ENV, STRAGGLER_GRACE_MS, SUPERVISOR_SOURCE } = await import("../extensions/lib/background-supervisor.ts");
const { capTextKeepTail } = await import("../extensions/lib/truncate.ts");

function makePi() {
	const tools = new Map();
	const handlers = {};
	const sent = [];
	const pi = {
		registerTool: (tool) => tools.set(tool.name, tool),
		on: (event, handler) => { handlers[event] = handler; },
		sendMessage: (message, options) => { sent.push({ message, options }); return {}; },
	};
	return { pi, tools, handlers, sent };
}

async function waitFor(predicate, timeoutMs = 10_000, label = "condition") {
	const deadline = Date.now() + timeoutMs;
	while (!predicate()) {
		if (Date.now() > deadline) throw new Error(`waitFor timed out after ${timeoutMs}ms: ${label}`);
		await new Promise((resolve) => setTimeout(resolve, 25));
	}
}

const cwd = mkdtempSync(join(tmpdir(), "pi-bg-test-"));
const ctx = { cwd };

// --- registers the four tools ---
{
	const { pi, tools } = makePi();
	register(pi);
	assert.deepEqual([...tools.keys()].sort(), ["background_list", "background_stop", "bash_background", "monitor"]);
	console.log("ok: registers bash_background, monitor, background_stop, background_list");
}

// --- a finished job wakes exactly once, with its exit status and log path ---
{
	const { pi, tools, handlers, sent } = makePi();
	register(pi);
	const result = await tools.get("bash_background").execute("t1", { command: "echo hello; exit 3", timeout: "30s" }, undefined, undefined, ctx);
	assert.equal(result.details.id, "bg-0", "tool returns the armed job id");
	assert.equal(typeof globalThis.__piBackgroundJobs.live, "function", "bridge global is exposed");
	assert.equal(typeof globalThis.__piBackgroundJobs.pending, "function");
	await waitFor(() => sent.length > 0, 10_000, "wake for finished job");
	const text = sent[0].message.content;
	assert.match(text, /bash_background/);
	assert.match(text, /\(bg-0\) exited with code 3\./);
	assert.match(text, /Combined output is in /);
	assert.equal(sent[0].options.deliverAs, "steer");
	assert.equal(sent[0].options.triggerTurn, true);
	await new Promise((r) => setTimeout(r, 300));
	assert.equal(sent.length, 1, "exactly one wake for one job");
	handlers.session_shutdown?.();
	console.log("ok: finished job wakes once with exit status and log path");
}

// --- watch-shaped commands are refused instead of armed ---
{
	const { pi, tools, handlers, sent } = makePi();
	register(pi);
	const result = await tools.get("bash_background").execute("t2", { command: "tail -f /dev/null", timeout: "30s" }, undefined, undefined, ctx);
	assert.match(result.content[0].text, /^Refused: .*looks like a watch/);
	assert.equal(sent.length, 0);
	handlers.session_shutdown?.();
	console.log("ok: watch-shaped command refused");
}

// --- background_stop kills a job without a wake ---
{
	const { pi, tools, handlers, sent } = makePi();
	register(pi);
	const started = await tools.get("bash_background").execute("t3", { command: "sleep 30", timeout: "60s" }, undefined, undefined, ctx);
	const id = started.details.id;
	await tools.get("background_stop").execute("t4", { id }, undefined, undefined, ctx);
	await new Promise((r) => setTimeout(r, 600));
	assert.equal(sent.length, 0, "stopped job does not wake");
	handlers.session_shutdown?.();
	console.log("ok: background_stop suppresses the wake");
}

// --- capTextKeepTail ---
{
	assert.equal(capTextKeepTail("abc", 0), "abc", "0 disables the cap");
	assert.equal(capTextKeepTail("abc", 10), "abc", "under the cap is untouched");
	const big = "x".repeat(1000) + "TAIL";
	const capped = capTextKeepTail(big, 300);
	assert.ok(Buffer.byteLength(capped, "utf8") <= 300, "result fits the cap");
	assert.ok(capped.includes("TAIL"), "tail is kept");
	assert.match(capped, /\[truncated: original 1004 bytes; full output: /);
	const multi = "é".repeat(400);
	assert.ok(Buffer.byteLength(capTextKeepTail(multi, 200), "utf8") <= 200, "multi-byte text stays within the cap");
	const utf8Dir = mkdtempSync(join(tmpdir(), "pi-bg-utf8-é中🚀-"));
	const prevTmpDir = process.env.TMPDIR;
	try {
		process.env.TMPDIR = utf8Dir;
		const fullMarkerSample = capTextKeepTail("é".repeat(300), 400);
		const markerStart = fullMarkerSample.indexOf("\n\n[truncated:");
		assert.ok(markerStart >= 0, "sample triggered truncation marker");
		const markerBytes = Buffer.byteLength(fullMarkerSample.slice(markerStart), "utf8");
		assert.ok(fullMarkerSample.includes(utf8Dir), "spill path uses TMPDIR with multi-byte characters");
		for (let cap = 1; cap <= markerBytes; cap++) {
			const cut = capTextKeepTail("é".repeat(300), cap);
			assert.ok(Buffer.byteLength(cut, "utf8") <= cap, `oversized marker stays within ${cap} UTF-8 bytes`);
			assert.ok(!cut.includes("\uFFFD"), `oversized marker has no U+FFFD at cap ${cap}`);
			assert.ok(
				Buffer.from(cut, "utf8").toString("utf8") === cut,
				`oversized marker round-trips cleanly as UTF-8 at cap ${cap}`,
			);
		}
	} finally {
		if (prevTmpDir === undefined) delete process.env.TMPDIR;
		else process.env.TMPDIR = prevTmpDir;
		rmSync(utf8Dir, { recursive: true, force: true });
	}
	console.log("ok: capTextKeepTail keeps the tail, honours the cap, spills the full text");
}

// --- normalizeTimeoutArg ---
{
	assert.deepEqual(normalizeTimeoutArg({ command: "echo hi", timeout: 1800 }), { command: "echo hi", timeout: "1800s" });
	assert.deepEqual(normalizeTimeoutArg({ command: "echo hi", timeout: 0.5 }), { command: "echo hi", timeout: "0.5s" });
	assert.deepEqual(normalizeTimeoutArg({ command: "echo hi", timeout: "90" }), { command: "echo hi", timeout: "90s" });
	assert.deepEqual(normalizeTimeoutArg({ command: "echo hi", timeout: "12.5" }), { command: "echo hi", timeout: "12.5s" });
	assert.deepEqual(normalizeTimeoutArg({ command: "echo hi", timeout: "30m" }), { command: "echo hi", timeout: "30m" });
	assert.deepEqual(normalizeTimeoutArg({ command: "echo hi", timeout: "500ms" }), { command: "echo hi", timeout: "500ms" });
	for (const bad of [0, -5, Number.NaN, Number.POSITIVE_INFINITY, "0", "-3", "abc", ""]) {
		const input = { command: "echo hi", timeout: bad };
		assert.equal(normalizeTimeoutArg(input), input, `invalid timeout ${String(bad)} passes through`);
	}
	assert.equal(normalizeTimeoutArg(null), null);
	assert.equal(normalizeTimeoutArg(undefined), undefined);
	assert.equal(normalizeTimeoutArg("1800"), "1800");
	const { pi, tools } = makePi();
	register(pi);
	assert.deepEqual(
		tools.get("bash_background").prepareArguments({ command: "echo hi", timeout: 45 }),
		{ command: "echo hi", timeout: "45s" },
	);
	console.log("ok: normalizeTimeoutArg converts bare positive numbers to seconds and passes everything else through");
}

// --- logFileName ---
{
	const names = new Set();
	const pattern = new RegExp(`^${LOG_PREFIX}bg-7-[0-9a-f]{6}\\.log$`);
	for (let i = 0; i < 20; i++) {
		const name = logFileName("bg-7");
		assert.match(name, pattern);
		names.add(name);
	}
	assert.ok(names.size > 1, "logFileName produces distinct random suffixes");
	console.log("ok: logFileName uses prefix, 6 hex chars, .log suffix, and randomises");
}

// --- BACKGROUND_JOB_ENV & SUPERVISOR_SOURCE ---
{
	assert.equal(BACKGROUND_JOB_ENV.MSBUILDDISABLENODEREUSE, "1");
	assert.match(SUPERVISOR_SOURCE, /PI_BG_STRAGGLER_GRACE_MS/);
	assert.ok(STRAGGLER_GRACE_MS > 0);

	const { pi, tools, handlers, sent } = makePi();
	register(pi);
	const envCheck = await tools.get("bash_background").execute(
		"t5",
		{ command: 'printf \'%s\' "$MSBUILDDISABLENODEREUSE"', timeout: "10s" },
		undefined,
		undefined,
		ctx,
	);
	await waitFor(() => sent.length > 0, 10_000, "env check job wake");
	assert.equal(readFileSync(envCheck.details.logpath, "utf8"), "1", "MSBUILDDISABLENODEREUSE is passed to background job");
	handlers.session_shutdown?.();

	const start = Date.now();
	const supervisor = spawn(
		process.execPath,
		["-e", SUPERVISOR_SOURCE, process.env.SHELL || "/bin/sh", "sleep 10 & exit 7"],
		{
			detached: true,
			stdio: "ignore",
			env: { ...process.env, PI_BG_STRAGGLER_GRACE_MS: "200" },
		},
	);
	const exitCode = await new Promise((resolve, reject) => {
		supervisor.on("error", reject);
		supervisor.on("exit", (code) => resolve(code));
	});
	const elapsed = Date.now() - start;
	try {
		process.kill(-supervisor.pid, "SIGKILL");
	} catch {
		/* already gone */
	}
	assert.equal(exitCode, 7, "supervisor preserves child exit code");
	assert.ok(elapsed >= 150 && elapsed < 3000, `supervisor exited after grace window (got ${elapsed}ms)`);
	console.log("ok: BACKGROUND_JOB_ENV sets MSBUILDDISABLENODEREUSE and SUPERVISOR_SOURCE honours PI_BG_STRAGGLER_GRACE_MS");

	// Missing ps exits immediately instead of hanging up to the grace deadline.
	const emptyBinDir = mkdtempSync(join(tmpdir(), "pi-bg-nops-"));
	const missingStart = Date.now();
	const missingPs = spawn(
		process.execPath,
		["-e", SUPERVISOR_SOURCE, process.env.SHELL || "/bin/sh", "exit 5"],
		{
			detached: true,
			stdio: "ignore",
			env: { ...process.env, PATH: emptyBinDir, PI_BG_STRAGGLER_GRACE_MS: "60000" },
		},
	);
	const missingCode = await new Promise((resolve, reject) => {
		missingPs.on("error", reject);
		missingPs.on("exit", (code) => resolve(code));
	});
	const missingElapsed = Date.now() - missingStart;
	assert.equal(missingCode, 5, "supervisor preserves child exit code when ps is missing");
	assert.ok(missingElapsed < 1500, `supervisor exited promptly when ps is missing (got ${missingElapsed}ms)`);

	// Failing ps (non-zero status) exits after PI_BG_STRAGGLER_GRACE_MS instead of looping forever.
	const failBinDir = mkdtempSync(join(tmpdir(), "pi-bg-failps-"));
	const failPsPath = join(failBinDir, "ps");
	writeFileSync(failPsPath, "#!/bin/sh\nexit 1\n");
	chmodSync(failPsPath, 0o755);
	const failStart = Date.now();
	const failPs = spawn(
		process.execPath,
		["-e", SUPERVISOR_SOURCE, process.env.SHELL || "/bin/sh", "exit 6"],
		{
			detached: true,
			stdio: "ignore",
			env: { ...process.env, PATH: `${failBinDir}:${process.env.PATH ?? ""}`, PI_BG_STRAGGLER_GRACE_MS: "200" },
		},
	);
	const failCode = await new Promise((resolve, reject) => {
		failPs.on("error", reject);
		failPs.on("exit", (code) => resolve(code));
	});
	const failElapsed = Date.now() - failStart;
	assert.equal(failCode, 6, "supervisor preserves child exit code when ps fails");
	assert.ok(failElapsed >= 150 && failElapsed < 3000, `supervisor exited after grace window when ps fails (got ${failElapsed}ms)`);

	// Empty, whitespace, negative, and non-finite PI_BG_STRAGGLER_GRACE_MS fall back to STRAGGLER_GRACE_MS (not 0 or NaN).
	const runWithGrace = async (value) => {
		const t0 = Date.now();
		const child = spawn(
			process.execPath,
			["-e", SUPERVISOR_SOURCE, process.env.SHELL || "/bin/sh", `"${process.execPath}" -e "setTimeout(() => {}, 300)" & exit 9`],
			{
				detached: true,
				stdio: "ignore",
				env: { ...process.env, PI_BG_STRAGGLER_GRACE_MS: value },
			},
		);
		const code = await new Promise((resolve, reject) => {
			child.on("error", reject);
			child.on("exit", (c) => resolve(c));
		});
		try {
			process.kill(-child.pid, "SIGKILL");
		} catch {
			/* already gone */
		}
		return { code, elapsed: Date.now() - t0 };
	};
	for (const badGrace of ["", "   ", "abc", "-100", "Infinity"]) {
		const res = await runWithGrace(badGrace);
		assert.equal(res.code, 9, `bad grace ${JSON.stringify(badGrace)} preserves exit code`);
		assert.ok(res.elapsed >= 250 && res.elapsed < 3000, `bad grace ${JSON.stringify(badGrace)} fell back instead of exiting at 0ms (got ${res.elapsed}ms)`);
	}

	// Normal exit with no stragglers exits promptly (does not wait the full 5s grace because of ps's own PID).
	const cleanStart = Date.now();
	const cleanProc = spawn(
		process.execPath,
		["-e", SUPERVISOR_SOURCE, process.env.SHELL || "/bin/sh", "exit 4"],
		{ detached: true, stdio: "ignore", env: { ...process.env } },
	);
	const cleanCode = await new Promise((resolve, reject) => {
		cleanProc.on("error", reject);
		cleanProc.on("exit", (c) => resolve(c));
	});
	const cleanElapsed = Date.now() - cleanStart;
	assert.equal(cleanCode, 4, "supervisor preserves exit code on clean exit");
	assert.ok(cleanElapsed < 1500, `supervisor exited promptly with no stragglers (got ${cleanElapsed}ms)`);
	console.log("ok: SUPERVISOR_SOURCE handles missing/failing ps, invalid/empty PI_BG_STRAGGLER_GRACE_MS, and clean exit");
}

console.log("bash-background: all tests passed");
setTimeout(() => process.exit(0), 50);

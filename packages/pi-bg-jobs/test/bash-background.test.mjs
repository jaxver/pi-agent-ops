// bash-background behaviour tests. Run from the repository root with: npm test
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const register = (await import("../extensions/bash-background.ts")).default;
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
	console.log("ok: capTextKeepTail keeps the tail, honours the cap, spills the full text");
}

console.log("bash-background: all tests passed");
setTimeout(() => process.exit(0), 50);

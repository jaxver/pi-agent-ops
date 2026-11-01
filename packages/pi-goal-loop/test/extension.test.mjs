import assert from "node:assert/strict";
import test from "node:test";
import piGoal from "../extensions/pi-goal/index.ts";

function setup() {
	const handlers = {};
	const tools = {};
	const commands = {};
	const sent = [];
	const entries = [];
	let activeTools = ["read", "bash"];
	const pi = {
		on: (name, h) => (handlers[name] = h),
		registerTool: (t) => (tools[t.name] = t),
		registerCommand: (name, c) => (commands[name] = c),
		registerMessageRenderer() {},
		sendMessage: (m, o) => sent.push({ m, o }),
		appendEntry: (type, data) => entries.push({ type, data }),
		getActiveTools: () => activeTools,
		setActiveTools: (t) => (activeTools = t),
	};
	const ui = { setStatus() {}, notify: (...a) => ui.notes.push(a), confirm: async () => true, notes: [] };
	const ctx = { ui, isIdle: () => true, hasPendingMessages: () => false, sessionManager: { getBranch: () => [], getEntries: () => [] } };
	piGoal(pi);
	const emit = (name, event = {}) => handlers[name]?.(event, ctx);
	const goal = () => entries.at(-1)?.data?.goal;
	const continuations = () => sent.filter((s) => s.m.details?.kind === "continuation");
	// One goal run: optional tool calls then settle.
	async function run({ tools: n = 0, failed = false, usage, stopReason = "stop", aborted = false } = {}) {
		emit("agent_start");
		emit("turn_start");
		for (let i = 0; i < n; i++) emit("tool_execution_end", { toolName: failed ? "bash" : "read", isError: failed });
		emit("turn_end", { message: { role: "assistant", stopReason, usage } });
		emit("agent_settled", { aborted });
		await Promise.resolve();
	}
	return { tools, commands, ctx, sent, emit, goal, continuations, run, ui, getActive: () => activeTools };
}

test.afterEach(() => {
	delete globalThis.__piBackgroundJobs;
	delete globalThis[Symbol.for("pi-subagents:manager")];
});

test("5 empty goal runs auto-block and stop continuing", async () => {
	const t = setup();
	await t.commands.goal.handler("ship it", t.ctx);
	assert.equal(t.goal().status, "active");
	for (let i = 0; i < 4; i++) await t.run();
	assert.equal(t.goal().status, "active");
	assert.equal(t.continuations().length, 4);
	await t.run();
	assert.equal(t.goal().status, "blocked");
	assert.equal(t.continuations().length, 4);
	assert.match(t.ui.notes.at(-1)[0], /Goal blocked/);
	assert.ok(!t.getActive().includes("update_goal"), "update_goal hidden once blocked");
});

test("live background job or pending wake waits instead of continuing", async () => {
	const t = setup();
	await t.commands.goal.handler("wait for ci", t.ctx);
	globalThis.__piBackgroundJobs = { live: () => 1, pending: () => 0 };
	for (let i = 0; i < 20; i++) await t.run();
	assert.equal(t.goal().status, "active");
	assert.equal(t.continuations().length, 0);
	globalThis.__piBackgroundJobs = { live: () => 0, pending: () => 1 };
	await t.run();
	assert.equal(t.continuations().length, 0, "undelivered wake still counts as waiting");
	globalThis.__piBackgroundJobs = { live: () => 0, pending: () => 0 };
	await t.run({ tools: 1 });
	assert.equal(t.continuations().length, 1, "continues once the wait is over");
});

test("running background sub-agent waits", async () => {
	const t = setup();
	await t.commands.goal.handler("delegate", t.ctx);
	globalThis[Symbol.for("pi-subagents:manager")] = { hasRunning: () => true };
	await t.run();
	assert.equal(t.continuations().length, 0);
});

test("Esc abort skips one continuation and keeps the goal active", async () => {
	const t = setup();
	await t.commands.goal.handler("x", t.ctx);
	await t.run({ tools: 1, aborted: true });
	assert.equal(t.goal().status, "active");
	assert.equal(t.continuations().length, 0);
	await t.run({ tools: 1 });
	assert.equal(t.continuations().length, 1);
});

test("turn error blocks the goal", async () => {
	const t = setup();
	await t.commands.goal.handler("x", t.ctx);
	await t.run({ tools: 2, stopReason: "error" });
	assert.equal(t.goal().status, "blocked");
	assert.equal(t.continuations().length, 0);
});

test("update_goal accepts blocked, paused, complete and enforces state", async () => {
	const t = setup();
	const update = (status) => t.tools.update_goal.execute("id", { status }, undefined, undefined, t.ctx);
	assert.equal((await update("complete")).isError, true, "no goal yet");
	await t.commands.goal.handler("x", t.ctx);
	assert.equal((await update("done")).isError, true);
	const blocked = await update("blocked");
	assert.equal(blocked.isError, undefined);
	assert.equal(t.goal().status, "blocked");
	assert.equal((await update("complete")).isError, true, "tool only applies to an active goal");
	await t.commands.goal.handler("resume", t.ctx);
	assert.equal(t.goal().status, "active");
	await update("paused");
	assert.equal(t.goal().status, "paused");
	await t.commands.goal.handler("resume", t.ctx);
	const done = await update("complete");
	assert.equal(t.goal().status, "complete");
	assert.equal(JSON.parse(done.content[0].text).completionBudgetReport === null, true, "no budget or time yet");
});

test("create_goal fails while an unfinished goal exists", async () => {
	const t = setup();
	const create = (objective) => t.tools.create_goal.execute("id", { objective }, undefined, undefined, t.ctx);
	assert.equal((await create("first")).isError, undefined);
	const second = await create("second");
	assert.equal(second.isError, true);
	assert.match(second.content[0].text, /unfinished goal exists/);
	await t.tools.update_goal.execute("id", { status: "complete" }, undefined, undefined, t.ctx);
	assert.equal((await create("third")).isError, undefined);
});

test("budget limit steers the running turn once and counts only new tokens", async () => {
	const t = setup();
	await t.commands.goal.handler("--tokens 1k x", t.ctx);
	await t.run({ tools: 1, usage: { input: 100, output: 50, cacheRead: 5_000_000, totalTokens: 5_000_150 } });
	assert.equal(t.goal().tokensUsed, 150);
	assert.equal(t.goal().status, "active");
	await t.run({ tools: 1, usage: { input: 900, output: 100 } });
	assert.equal(t.goal().status, "budget_limited");
	const limited = t.sent.filter((s) => s.m.details?.kind === "budget_limited");
	assert.equal(limited.length, 1);
	assert.equal(limited[0].o.deliverAs, "steer");
	// Keeps accruing, does not re-announce, and never continues.
	await t.run({ tools: 1, usage: { input: 50, output: 50 } });
	assert.equal(t.sent.filter((s) => s.m.details?.kind === "budget_limited").length, 1);
	assert.equal(t.goal().tokensUsed, 1250);
	assert.ok(t.getActive().includes("update_goal"), "budget-limited goal can still be completed");
});

test("replacing an active goal mid-run steers with the objective_updated prompt", async () => {
	const t = setup();
	await t.commands.goal.handler("old", t.ctx);
	t.ctx.isIdle = () => false;
	await t.commands.goal.handler("new <b>", t.ctx);
	const last = t.sent.at(-1);
	assert.equal(last.m.details.kind, "objective_updated");
	assert.deepEqual(last.o, { deliverAs: "steer" });
	assert.match(last.m.content, /<untrusted_objective>\nnew &lt;b&gt;/);
});

test("continuation prompt carries codex blocked audit and wait rules", async () => {
	const t = setup();
	await t.commands.goal.handler("x", t.ctx);
	const text = t.sent[0].m.content;
	for (const needle of ["Blocked audit:", "No-progress check:", "verified wait", "at least three consecutive goal turns", "<objective>"])
		assert.ok(text.includes(needle), needle);
});

test("user prompt restarts the blocked audit; goal tools are not progress", async () => {
	const t = setup();
	await t.commands.goal.handler("x", t.ctx);
	for (let i = 0; i < 4; i++) await t.run();
	t.emit("before_agent_start", { messageType: "user" });
	for (let i = 0; i < 4; i++) await t.run();
	assert.equal(t.goal().status, "active");
	// get_goal polling alone is still an empty run.
	t.emit("agent_start");
	t.emit("tool_execution_end", { toolName: "get_goal", isError: false });
	t.emit("agent_settled", { aborted: false });
	assert.equal(t.goal().status, "blocked");
});

// TTSR behaviour tests. Run from the repository root with: npm test
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// The module reads its settings and rules at import time, so build the agent dir first.
const agentDir = mkdtempSync(join(tmpdir(), "pi-ttsr-test-"));
mkdirSync(join(agentDir, "ttsr-rules"));
writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ ttsr: { toolResultMaxBytes: 200 } }));
const rule = (file, front, body) =>
	writeFileSync(join(agentDir, "ttsr-rules", file), `---\n${front}\n---\n${body}\n`);
rule("no-forbidden.md", "name: no-forbidden\ncondition: FORBIDDEN_WORD\nscope: text", "Do not use FORBIDDEN_WORD.");
rule("no-rm.md", 'name: no-rm\ncondition: "^rm -rf"\nscope: tool:bash', "Never run rm -rf.");
rule("soft.md", "name: soft\ncondition: SOFT_WORD\nscope: text\ninterruptMode: never", "Prefer another word.");
rule("broken.md", 'name: broken\ncondition: "("\nscope: text', "bad regex, must be skipped");
rule("no-condition.md", "name: nocond\nscope: text", "no condition, must be skipped");
process.env.PI_CODING_AGENT_DIR = agentDir;

const register = (await import("../extensions/ttsr.ts")).default;
const { truncateToolResult } = await import("../extensions/ttsr.ts");

function makePi() {
	const handlers = {};
	const sent = [];
	const commands = {};
	const pi = {
		on: (event, handler) => { handlers[event] = handler; },
		sendMessage: (message, options) => { sent.push({ message, options }); },
		registerCommand: (name, def) => { commands[name] = def; },
	};
	const notes = [];
	let aborts = 0;
	const ctx = { cwd: agentDir, ui: { notify: (text) => notes.push(text) }, abort: () => { aborts++; } };
	return { pi, handlers, sent, commands, ctx, notes, aborts: () => aborts };
}
const delta = (text) => ({ assistantMessageEvent: { type: "text_delta", delta: text } });

// --- rules load; broken and condition-less rules are skipped ---
{
	const t = makePi();
	register(t.pi);
	await t.handlers.session_start({}, t.ctx);
	assert.deepEqual(t.notes, ["TTSR: 3 rule(s) loaded"]);
	console.log("ok: 3 valid rules loaded, 2 invalid skipped");
}

// --- a text match interrupts once, injects the rule body, and does not repeat (repeatMode once) ---
{
	const t = makePi();
	register(t.pi);
	await t.handlers.session_start({}, t.ctx);
	await t.handlers.turn_start();
	await t.handlers.message_update(delta("safe text "), t.ctx);
	assert.equal(t.aborts(), 0);
	await t.handlers.message_update(delta("now FORBIDDEN_WORD appears"), t.ctx);
	assert.equal(t.aborts(), 1, "stream aborted");
	assert.equal(t.sent.length, 1);
	assert.equal(t.sent[0].message.customType, "ttsr-violation");
	assert.match(t.sent[0].message.content, /^\[TTSR:no-forbidden\] matched in text output/);
	assert.match(t.sent[0].message.content, /Do not use FORBIDDEN_WORD\./);
	assert.equal(t.sent[0].options.deliverAs, "steer");
	await t.handlers.message_update(delta(" FORBIDDEN_WORD again"), t.ctx);
	assert.equal(t.aborts(), 1, "the same rule does not fire twice in one session");
	console.log("ok: text rule interrupts once and injects the rule body");
}

// --- interruptMode never: warn without aborting ---
{
	const t = makePi();
	register(t.pi);
	await t.handlers.session_start({}, t.ctx);
	await t.handlers.turn_start();
	await t.handlers.message_update(delta("a SOFT_WORD here"), t.ctx);
	assert.equal(t.aborts(), 0, "never-mode does not abort");
	assert.equal(t.sent.length, 1);
	assert.match(t.sent[0].message.content, /rule applies \(post-hoc\):\nPrefer another word\./);
	assert.equal(t.sent[0].options.triggerTurn, false);
	console.log("ok: interruptMode never warns post-hoc without aborting");
}

// --- tool-scope rules block matching calls only ---
{
	const t = makePi();
	register(t.pi);
	await t.handlers.session_start({}, t.ctx);
	assert.equal(await t.handlers.tool_call({ toolName: "bash", input: { command: "ls -la" } }, t.ctx), undefined);
	const blocked = await t.handlers.tool_call({ toolName: "bash", input: { command: "rm -rf /tmp/x" } }, t.ctx);
	assert.deepEqual(blocked, { block: true, reason: "[TTSR:no-rm]\nNever run rm -rf." });
	assert.equal(await t.handlers.tool_call({ toolName: "read", input: { path: "rm -rf" } }, t.ctx), undefined, "tool:bash scope ignores other tools");
	console.log("ok: tool:bash rule blocks only matching bash calls");
}

// --- tool-result cap: tail kept for bash, default tool list excludes unknown tools, spill file written ---
{
	const t = makePi();
	register(t.pi);
	const big = "a".repeat(500) + "END";
	const out = await t.handlers.tool_result({ toolName: "bash", content: [{ type: "text", text: big }], details: undefined });
	assert.ok(Buffer.byteLength(out.content[0].text, "utf8") <= 200, "result fits the cap");
	assert.ok(out.content[0].text.includes("END"), "bash keeps the tail");
	assert.match(out.content[0].text, /\[TTSR truncated: original 503 bytes; full output: /);
	assert.ok(out.details.ttsr.fullOutputPath);
	assert.equal(await t.handlers.tool_result({ toolName: "custom_tool", content: [{ type: "text", text: big }], details: undefined }), undefined);
	assert.equal(truncateToolResult("bash", [{ type: "text", text: "short" }], undefined, 200), undefined, "under the cap is untouched");
	console.log("ok: tool_result cap keeps the tail and spills the full output");
}

// --- diagnostics command lists rules ---
{
	const t = makePi();
	register(t.pi);
	await t.handlers.session_start({}, t.ctx);
	await t.commands["ttsr-status"].handler("", t.ctx);
	assert.match(t.notes.at(-1), /\[live \] no-forbidden — scope=text/);
	console.log("ok: /ttsr-status lists loaded rules");
}

// --- a project marker enables a rule in that directory and its descendants only ---
{
	const project = join(agentDir, "project");
	const nested = join(project, "src");
	mkdirSync(nested, { recursive: true });
	writeFileSync(join(project, "pyproject.toml"), "");
	rule("project-only.md", "condition: PROJECT_WORD\nscope: text,tool:bash\nrequiresPath: Cargo.toml, pyproject.toml", "Project-only rule.");
	const t = makePi();
	register(t.pi);
	const call = { toolName: "bash", input: { command: "echo PROJECT_WORD" } };
	await t.handlers.session_start({}, t.ctx);
	assert.equal(await t.handlers.tool_call(call, t.ctx), undefined);
	await t.handlers.turn_start();
	await t.handlers.message_update(delta("PROJECT_WORD"), t.ctx);
	assert.equal(t.aborts(), 0);
	await t.handlers.session_start({}, { ...t.ctx, cwd: nested });
	assert.equal((await t.handlers.tool_call(call, t.ctx))?.block, true);
	await t.handlers.session_start({}, { ...t.ctx, cwd: nested });
	await t.handlers.turn_start();
	await t.handlers.message_update(delta("PROJECT_WORD"), t.ctx);
	assert.equal(t.aborts(), 1);
}

console.log("ttsr: all tests passed");

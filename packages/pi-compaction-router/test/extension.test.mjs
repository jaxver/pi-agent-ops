// Extension-level tests: index.ts wired to a fake pi, with the Bun sidecar call injected.
// Run from the repository root with: npm test
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const agentDir = mkdtempSync(join(tmpdir(), "pi-cr-agent-"));
process.env.PI_CODING_AGENT_DIR = agentDir;
const settings = (value) => writeFileSync(join(agentDir, "settings.json"), JSON.stringify(value));
const status = () => JSON.parse(readFileSync(join(agentDir, "compaction-status.json"), "utf8"));

const register = (await import("../extensions/index.ts")).default;
const { REGISTRY_KEY } = await import("../extensions/router.mjs");
const { SNAP_ARCHIVE_TYPE } = await import("../extensions/pure.mjs");
const { sidecarPath } = await import("../extensions/storage.mjs");

const sessionDir = mkdtempSync(join(tmpdir(), "pi-cr-session-"));
const sessionFile = join(sessionDir, "session.jsonl");
const visionModel = { provider: "local", id: "vision-1", input: ["text", "image"] };
const textModel = { provider: "local", id: "text-1", input: ["text"] };

function setup({ run, model = visionModel, branch = [] } = {}) {
	const handlers = {};
	const commands = {};
	const appended = [];
	const pi = {
		on: (event, handler) => { handlers[event] = handler; },
		registerCommand: (name, def) => { commands[name] = def; },
		appendEntry: (type, data) => appended.push({ type, data }),
		sendUserMessage: () => {},
	};
	const notes = [];
	const compactCalls = [];
	const ctx = {
		model,
		ui: { notify: (text, level) => notes.push({ text, level }) },
		sessionManager: { getSessionFile: () => sessionFile, getBranch: () => branch },
		getContextUsage: () => ({ tokens: 10, contextWindow: 100 }),
		compact: (options) => compactCalls.push(options),
		signal: undefined,
	};
	register(pi, { snapcompact: { run } });
	const compact = (extra = {}) => handlers.session_before_compact({
		reason: "manual",
		customInstructions: undefined,
		branchEntries: [],
		preparation: { firstKeptEntryId: "e1", messagesToSummarize: [], turnPrefixMessages: [], tokensBefore: 1234 },
		signal: undefined,
		...extra,
	}, ctx);
	return { handlers, commands, appended, notes, compactCalls, ctx, compact };
}

const fakeRun = () => {
	const calls = [];
	const run = async (payload) => {
		calls.push(payload);
		if (payload.mode === "history") return { blocks: [{ type: "text", text: "archived text" }, { type: "image", data: "frame", mimeType: "image/png" }] };
		return { preserveData: { snapcompact: { frames: [{ data: "f1" }, { data: "f2" }], totalChars: 99 } } };
	};
	return { run, calls };
};

// --- a defer rule keeps compaction with its owner; nothing is built ---
{
	settings({ compactionRouter: { defer: [{ provider: "anthropic", owner: "native compaction" }] } });
	const { run, calls } = fakeRun();
	const t = setup({ run, model: { provider: "anthropic", id: "claude-x", input: ["text", "image"] } });
	assert.equal(await t.compact(), undefined);
	assert.equal(status().route, "defer:native compaction");
	assert.deepEqual(status().skips, [{ route: "vcc", why: "no explicit pi-vcc request" }]);
	assert.equal(calls.length, 0, "sidecar is not invoked for a deferred model");
	console.log("ok: defer rule leaves compaction to its owner and builds nothing");
}

// --- snapcompact builds an archive but never claims the entry; the marker follows a pi-vcc compaction ---
{
	settings({});
	const { run, calls } = fakeRun();
	const t = setup({ run });
	assert.equal(await t.compact(), undefined, "route never claims the compaction entry");
	assert.equal(status().route, "snapcompact+vcc");
	assert.equal(status().stats.frames, 2);
	assert.equal(status().stats.totalChars, 99);
	assert.equal(calls.length, 1);
	assert.equal(calls[0].tokensBefore, 1234, "payload carries the compaction preparation");
	const archiveId = status().archiveId;
	assert.ok(existsSync(sidecarPath(sessionFile, archiveId)), "archive written beside the session");
	t.handlers.session_compact({ compactionEntry: { details: { compactor: "pi-vcc" } } });
	assert.deepEqual(t.appended, [{ type: SNAP_ARCHIVE_TYPE, data: { archiveId, sessionFile } }], "marker appended after pi-vcc's compaction");
	assert.ok(existsSync(sidecarPath(sessionFile, archiveId)), "archive kept");
	console.log("ok: snapcompact archives beside pi-vcc and never claims the entry");
}

// --- if another compactor wins, the archive is removed ---
{
	settings({});
	const { run } = fakeRun();
	const t = setup({ run });
	await t.compact();
	const archiveId = status().archiveId;
	t.handlers.session_compact({ compactionEntry: { details: { compactor: "native" } } });
	assert.equal(t.appended.length, 0);
	assert.equal(existsSync(sidecarPath(sessionFile, archiveId)), false, "unclaimed archive removed");
	console.log("ok: archive removed when another compactor lands");
}

// --- a failed compaction cleans up the pending archive ---
{
	settings({});
	const { run } = fakeRun();
	const t = setup({ run });
	await t.compact();
	const archiveId = status().archiveId;
	t.handlers.session_compact_failed({}, t.ctx);
	assert.equal(existsSync(sidecarPath(sessionFile, archiveId)), false);
	console.log("ok: failed compaction removes the pending archive");
}

// --- models without vision get no route and a clear reason ---
{
	settings({});
	const { run, calls } = fakeRun();
	const t = setup({ run, model: textModel });
	assert.equal(await t.compact(), undefined);
	assert.equal(status().route, "none");
	assert.deepEqual(status().skips.map((s) => `${s.route}: ${s.why}`), [
		"vcc: no explicit pi-vcc request",
		"defer: no defer rule matches this model",
		"snapcompact: active model is not vision-capable",
	]);
	assert.equal(calls.length, 0);
	console.log("ok: text-only model gets no route, with a reason per skipped route");
}

// --- an explicit pi-vcc request bypasses snapcompact ---
{
	settings({});
	const { run, calls } = fakeRun();
	const t = setup({ run });
	assert.equal(await t.compact({ customInstructions: "__pi_vcc__ keep:2" }), undefined);
	assert.equal(status().route, "vcc-preserved");
	assert.equal(calls.length, 0, "snapcompact does not run for an explicit pi-vcc request");
	console.log("ok: explicit pi-vcc request bypasses snapcompact");
}

// --- sidecar failure is non-fatal: warns, records the failure, builds no archive ---
{
	settings({});
	const t = setup({ run: async () => { throw new Error("sidecar exploded"); } });
	assert.equal(await t.compact(), undefined);
	assert.equal(status().route, "none");
	assert.equal(status().failure, "sidecar exploded");
	assert.match(t.notes.at(-1).text, /compaction-router: snapcompact failed; leaving compaction to the other compactor: sidecar exploded/);
	assert.equal(t.notes.at(-1).level, "warning");
	console.log("ok: sidecar failure warns and leaves compaction to the other compactor");
}

// --- configured order is honoured ---
{
	settings({ compactionRouter: { order: ["snapcompact"], defer: [{ provider: "local", owner: "never reached" }] } });
	const { run } = fakeRun();
	const t = setup({ run });
	await t.compact();
	assert.equal(status().route, "snapcompact+vcc", "defer is not in the order, so its rule is never consulted");
	assert.deepEqual(status().order, ["snapcompact"]);
	console.log("ok: settings.json order is honoured");
}

// --- /compact-with: usage, vcc marker, and a forced route for exactly one compaction ---
{
	settings({});
	const { run, calls } = fakeRun();
	const t = setup({ run });
	await t.commands["compact-with"].handler("nonsense", t.ctx);
	assert.match(t.notes.at(-1).text, /usage: \/compact-with <route>.*routes: vcc, defer, snapcompact/);
	assert.equal(t.compactCalls.length, 0);

	await t.commands["compact-with"].handler("vcc keep:3 continue", t.ctx);
	assert.equal(t.compactCalls.at(-1).customInstructions, "__pi_vcc__ keep:3");
	await t.compact({ customInstructions: "__pi_vcc__ keep:3" });
	assert.equal(status().route, "vcc-forced");
	assert.equal(calls.length, 0);

	await t.compact();
	assert.equal(status().route, "snapcompact+vcc", "the forced route applies to one compaction only");

	await t.commands["compact-vcc"].handler("", t.ctx);
	assert.equal(t.compactCalls.at(-1).customInstructions, "__pi_vcc__", "/compact-vcc is an alias");
	console.log("ok: /compact-with forces one route; /compact-vcc is an alias");
}

// --- other extensions can add a route through the global registry, and it can claim the entry ---
{
	settings({ compactionRouter: { order: ["custom", "snapcompact"] } });
	const { run } = fakeRun();
	const t = setup({ run });
	const claim = { compaction: { summary: "custom summary", firstKeptEntryId: "e1", tokensBefore: 1 } };
	let hooked = 0;
	globalThis[REGISTRY_KEY].register({
		name: "custom",
		match: () => true,
		run: () => ({ claim, label: "custom" }),
		register: () => { hooked++; },
	});
	assert.deepEqual(globalThis[REGISTRY_KEY].list(), ["vcc", "defer", "snapcompact", "custom"]);
	assert.equal(hooked, 1, "a registered route's register(pi) hook is called");
	assert.equal(await t.compact(), claim, "a route may claim the compaction");
	assert.equal(status().route, "custom");
	console.log("ok: plugin routes register via the global registry and can claim the entry");
}

// --- the context hook re-attaches the active archive for vision models only ---
{
	settings({});
	const { run, calls } = fakeRun();
	const t0 = setup({ run });
	await t0.compact();
	const archiveId = status().archiveId;
	const branch = [{ type: "compaction", details: { compactor: "pi-vcc" } }, { type: "custom", customType: SNAP_ARCHIVE_TYPE, data: { archiveId, sessionFile } }];
	const t = setup({ run, branch });
	const summary = { role: "compactionSummary", summary: "<summary>old</summary>", timestamp: 1 };
	const messages = [summary, { role: "user", content: [{ type: "text", text: "next" }] }];
	const injected = await t.handlers.context({ messages }, t.ctx);
	assert.equal(injected.messages[0].customType, "snapcompact-history");
	assert.equal(injected.messages[0].content.at(-1).data, "frame");
	assert.equal(calls.at(-1).mode, "history");
	const textOnly = setup({ run, branch, model: textModel });
	assert.equal(await textOnly.handlers.context({ messages }, textOnly.ctx), undefined, "no injection for non-vision models");
	const superseded = setup({ run, branch: [...branch, { type: "compaction", details: { compactor: "pi-vcc" } }] });
	assert.equal(await superseded.handlers.context({ messages }, superseded.ctx), undefined, "a later compaction supersedes the archive");
	console.log("ok: context hook injects the active archive for vision models only");
}

console.log("compaction-router extension: all tests passed");
setTimeout(() => process.exit(0), 50);

// Routing core tests. Run from the repository root with: npm test
import assert from "node:assert/strict";
import { DEFAULT_ORDER, createDeferRoute, createRegistry, createVccRoute, parseConfig, selectRoute } from "../extensions/router.mjs";

const route = (name, verdict) => ({ name, match: () => verdict });

// --- registry validates routes ---
{
	const registry = createRegistry();
	assert.throws(() => registry.register({}), /needs a name/);
	assert.throws(() => registry.register({ name: "x" }), /needs a match/);
	registry.register(route("a", true));
	assert.deepEqual(registry.list(), ["a"]);
	assert.equal(registry.unregister("a"), true);
	assert.deepEqual(registry.list(), []);
	console.log("ok: registry validates and removes routes");
}

// --- the first matching route in `order` wins; every earlier skip is reported with its reason ---
{
	const registry = createRegistry();
	registry.register(route("first", { skip: "no reason to run" }));
	registry.register(route("second", true));
	registry.register(route("third", true));
	const picked = selectRoute({ order: ["first", "second", "third"], registry, ctx: {} });
	assert.equal(picked.route.name, "second");
	assert.deepEqual(picked.skips, [{ route: "first", why: "no reason to run" }]);
	const reordered = selectRoute({ order: ["third", "second"], registry, ctx: {} });
	assert.equal(reordered.route.name, "third", "order decides, not registration order");
	console.log("ok: first matching route wins and skips carry reasons");
}

// --- unknown names, throwing matchers and bare-false matchers are skips, not errors ---
{
	const registry = createRegistry();
	registry.register({ name: "boom", match: () => { throw new Error("kaput"); } });
	registry.register(route("bare", false));
	const picked = selectRoute({ order: ["missing", "boom", "bare"], registry, ctx: {} });
	assert.equal(picked.route, undefined);
	assert.deepEqual(picked.skips, [
		{ route: "missing", why: "route not registered" },
		{ route: "boom", why: "match threw: kaput" },
		{ route: "bare", why: "did not match" },
	]);
	console.log("ok: unknown, throwing and non-matching routes become skips");
}

// --- config: defaults, invalid values ignored ---
{
	assert.deepEqual(parseConfig(undefined), { order: DEFAULT_ORDER, defer: [] });
	assert.deepEqual(parseConfig({}), { order: DEFAULT_ORDER, defer: [] });
	assert.deepEqual(parseConfig({ compactionRouter: { order: [] } }).order, DEFAULT_ORDER, "empty order falls back");
	assert.deepEqual(parseConfig({ compactionRouter: { order: ["x", 3] } }).order, DEFAULT_ORDER, "non-string order falls back");
	assert.deepEqual(parseConfig({ compactionRouter: { order: ["defer", "vcc"] } }).order, ["defer", "vcc"]);
	const cfg = parseConfig({ compactionRouter: { defer: [
		{ provider: "anthropic", owner: "native" },
		{ model: "gpt-*", owner: "other" },
		{ owner: "no selector" },
		{ provider: "x" },
		"junk",
	] } });
	assert.deepEqual(cfg.defer.map((r) => r.owner), ["native", "other"], "rules need an owner and a provider or model");
	console.log("ok: config falls back to defaults and drops invalid defer rules");
}

// --- defer route: provider and model globs, owner reported ---
{
	const rules = [{ provider: "anthropic", owner: "native compaction" }, { provider: "local-*", model: "glm-?", owner: "prefix cache" }];
	const defer = createDeferRoute(() => rules);
	assert.equal(defer.match({ model: { provider: "anthropic", id: "any" } }), true);
	assert.equal(defer.run({ model: { provider: "anthropic", id: "any" } }).label, "defer:native compaction");
	assert.equal(defer.match({ model: { provider: "local-gpu", id: "glm-5" } }), true, "provider and model globs both apply");
	assert.equal(defer.run({ model: { provider: "local-gpu", id: "glm-5" } }).details.deferredTo, "prefix cache");
	assert.deepEqual(defer.match({ model: { provider: "local-gpu", id: "other" } }), { skip: "no defer rule matches this model" }, "model glob must also match");
	assert.deepEqual(defer.match({ model: { provider: "openai", id: "x" } }), { skip: "no defer rule matches this model" });
	assert.deepEqual(defer.match({ model: undefined }), { skip: "no defer rule matches this model" });
	console.log("ok: defer route matches provider/model globs and names the owner");
}

// --- vcc route: only for explicit requests ---
{
	const vcc = createVccRoute();
	assert.deepEqual(vcc.match({ event: { customInstructions: "summarise" }, forced: undefined }), { skip: "no explicit pi-vcc request" });
	assert.equal(vcc.match({ event: { customInstructions: "__pi_vcc__ keep:2" }, forced: undefined }), true);
	assert.equal(vcc.run({ forced: undefined }).label, "vcc-preserved");
	assert.equal(vcc.match({ event: {}, forced: "vcc" }), true);
	assert.equal(vcc.run({ forced: "vcc" }).label, "vcc-forced");
	console.log("ok: vcc route handles only explicit or forced requests");
}

console.log("router: all tests passed");

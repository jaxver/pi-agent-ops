// Routing core: a registry of compaction routes plus the logic that picks one.
// Pure (no pi imports) so it can be tested directly.
import { isExplicitVccCompaction } from "./pure.mjs";

/**
 * A route decides what happens at `session_before_compact`.
 *
 *   name            unique id, used in `order` and in the status file
 *   match(ctx)      `true` to take this compaction, or `{ skip: "reason" }`
 *   run(ctx, host)  optional. Returns `undefined`, or
 *                   `{ claim?, label?, details? }`:
 *                     claim   a pi compaction result; returning it makes this route own the entry
 *                     label   what to show as the route in the status file
 *                     details merged into the status record
 *   register(pi)    optional. Called once at load to attach extra hooks (sidecar lifecycle etc.)
 *
 * `ctx` is `{ model, event, forced }`; `forced` is the route name requested by `/compact-with`.
 * A route that does not claim the compaction leaves it to whichever other extension owns it.
 */

export const DEFAULT_ORDER = ["vcc", "defer", "snapcompact"];

export function createRegistry() {
  const routes = new Map();
  return {
    register(route) {
      if (!route || typeof route.name !== "string" || !route.name) throw new Error("route needs a name");
      if (typeof route.match !== "function") throw new Error(`route ${route.name} needs a match(ctx) function`);
      routes.set(route.name, route);
    },
    unregister(name) {
      return routes.delete(name);
    },
    get: (name) => routes.get(name),
    list: () => [...routes.keys()],
  };
}

/** Walk `order`; the first route whose match() is true wins. Every skip is recorded with its reason. */
export function selectRoute({ order, registry, ctx }) {
  const skips = [];
  for (const name of order) {
    const route = registry.get(name);
    if (!route) {
      skips.push({ route: name, why: "route not registered" });
      continue;
    }
    let verdict;
    try {
      verdict = route.match(ctx);
    } catch (error) {
      verdict = { skip: `match threw: ${error instanceof Error ? error.message : String(error)}` };
    }
    if (verdict === true) return { route, skips };
    skips.push({ route: name, why: typeof verdict?.skip === "string" ? verdict.skip : "did not match" });
  }
  return { route: undefined, skips };
}

/**
 * Read `settings.compactionRouter`:
 *   { "order": ["vcc", "defer", "snapcompact"],
 *     "defer": [{ "provider": "anthropic", "model": "claude-*", "owner": "native compaction" }] }
 * Invalid entries are ignored; the result always has a usable order.
 */
export function parseConfig(settings) {
  const raw = settings && typeof settings === "object" ? settings.compactionRouter : undefined;
  const order = Array.isArray(raw?.order) && raw.order.every((n) => typeof n === "string") && raw.order.length > 0
    ? raw.order
    : DEFAULT_ORDER;
  const defer = Array.isArray(raw?.defer)
    ? raw.defer.filter((r) => r && typeof r === "object" && typeof r.owner === "string" && (typeof r.provider === "string" || typeof r.model === "string"))
    : [];
  return { order, defer };
}

function globToRegExp(glob) {
  const escaped = glob.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".");
  return new RegExp(`^${escaped}$`);
}

function ruleMatches(rule, model) {
  if (!model) return false;
  if (typeof rule.provider === "string" && globToRegExp(rule.provider).test(String(model.provider ?? "")) === false) return false;
  if (typeof rule.model === "string" && globToRegExp(rule.model).test(String(model.id ?? "")) === false) return false;
  return true;
}

/** Built-in `defer`: for models matching a configured rule, do nothing and record who owns compaction. */
export function createDeferRoute(getRules) {
  const find = (model) => getRules().find((rule) => ruleMatches(rule, model));
  return {
    name: "defer",
    match: ({ model }) => (find(model) ? true : { skip: "no defer rule matches this model" }),
    run: ({ model }) => {
      const rule = find(model);
      return { label: `defer:${rule?.owner ?? "other"}`, details: { deferredTo: rule?.owner } };
    },
  };
}

/**
 * Built-in `vcc`: handles explicit pi-vcc requests (`/compact-with vcc`, or customInstructions that start with
 * the pi-vcc marker). pi-vcc owns those compactions; this route only makes sure no other route interferes.
 */
export function createVccRoute() {
  return {
    name: "vcc",
    match: ({ event, forced }) => {
      if (forced === "vcc") return true;
      return isExplicitVccCompaction(event?.customInstructions) ? true : { skip: "no explicit pi-vcc request" };
    },
    run: ({ forced }) => ({ label: forced === "vcc" ? "vcc-forced" : "vcc-preserved" }),
  };
}

/** Shape of the global other extensions use to add routes. */
export const REGISTRY_KEY = Symbol.for("pi-compaction-router:registry");

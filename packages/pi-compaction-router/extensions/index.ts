import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI, SessionBeforeCompactEvent } from "@earendil-works/pi-coding-agent";
import { REGISTRY_KEY, createDeferRoute, createRegistry, createVccRoute, parseConfig, selectRoute } from "./router.mjs";
import { createSnapcompactRoute, visionCapable } from "./snapcompact.ts";

type AnyRecord = Record<string, any>;

const agentDir = () => process.env.PI_CODING_AGENT_DIR ?? join(homedir(), ".pi", "agent");
const statusFile = () => join(agentDir(), "compaction-status.json");
const VCC_MARKER = "__pi_vcc__";

function readSettings(): AnyRecord {
  try {
    return JSON.parse(readFileSync(join(agentDir(), "settings.json"), "utf8"));
  } catch {
    return {};
  }
}

function writeStatus(record: AnyRecord) {
  try {
    mkdirSync(agentDir(), { recursive: true });
    writeFileSync(statusFile(), `${JSON.stringify(record, null, 2)}\n`);
  } catch {
    // Status is best-effort.
  }
}

function readStatus() {
  try {
    return JSON.parse(readFileSync(statusFile(), "utf8"));
  } catch {
    return undefined;
  }
}

export default function (pi: ExtensionAPI, options: { snapcompact?: Parameters<typeof createSnapcompactRoute>[0] } = {}) {
  const registry = createRegistry();
  let deferRules: AnyRecord[] = [];
  let forced: string | undefined; // route requested for the next compaction by /compact-with

  registry.register(createVccRoute());
  registry.register(createDeferRoute(() => deferRules));
  const snapcompact = createSnapcompactRoute(options.snapcompact);
  registry.register(snapcompact);
  snapcompact.register(pi);

  // Other extensions add routes through this global; unknown names in `order` are reported as skips.
  (globalThis as AnyRecord)[REGISTRY_KEY] = {
    register: (route: AnyRecord) => {
      registry.register(route);
      route.register?.(pi);
    },
    unregister: (name: string) => registry.unregister(name),
    list: () => registry.list(),
  };

  const warn = (ctx: AnyRecord, message: string) => {
    try { ctx.ui.notify(`compaction-router: ${message}`, "warning"); } catch {}
  };

  // Routes never claim the compaction entry unless their run() returns { claim }. By default the
  // entry stays with whichever compactor owns it (pi-vcc, pi-cc-compact, native); returning
  // undefined here keeps that compactor's earlier result.
  pi.on("session_before_compact", async (event: SessionBeforeCompactEvent, ctx) => {
    const model = ctx.model as AnyRecord | undefined;
    const config = parseConfig(readSettings());
    deferRules = config.defer;
    const requested = forced;
    forced = undefined;
    const order = requested ? [requested] : config.order;
    const { route, skips } = selectRoute({ order, registry, ctx: { model, event, forced: requested } });
    const record: AnyRecord = {
      timestamp: new Date().toISOString(),
      reason: event.reason,
      model: model ? `${model.provider}/${model.id}` : "none",
      vision: visionCapable(model),
      order,
      route: null,
      skips,
    };
    if (!route) {
      record.route = "none";
      writeStatus(record);
      return undefined;
    }
    const host = { pi, piCtx: ctx };
    try {
      const outcome = await route.run?.({ model, event, forced: requested }, host);
      record.route = outcome?.label ?? route.name;
      Object.assign(record, outcome?.details);
      writeStatus(record);
      return outcome?.claim;
    } catch (error) {
      record.route = "none";
      record.failure = error instanceof Error ? error.message : String(error);
      writeStatus(record);
      if (route.onFailure) route.onFailure(host, error);
      else warn(ctx, `${route.name} failed; leaving compaction to the other compactor: ${record.failure}`);
      return undefined;
    }
  });

  pi.registerCommand("compaction-status", {
    description: "Show compaction route order and last route",
    handler: async (_args, ctx) => {
      const model = ctx.model as AnyRecord | undefined;
      const usage = ctx.getContextUsage();
      const last = readStatus();
      const config = parseConfig(readSettings());
      const lines = [
        `order: ${config.order.join(" → ")}`,
        `registered: ${registry.list().join(", ")}`,
        `model: ${model ? `${model.provider}/${model.id}` : "none"}`,
        `vision: ${visionCapable(model) ? "yes" : "no"}`,
        `context: ${usage ? `${usage.tokens ?? "?"} / ${usage.contextWindow} tokens` : "unknown"}`,
        last ? `last route: ${last.route ?? "none"} at ${last.timestamp} (reason=${last.reason}, model=${last.model})` : "last route: none this install",
      ];
      for (const skip of last?.skips ?? []) lines.push(`  skipped ${skip.route}: ${skip.why}`);
      ctx.ui.notify(lines.join("\n"), "info");
    },
  });

  // `/compact-with <route> [keep:N] [follow-up]` compacts now and forces one route for that run.
  // For `vcc` the pi-vcc marker (and an optional keep:N) is passed so pi-vcc honours it.
  const compactWith = async (route: string, args: string, ctx: AnyRecord) => {
    const trimmed = args.trim();
    const keepMatch = trimmed.match(/^keep:(\d+)(?:\s+|$)([\s\S]*)$/);
    const keep = keepMatch ? Number(keepMatch[1]) : null;
    const followUp = keepMatch ? keepMatch[2].trim() : trimmed;
    forced = route;
    const customInstructions = route === "vcc" ? (keep == null ? VCC_MARKER : `${VCC_MARKER} keep:${keep}`) : undefined;
    ctx.compact({
      customInstructions,
      onComplete: () => {
        forced = undefined;
        ctx.ui.notify(`Compacted with ${route}`, "info");
        if (followUp) {
          try { void Promise.resolve(pi.sendUserMessage(followUp)).catch(() => {}); } catch {}
        }
      },
      onError: (error: Error) => {
        forced = undefined;
        ctx.ui.notify(`compact-with ${route} failed: ${error.message}`, "error");
      },
    });
  };

  pi.registerCommand("compact-with", {
    description: "Compact now with one route: /compact-with <route> [keep:N] [follow-up]",
    handler: async (args: string, ctx: AnyRecord) => {
      const [route, ...rest] = args.trim().split(/\s+/);
      if (!route || !registry.get(route)) {
        ctx.ui.notify(`usage: /compact-with <route> [keep:N] [follow-up]; routes: ${registry.list().join(", ")}`, "warning");
        return;
      }
      await compactWith(route, rest.join(" "), ctx);
    },
  });

  pi.registerCommand("compact-vcc", {
    description: "Compact now via pi-vcc (alias for /compact-with vcc)",
    handler: async (args: string, ctx: AnyRecord) => compactWith("vcc", args, ctx),
  });
}

export { findActiveSnapArchiveReference, findLatestSnapArchiveReference, insertHistoryBlocks, trimBlocksByChars } from "./pure.mjs";
export { REGISTRY_KEY, createRegistry, parseConfig, selectRoute } from "./router.mjs";

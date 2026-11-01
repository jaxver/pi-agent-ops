// The `snapcompact` route: builds an image-frame archive of the compacted history with
// @oh-my-pi/snapcompact (run in a Bun sidecar) and re-attaches it on every request for
// vision-capable models. It never claims the compaction entry; whichever compactor owns the
// summary (pi-vcc) keeps it, and the archive rides beside it.
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { convertToLlm } from "@earendil-works/pi-coding-agent";
import {
  SNAP_ARCHIVE_TYPE, capArchiveImages, countImagesInMessages, findActiveSnapArchiveReference,
  findLatestSnapArchiveReference, insertHistoryBlocks, trimBlocksByChars, trimOldestImages,
} from "./pure.mjs";
import { readArchive, removeArchive, writeArchiveAtomic } from "./storage.mjs";

type AnyRecord = Record<string, any>;

// Local models reject requests above their image cap (e.g. 50), permanently breaking the thread.
// Cap total images per request below that; override with PI_SNAPCOMPACT_MAX_IMAGES.
const MAX_IMAGES = Number(process.env.PI_SNAPCOMPACT_MAX_IMAGES ?? 40);
// Token budget for re-injected archive text (~chars at 3.6 chars/token).
const MAX_HISTORY_TOKENS = Number(process.env.PI_SNAPCOMPACT_MAX_HISTORY_TOKENS ?? 24_000);
const CHARS_PER_TOKEN = 3.6;
const MAX_HISTORY_CHARS = Math.floor(MAX_HISTORY_TOKENS * CHARS_PER_TOKEN);
// Byte budget for re-injected archive frames (PNG pages). A 196x71 mono frame is ~73-110 KB of
// base64, so 1.5 MB kept only 15 of 80 frames of a real archive and 80% of the history never
// reached the model. Frames bill per-image tokens, not bytes, so this is a request-size guard:
// 9 MB carries a whole 80-frame archive. Override with PI_SNAPCOMPACT_MAX_FRAME_BYTES.
const MAX_FRAME_BYTES = Number(process.env.PI_SNAPCOMPACT_MAX_FRAME_BYTES ?? 9_000_000);
const ADAPTER_TIMEOUT_MS = 120_000;

const PACKAGE_RUNNER_DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "runner");

function isRecord(value: unknown): value is AnyRecord {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

export function visionCapable(model: AnyRecord | undefined) {
  return Array.isArray(model?.input) && model.input.includes("image");
}

function findBun() {
  return [process.env.BUN, join(homedir(), ".bun", "bin", "bun"), "/usr/bin/bun", "/usr/local/bin/bun"].find((path) => path && existsSync(path));
}

function boundedSignal(signal?: AbortSignal) {
  const timeout = AbortSignal.timeout(ADAPTER_TIMEOUT_MS);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

function snapEnvironment() {
  const keys = ["HOME", "PATH", "TMPDIR", "TMP", "TEMP", "XDG_CACHE_HOME", "LANG", "LC_ALL"] as const;
  return Object.fromEntries(keys.flatMap((key) => (process.env[key] ? [[key, process.env[key]!]] : [])));
}

export type RunSnapcompact = (payload: AnyRecord, signal?: AbortSignal) => Promise<AnyRecord>;

function bunRunner(runnerDir: string): RunSnapcompact {
  const script = join(runnerDir, "run-snapcompact.ts");
  return (payload, signal) =>
    new Promise((resolve, reject) => {
      const bun = findBun();
      if (!bun) return reject(new Error("bun runtime not found"));
      const child = spawn(bun, [script], { cwd: runnerDir, stdio: ["pipe", "pipe", "pipe"], signal: boundedSignal(signal), env: snapEnvironment() });
      let output = "";
      let errorOutput = "";
      let settled = false;
      const fail = (error: unknown) => {
        if (settled) return;
        settled = true;
        reject(error instanceof Error ? error : new Error(String(error)));
      };
      child.stdout.on("data", (chunk) => { output += chunk; });
      child.stderr.on("data", (chunk) => { errorOutput += chunk; });
      child.on("error", fail);
      child.on("exit", (code) => {
        if (settled) return;
        if (code !== 0) return fail(new Error(`snapcompact runner exit ${code}: ${errorOutput.slice(-400)}`));
        try {
          const parsed = JSON.parse(output);
          settled = true;
          resolve(parsed);
        } catch (error) {
          fail(new Error(`snapcompact output unparsable: ${error instanceof Error ? error.message : String(error)}`));
        }
      });
      try { child.stdin.end(JSON.stringify(payload)); } catch (error) { fail(error); }
    });
}

function snapPayload(preparation: AnyRecord, model: AnyRecord, previousPreserveData?: AnyRecord) {
  const turnPrefix = trimOldestImages(convertToLlm(preparation.turnPrefixMessages), MAX_IMAGES);
  const summarizeBudget = Math.max(0, MAX_IMAGES - countImagesInMessages(turnPrefix.messages));
  const toSummarize = trimOldestImages(convertToLlm(preparation.messagesToSummarize), summarizeBudget);
  return {
    mode: "compact",
    firstKeptEntryId: preparation.firstKeptEntryId,
    messagesToSummarize: toSummarize.messages,
    turnPrefixMessages: turnPrefix.messages,
    tokensBefore: preparation.tokensBefore,
    previousSummary: preparation.previousSummary,
    previousPreserveData,
    fileOps: {
      read: [...(preparation.fileOps?.read ?? [])],
      written: [...(preparation.fileOps?.written ?? [])],
      edited: [...(preparation.fileOps?.edited ?? [])],
    },
    model: { api: model.api ?? "openai-completions", id: model.id ?? "unknown" },
    imageCap: { limit: MAX_IMAGES, dropped: turnPrefix.dropped + toSummarize.dropped },
  };
}

function normalizeHistoryBlocks(blocks: unknown) {
  if (!Array.isArray(blocks)) throw new Error("snapcompact history blocks are not an array");
  return blocks.flatMap((block: AnyRecord) => {
    if (block?.type === "text" && typeof block.text === "string") return [{ type: "text", text: block.text }];
    if (block?.type === "image" && typeof block.data === "string" && typeof block.mimeType === "string") {
      return [{ type: "image", data: block.data, mimeType: block.mimeType }];
    }
    return [];
  });
}

/**
 * @param options.runnerDir  directory holding run-snapcompact.ts and its node_modules
 *                           (default: PI_SNAPCOMPACT_RUNNER_DIR, else the package's runner/)
 * @param options.run        replaces the Bun sidecar call (used by tests)
 */
export function createSnapcompactRoute(options: { runnerDir?: string; run?: RunSnapcompact } = {}) {
  const runnerDir = options.runnerDir ?? process.env.PI_SNAPCOMPACT_RUNNER_DIR ?? PACKAGE_RUNNER_DIR;
  const run: RunSnapcompact = options.run ?? bunRunner(runnerDir);
  let pending: { sessionFile: string; archiveId: string } | undefined;
  const warnedArchives = new Set<string>();
  const historyCache = new Map<string, AnyRecord[]>();

  const warn = (ctx: AnyRecord, message: string) => {
    try { ctx.ui.notify(`compaction-router: ${message}`, "warning"); } catch {}
  };
  const warnArchiveOnce = (ctx: AnyRecord, archiveId: string, message: string) => {
    if (warnedArchives.has(archiveId)) return;
    warnedArchives.add(archiveId);
    warn(ctx, `${message} (${archiveId})`);
  };

  /** Why the sidecar cannot run, or undefined. Skipped when a `run` function was injected. */
  function setupProblem(): string | undefined {
    if (options.run) return undefined;
    if (!existsSync(join(runnerDir, "run-snapcompact.ts"))) return `snapcompact runner missing at ${runnerDir}`;
    if (!findBun()) return "bun runtime not found (install Bun or set BUN)";
    if (!existsSync(join(runnerDir, "node_modules", "@oh-my-pi", "snapcompact"))) return `run "bun install" in ${runnerDir}`;
    return undefined;
  }

  return {
    name: "snapcompact",

    match({ model }: AnyRecord) {
      if (!visionCapable(model)) return { skip: "active model is not vision-capable" };
      const problem = setupProblem();
      return problem ? { skip: problem } : true;
    },

    async run({ event, model }: AnyRecord, host: AnyRecord) {
      const ctx = host.piCtx;
      const sessionFile = ctx.sessionManager.getSessionFile();
      if (!sessionFile) throw new Error("no persisted session file for the snapcompact sidecar");
      const previous = loadReferencedArchive(ctx, event.branchEntries as AnyRecord[]);
      const payload = snapPayload(event.preparation as AnyRecord, model, previous?.preserveData);
      const result = await run(payload, event.signal);
      if (!isRecord(result.preserveData)) throw new Error("snapcompact returned no preserveData");
      const archiveId = `${Date.now().toString(36)}-${randomUUID()}`;
      writeArchiveAtomic(sessionFile, archiveId, result.preserveData);
      pending = { sessionFile, archiveId };
      const frames = result.preserveData.snapcompact?.frames;
      // The compactor that owns the summary keeps the entry; this route only builds the archive.
      // Claiming the entry here would overwrite that summary, and the archive marker would then
      // name a compaction the router itself had replaced.
      return {
        label: "snapcompact+vcc",
        details: {
          archiveId,
          stats: {
            frames: Array.isArray(frames) ? frames.length : 0,
            totalChars: result.preserveData.snapcompact?.totalChars,
            truncatedChars: result.preserveData.snapcompact?.truncatedChars,
          },
          imageCap: payload.imageCap,
        },
      };
    },

    onFailure(host: AnyRecord, error: unknown) {
      warn(host.piCtx, `snapcompact failed; leaving compaction to the other compactor: ${error instanceof Error ? error.message : String(error)}`);
    },

    register(pi: AnyRecord) {
      pi.on("session_start", () => {
        pending = undefined;
        warnedArchives.clear();
        historyCache.clear();
      });

      pi.on("session_compact", (event: AnyRecord) => {
        if (!pending) return;
        const landed = event.compactionEntry.details as AnyRecord | undefined;
        // The archive belongs to the compaction pi-vcc just wrote; record the sidecar as a custom
        // entry so the context hook can find it without the router owning the compaction entry.
        if (landed?.compactor === "pi-vcc") {
          try { pi.appendEntry(SNAP_ARCHIVE_TYPE, { archiveId: pending.archiveId, sessionFile: pending.sessionFile }); } catch {}
        } else {
          try { removeArchive(pending.sessionFile, pending.archiveId); } catch {}
        }
        pending = undefined;
      });

      pi.on("session_compact_failed", (_event: AnyRecord, ctx: AnyRecord) => {
        if (!pending) return;
        try { removeArchive(pending.sessionFile, pending.archiveId); } catch (error) {
          warn(ctx, `unable to remove pending Snap sidecar: ${error instanceof Error ? error.message : String(error)}`);
        }
        pending = undefined;
      });

      pi.on("session_shutdown", () => {
        if (!pending) return;
        try { removeArchive(pending.sessionFile, pending.archiveId); } catch {}
        pending = undefined;
      });

      pi.on("context", async (event: AnyRecord, ctx: AnyRecord) => {
        if (!visionCapable(ctx.model as AnyRecord | undefined)) return undefined;
        // Only the LATEST compaction's archive is injectable. A later compaction by another
        // compactor supersedes it; injecting it anyway re-added stale context to every request.
        const branch = ctx.sessionManager.getBranch() as AnyRecord[];
        const reference = findActiveSnapArchiveReference(branch);
        if (!reference) return undefined;
        const archiveSessionFile = reference.sessionFile ?? ctx.sessionManager.getSessionFile();
        if (!archiveSessionFile) return undefined;
        let preserveData: AnyRecord | undefined;
        try {
          preserveData = readArchive(archiveSessionFile, reference.archiveId);
          if (!preserveData) {
            warnArchiveOnce(ctx, reference.archiveId, "Snap archive sidecar is missing");
            return undefined;
          }
        } catch (error) {
          warnArchiveOnce(ctx, reference.archiveId, `unable to load Snap archive: ${error instanceof Error ? error.message : String(error)}`);
          return undefined;
        }
        const cacheKey = `${archiveSessionFile}:${reference.archiveId}`;
        let blocks = historyCache.get(cacheKey);
        if (!blocks) {
          try {
            const result = await run({ mode: "history", preserveData, maxFrameDataBytes: MAX_FRAME_BYTES }, ctx.signal);
            blocks = normalizeHistoryBlocks(result.blocks);
            historyCache.set(cacheKey, blocks);
          } catch (error) {
            warnArchiveOnce(ctx, reference.archiveId, `unable to reconstruct Snap history: ${error instanceof Error ? error.message : String(error)}`);
            return undefined;
          }
        }
        // Archive images re-inject on every request; cap them against the live session's images so
        // the request stays under the model's image limit. The newest frames win.
        const budget = Math.max(0, MAX_IMAGES - countImagesInMessages(event.messages as AnyRecord[]));
        let injectable = capArchiveImages(blocks, budget).blocks;
        // Cap the injected text too: the archive can carry far more text than the summary it replaced.
        injectable = trimBlocksByChars(injectable, MAX_HISTORY_CHARS).blocks;
        const messages = insertHistoryBlocks(event.messages, injectable);
        return messages ? { messages } : undefined;
      });
    },
  };

  function loadReferencedArchive(ctx: AnyRecord, branchEntries: AnyRecord[]) {
    const reference = findLatestSnapArchiveReference(branchEntries);
    if (!reference) return undefined;
    const archiveSessionFile = reference.sessionFile ?? ctx.sessionManager.getSessionFile();
    if (!archiveSessionFile) return undefined;
    try {
      const preserveData = readArchive(archiveSessionFile, reference.archiveId);
      if (!preserveData) {
        warnArchiveOnce(ctx, reference.archiveId, "Snap archive sidecar is missing");
        return undefined;
      }
      return { archiveId: reference.archiveId, archiveSessionFile, preserveData };
    } catch (error) {
      warnArchiveOnce(ctx, reference.archiveId, `unable to load Snap archive: ${error instanceof Error ? error.message : String(error)}`);
      return undefined;
    }
  }
}

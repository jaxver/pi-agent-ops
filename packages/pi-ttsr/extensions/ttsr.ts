/**
 * TTSR — Time-Traveling Stream Rules for Pi.
 *
 * Ported from Oh My Pi (OMP, MIT) semantics: ttsr.* settings + rules/*.md frontmatter.
 * This is a reimplementation for pi; see NOTICE.
 * Watches assistant streaming deltas (text / thinking / tool-call args) and
 * tool calls; on a rule-condition match it can abort the stream ("interrupt")
 * and inject the rule content, then retry the turn with the rule visible.
 *
 * Zero standing context: rules live on disk, nothing is added to the system
 * prompt. Rule state (once/gap) is per-session, in memory.
 *
 * OMP settings honored: ttsr.enabled, ttsr.contextMode (discard|keep),
 * ttsr.interruptMode (always|never), ttsr.repeatMode (once|after-gap),
 * ttsr.repeatGap, ttsr.builtinRules (ignored — OMP builtins NOT ported),
 * ttsr.disabledRules.
 *
 * Rule frontmatter supported:
 *   name, description, condition (regex), scope (text|thinking|tool|tool:<name>
 *   |tool:bash), interruptMode (always|never), globs (path applicability gate)
 *
 * Not ported: astCondition (none of the user's rules use it), mdc-specific
 * fields (globs only supported as a plain comma/space-separated list).
 */

import { existsSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { cwd as processCwd } from "node:process";

// ---------- config ----------

// PI_CODING_AGENT_DIR is pi's documented override for the agent config directory.
const SETTINGS_DIR = process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent");
const RULES_DIR = join(SETTINGS_DIR, "ttsr-rules");
const STATE_FILE = join(SETTINGS_DIR, "settings.json");

function readSettings() {
	try {
		return JSON.parse(readFileSync(STATE_FILE, "utf8"));
	} catch {
		return {};
	}
}

type ContentBlock = { type: string; text?: string; [key: string]: unknown };

function takeTextByBytes(text: string, maxBytes: number, fromEnd = false) {
	if (maxBytes <= 0) return "";
	const chars = Array.from(text);
	const kept = [];
	let bytes = 0;
	const start = fromEnd ? chars.length - 1 : 0;
	const step = fromEnd ? -1 : 1;
	for (let i = start; i >= 0 && i < chars.length; i += step) {
		const charBytes = Buffer.byteLength(chars[i], "utf8");
		if (bytes + charBytes > maxBytes) break;
		kept.push(chars[i]);
		bytes += charBytes;
	}
	return fromEnd ? kept.reverse().join("") : kept.join("");
}

function saveFullToolOutput(text: string) {
	try {
		const dir = mkdtempSync(join(tmpdir(), "pi-ttsr-"));
		const path = join(dir, "tool-output.txt");
		writeFileSync(path, text, { encoding: "utf8", mode: 0o600 });
		return path;
	} catch {
		return undefined;
	}
}

function withTruncationDetails(details: unknown, metadata: Record<string, unknown>) {
	if (details && typeof details === "object" && !Array.isArray(details)) {
		return { ...details, ttsr: metadata };
	}
	return { ...(details === undefined ? {} : { value: details }), ttsr: metadata };
}

export function truncateToolResult<T extends ContentBlock>(toolName: string, content: T[], details: unknown, maxBytes: number) {
	if (!CONTEXT_RESULT_TOOLS.has(toolName) || !Number.isSafeInteger(maxBytes) || maxBytes <= 0) return;
	const textIndexes = content.flatMap((block, index) => (block.type === "text" && typeof block.text === "string" ? [index] : []));
	if (textIndexes.length === 0) return;

	const originalText = textIndexes.map((index) => content[index].text!).join("\n");
	const originalBytes = Buffer.byteLength(originalText, "utf8");
	if (originalBytes <= maxBytes) return;

	const existingFullOutputPath = details && typeof details === "object" && !Array.isArray(details)
		? (details as { fullOutputPath?: unknown }).fullOutputPath
		: undefined;
	const fullOutputPath = typeof existingFullOutputPath === "string" ? existingFullOutputPath : saveFullToolOutput(originalText);
	const marker = `\n\n[TTSR truncated: original ${originalBytes} bytes; full output${fullOutputPath ? `: ${fullOutputPath}` : " not saved"}]`;
	const markerBytes = Buffer.byteLength(marker, "utf8");
	const keptText = markerBytes >= maxBytes
		? takeTextByBytes(marker, maxBytes)
		: `${takeTextByBytes(originalText, maxBytes - markerBytes, toolName === "bash")}${marker}`;
	const firstTextIndex = textIndexes[0];
	const truncatedContent = content.flatMap((block, index) => {
		if (block.type !== "text") return [block];
		return index === firstTextIndex ? [{ ...block, text: keptText } as T] : [];
	});
	const metadata = {
		originalBytes,
		keptBytes: Buffer.byteLength(keptText, "utf8"),
		fullOutputPath,
	};
	return {
		content: truncatedContent,
		details: withTruncationDetails(details, metadata),
	};
}

const settings = readSettings();
const ttsr = settings.ttsr ?? {};
const ENABLED = ttsr.enabled !== false;
const CONTEXT_MODE = ttsr.contextMode ?? "discard"; // discard | keep
const INTERRUPT_MODE = ttsr.interruptMode ?? "always"; // always | never
const REPEAT_MODE = ttsr.repeatMode ?? "once"; // once | after-gap
const REPEAT_GAP = Number(ttsr.repeatGap ?? 10);
const DISABLED_RULES = new Set(ttsr.disabledRules ?? []);
export const TOOL_RESULT_MAX_BYTES = Number.isSafeInteger(ttsr.toolResultMaxBytes) && ttsr.toolResultMaxBytes > 0 ? ttsr.toolResultMaxBytes : 0;
// Tools whose results are capped by ttsr.toolResultMaxBytes; override with ttsr.contextResultTools.
const CONTEXT_RESULT_TOOLS = new Set(Array.isArray(ttsr.contextResultTools) ? ttsr.contextResultTools : ["bash", "read", "grep", "find", "ls"]);

// ---------- rule loading ----------

function parseFrontmatter(text) {
	const m = text.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?/);
	if (!m) return { meta: {}, body: text };
	const meta = {};
	for (const line of m[1].split("\n")) {
		const kv = line.match(/^([A-Za-z_-]+):\s*(.*)$/);
		if (!kv) continue;
		// strip one pair of wrapping quotes, then resolve YAML double-quote
		// escapes (\\ → \, \" → ") so OMP-authored regex conditions survive;
		// single-quoted YAML has no escapes — strip delimiters only.
		const rawValue = kv[2].trim();
		let value;
		if (rawValue.startsWith('"') && rawValue.endsWith('"') && rawValue.length >= 2) {
			value = JSON.parse(rawValue.replace(/\n/g, "\\n"));
		} else if (rawValue.startsWith("'") && rawValue.endsWith("'") && rawValue.length >= 2) {
			value = rawValue.slice(1, -1).replace(/''/g, "'");
		} else {
			value = rawValue;
		}
		meta[kv[1].trim()] = value;
	}
	return { meta, body: text.slice(m[0].length) };
}

// Scope may be a comma/space-separated list ("tool:bash, tool:write(*.py)"). Split
// into individual spec strings so multi-scope rules actually match each one.
function splitScopes(scopeStr) {
	const list = String(scopeStr ?? "text")
		.split(/[,\s]+/)
		.map((s) => s.trim())
		.filter(Boolean);
	return list.length ? list : ["text"];
}

function parseGlobs(globsStr) {
	if (!globsStr) return null;
	return String(globsStr)
		.split(/[,\s]+/)
		.map((g) => g.trim())
		.filter(Boolean);
}

// minimatch-lite: only ** / * segments, sufficient for rule gates.
function globMatch(glob, path) {
	const re = new RegExp(
		"^" +
			glob
				.replace(/[.+^${}()|[\]\\]/g, "\\$&")
				.replace(/\*\*/g, "\u0000")
				.replace(/\*/g, "[^/]*")
				.replace(/\u0000/g, ".*") +
			"$",
	);
	return re.test(path);
}

function loadRules() {
	const rules = [];
	if (!existsSync(RULES_DIR)) return rules;
	for (const name of readdirSync(RULES_DIR)) {
		if (!/\.(md|mdc)$/.test(name)) continue;
		try {
			const raw = readFileSync(join(RULES_DIR, name), "utf8");
			const { meta, body } = parseFrontmatter(raw);
			const ruleName = meta.name || name.replace(/\.(md|mdc)$/, "");
			if (DISABLED_RULES.has(ruleName)) continue;
			if (!meta.condition) continue;
			let regex;
			try {
				regex = new RegExp(meta.condition);
			} catch (e) {
				console.error(`[ttsr] bad condition in ${name}: ${e.message}`);
				continue;
			}
			rules.push({
				name: ruleName,
				description: meta.description ?? "",
				regex,
				scope: meta.scope ?? "text",
				scopes: meta.scope ? splitScopes(meta.scope) : ["text"],
				interruptMode: meta.interruptMode ?? null, // null = follow global
				globs: parseGlobs(meta.globs),
				requiresPath: parseGlobs(meta.requiresPath),
				body: body.trim(),
				file: name,
			});
		} catch (e) {
			console.error(`[ttsr] failed to load ${name}: ${e.message}`);
		}
	}
	return rules;
}

// ---------- session state ----------

let rules = loadRules();
let messageCounter = 0; // bumped on turn_start for gap mode
const firedAt = new Map(); // ruleName -> message index of last fire

function checkRule(rule, streamText, session) {
	if (rule.requiresPath?.length) {
		let found = false;
		for (let dir = session.cwd; !found; dir = dirname(dir)) {
			found = rule.requiresPath.some((path) => existsSync(join(dir, path)));
			if (dirname(dir) === dir) break;
		}
		if (!found) return false;
	}
	if (REPEAT_MODE === "once") {
		return !session.fired.has(rule.name);
	}
	// after-gap
	const last = firedAt.get(rule.name);
	if (last === undefined) return true;
	return messageCounter - last >= REPEAT_GAP;
}

// ---------- scope matching ----------

function scopeFor(scopeStr) {
	const s = String(scopeStr ?? "text").trim();
	// "tool" (any tool), "tool:<name>", "tool:write(*.py)" → tool:<name>+glob on args path
	if (s.startsWith("tool:")) {
		const rest = s.slice(5).trim();
		const m = rest.match(/^([a-z_]+)\s*\((.*)\)$/i); // tool:write(*.py)
		if (m) return { kind: "tool", tool: m[1].toLowerCase(), argGlob: m[2].trim() || null };
		return { kind: "tool", tool: rest.toLowerCase() || "*", argGlob: null };
	}
	if (s === "tool") return { kind: "tool", tool: "*", argGlob: null };
	if (s === "thinking") return { kind: "thinking" };
	return { kind: "text" }; // default: text
}

// Depth-first collect of string values from tool-call args.
function collectStrings(value, out = []) {
	if (typeof value === "string") {
		out.push(value);
	} else if (Array.isArray(value)) {
		for (const item of value) collectStrings(item, out);
	} else if (value && typeof value === "object") {
		for (const v of Object.values(value)) collectStrings(v, out);
	}
	return out;
}

function argsHasPath(args, glob) {
	if (!glob || args == null) return true;
	const paths = [];
	const walk = (v) => {
		if (typeof v === "string") {
			if (/\.(py|ts|tsx|js|rs|go|md|json|ya?ml|toml)$/i.test(v) || v.includes("/")) paths.push(v);
		} else if (Array.isArray(v)) v.forEach(walk);
		else if (v && typeof v === "object") Object.values(v).forEach(walk);
	};
	walk(args);
	return paths.some((p) => globMatch(glob, p));
}

// ---------- trigger engine ----------

class StreamWatcher {
	constructor() {
		this.text = ""; // text deltas
		this.thinking = ""; // thinking deltas
		this.toolArgs = new Map(); // contentIndex -> accumulated args string
	}

	applyEvent(event) {
		const e = event.assistantMessageEvent;
		if (!e) return;
		switch (e.type) {
			case "text_delta":
				this.text += e.delta;
				break;
			case "thinking_delta":
				this.thinking += e.delta;
				break;
			case "toolcall_delta": {
				const acc = this.toolArgs.get(e.contentIndex) ?? "";
				this.toolArgs.set(e.contentIndex, acc + (e.delta ?? ""));
				break;
			}
		}
	}
}

export default function (pi) {
	if (!ENABLED) return;

	let watcher = null;
	let currentSession = { fired: new Set(), turnActive: false, cwd: processCwd() };
	const pending = new Map(); // toolCallId -> toolName+args for tool_call scope checks

	pi.on("session_start", async (_event, ctx) => {
		rules = loadRules(); // reload per session
		currentSession = { fired: new Set(), turnActive: false, cwd: ctx.cwd ?? processCwd() };
		if (rules.length > 0) ctx.ui.notify(`TTSR: ${rules.length} rule(s) loaded`, "info");
	});

	pi.on("turn_start", async () => {
		messageCounter++;
		watcher = new StreamWatcher();
		currentSession.turnActive = true;
	});

	pi.on("turn_end", async () => {
		watcher = null;
		currentSession.turnActive = false;
	});

	// --- streaming scans ---

	pi.on("message_update", async (event, ctx) => {
		if (!watcher || !currentSession.turnActive) return;
		watcher.applyEvent(event);

		for (const rule of rules) {
			const scopes = rule.scopes.map(scopeFor);
			if (scopes.every((s) => s.kind === "tool")) continue; // handled at tool_call
			// First text/thinking scope that matches decides this rule's check.
			let matched = null;
			for (const s of scopes) {
				if (s.kind === "tool") continue;
				const haystack = s.kind === "thinking" ? watcher.thinking : watcher.text;
				if (!haystack) continue;
				rule.regex.lastIndex = 0;
				if (rule.regex.test(haystack)) {
					matched = { scope: s, haystack };
					break;
				}
			}
			if (!matched) continue;

			const effective = rule.interruptMode ?? INTERRUPT_MODE;
			// OMP "never" = warn after completion instead of aborting the stream. Steer
			// (post-hoc) so the reminder lands at the next tool→LLM boundary (or as a
			// fresh turn when the agent is idle) instead of stacking as "next turn"
			// messages that surface turns later, on unrelated prompts.
			if (effective === "never") {
				if (!checkRule(rule, matched.haystack, currentSession)) continue;
				currentSession.fired.add(rule.name);
				firedAt.set(rule.name, messageCounter);
				pi.sendMessage(
					{
						customType: "ttsr-violation",
						content: `[TTSR:${rule.name}] matched in ${matched.scope.kind} output — rule applies (post-hoc):\n${rule.body}`,
						display: true,
					},
				{ deliverAs: "steer", triggerTurn: false },
				);
				continue;
			}

			if (!checkRule(rule, matched.haystack, currentSession)) continue;
			currentSession.fired.add(rule.name);
			firedAt.set(rule.name, messageCounter);

			// abort the stream; contextMode discard = let pi drop the partial
			if (CONTEXT_MODE !== "keep") ctx.abort();

			pi.sendMessage(
				{
					customType: "ttsr-violation",
					content: `[TTSR:${rule.name}] matched in ${matched.scope.kind} output — generation was interrupted. The rule below applies; continue without repeating the violation:\n${rule.body}`,
					display: true,
					details: { rule: rule.name, scope: rule.scope },
				},
				{ deliverAs: "steer" },
			);
			return; // one interrupt per check pass
		}
	});

	// --- non-blocking context cap ---

	if (TOOL_RESULT_MAX_BYTES > 0) {
		pi.on("tool_result", async (event) => {
			return truncateToolResult(event.toolName, event.content, event.details, TOOL_RESULT_MAX_BYTES);
		});
	}

	// --- tool scope scans (args known fully at tool_call) ---

	pi.on("tool_call", async (event, ctx) => {
		for (const rule of rules) {
			const scopes = rule.scopes.map(scopeFor);
			let matched = null;
			for (const s of scopes) {
				if (s.kind !== "tool") continue;
				if (s.tool !== "*" && event.toolName.toLowerCase() !== s.tool) continue;
				// Match against the joined string values (OMP tested the raw command
				// text, not a JSON envelope) so anchors like ^ work naturally.
				const argsText = typeof event.input === "string" ? event.input : collectStrings(event.input).join("\n");
				rule.regex.lastIndex = 0;
				if (rule.regex.test(argsText)) {
					matched = { scope: s, argsText };
					break;
				}
			}
			if (!matched) continue;
			if (!checkRule(rule, matched.argsText, currentSession)) continue;
			currentSession.fired.add(rule.name);
			firedAt.set(rule.name, messageCounter);

			if ((rule.interruptMode ?? INTERRUPT_MODE) !== "never") {
				return { block: true, reason: `[TTSR:${rule.name}]\n${rule.body}` };
			}
			// never-mode: allow the call; warn post-hoc. Delivered via the append path
			// (triggerTurn:false -> flushed at turn_end / appended) so it lands right after
			// this tool without ABORTING the live stream — a mid-stream steer finalizes a
			// partial assistant, the request window diverges from the provider-cached
			// byte-prefix, and the whole conversation re-bills (26k-67k tokens per event).
			pi.sendMessage(
				{
					customType: "ttsr-violation",
					content: `[TTSR:${rule.name}] matched in ${event.toolName} arguments — rule applies (post-hoc):\n${rule.body}`,
					display: true,
				},
				{ deliverAs: "steer", triggerTurn: false },
			);
		}
	});

	// --- diagnostics command ---

	pi.registerCommand("ttsr-status", {
		description: "Show loaded TTSR rules and fire state",
		handler: async (args, ctx) => {
			const lines = rules.map(
				(r) => `${currentSession.fired.has(r.name) ? "[fired]" : "[live ]"} ${r.name} — scope=${r.scope} mode=${r.interruptMode ?? INTERRUPT_MODE} (${r.file})`,
			);
			ctx.ui.notify(
				lines.length ? `TTSR rules:\n${lines.join("\n")}` : "TTSR: no rules loaded",
				"info",
			);
		},
	});
}

import type { ExtensionAPI, ExtensionContext } from "@mariozechner/pi-coding-agent";
import { Box, Spacer, Text } from "@mariozechner/pi-tui";
import {
	accountGoalTurn,
	createGoalState,
	goalEventStatus,
	goalUsage,
	parseTokenBudget,
	statusLine,
	truncateObjective,
	type GoalEventKind,
	type GoalState,
	type GoalStatus,
	normalizeTokenBudget,
} from "./goal-state.ts";
import { emptyRunFacts, LoopGuard, type RunFacts } from "./loop-guard.ts";
import { budgetLimitPrompt, continuationPrompt, objectiveUpdatedPrompt } from "./prompts.ts";
import { tokenDeltaFromUsage, type UsageSnapshot } from "./usage.ts";

const CUSTOM_TYPE = "pi-goal";
const EVENT_TYPE = "pi-goal-event";
const GOAL_TOOLS = new Set(["get_goal", "create_goal", "update_goal"]);
const ACTIVE_GOAL_TOOL_NAMES = ["get_goal", "update_goal"];
const SUBAGENT_MANAGER_KEY = Symbol.for("pi-subagents:manager");

/**
 * True while the agent is deliberately waiting on a wake: a live bash_background/monitor job,
 * a wake that finished but is not yet delivered, or a running background sub-agent. Each of
 * these re-engages the session on completion, so a goal continuation must not interrupt it.
 */
export function backgroundWorkLive(): boolean {
	const g = globalThis as any;
	const jobs = g.__piBackgroundJobs;
	if ((jobs?.live?.() ?? 0) > 0 || (jobs?.pending?.() ?? 0) > 0) return true;
	try {
		return Boolean(g[SUBAGENT_MANAGER_KEY]?.hasRunning?.());
	} catch {
		return false;
	}
}

// The `content` field is what the LLM sees in the conversation history.
// Every goal event MUST carry actionable text — never a cryptic marker.
// The TUI renderer collapses long bodies down to a compact badge for humans.
function goalContentForLLM(kind: GoalEventKind, state: GoalState, note?: string): string {
	const tail = note ? `\n\n${note}` : "";
	switch (kind) {
		case "active":
		case "continuation":
		case "resumed":
			return continuationPrompt(state);
		case "objective_updated":
			return objectiveUpdatedPrompt(state);
		case "budget_limited":
			return budgetLimitPrompt(state);
		case "paused":
			return `The active goal has been paused. Stop pursuing it for now and wait for further instructions.\n\nObjective: ${state.objective}`;
		case "blocked":
			return `The goal has been marked blocked. Stop goal work and wait for the user; automatic continuation is off until the user resumes the goal.${tail}\n\nObjective: ${state.objective}`;
		case "cleared":
			return `The active goal has been cleared by the user. Stop pursuing it.\n\nObjective was: ${state.objective}`;
		case "complete":
			return `The goal has been marked complete.\n\nObjective: ${state.objective}\nUsage: ${goalUsage(state)}`;
	}
}

function latestStateFromSession(ctx: ExtensionContext): { goal: GoalState | null; statusBarEnabled: boolean } {
	const entries = ctx.sessionManager.getBranch?.() ?? ctx.sessionManager.getEntries();
	for (let i = entries.length - 1; i >= 0; i--) {
		const entry = entries[i] as any;
		if (entry.type === "custom" && entry.customType === CUSTOM_TYPE) {
			return {
				goal: entry.data?.goal ?? null,
				statusBarEnabled: entry.data?.statusBarEnabled ?? true,
			};
		}
	}
	return { goal: null, statusBarEnabled: true };
}

function completionBudgetReport(goal: GoalState): string | null {
	if (goal.tokenBudget == null && goal.timeUsedSeconds <= 0) return null;
	return "Goal achieved. Report final usage from this tool result's goal fields. If tokenBudget is present, include tokensUsed and tokenBudget. If timeUsedSeconds is greater than 0, summarize elapsed time in a concise, human-friendly form.";
}

export default function piGoal(pi: ExtensionAPI) {
	let goal: GoalState | null = null;
	let statusBarEnabled = true;
	let activeTurnStartedAt: number | null = null;
	let activeGoalThisTurnId: string | null = null;
	let continuationQueued = false;
	let waitingOnBackground = false;
	let run: RunFacts = emptyRunFacts();
	const guard = new LoopGuard();

	// Emit a goal event into the conversation. The LLM-visible `content` is always derived
	// from `kind` + `state` so it cannot drift back into a cryptic marker. Human-only
	// notices belong in ctx.ui.notify, not here.
	function emitGoalEvent(
		kind: GoalEventKind,
		state: GoalState,
		options?: { triggerTurn?: boolean; deliverAs?: "steer" | "followUp" | "nextTurn"; note?: string },
	) {
		const { note, ...sendOptions } = options ?? {};
		pi.sendMessage(
			{
				customType: EVENT_TYPE,
				content: goalContentForLLM(kind, state, note),
				display: true,
				details: { kind, goal: state, note, timestamp: Date.now() },
			},
			Object.keys(sendOptions).length ? sendOptions : undefined,
		);
	}

	function updateStatusBar(ctx: ExtensionContext) {
		ctx.ui.setStatus(CUSTOM_TYPE, statusBarEnabled ? statusLine(goal, waitingOnBackground) ?? "" : "");
	}

	// Expose read/update tools to the LLM while a goal is being pursued (an active goal, or a
	// budget-limited one that may still be completed). create_goal stays available.
	function syncGoalTools() {
		const wantActiveTools = goal?.status === "active" || goal?.status === "budget_limited";
		const active = new Set(pi.getActiveTools());
		active.add("create_goal");
		for (const name of ACTIVE_GOAL_TOOL_NAMES) (wantActiveTools ? active.add(name) : active.delete(name));
		pi.setActiveTools(Array.from(active));
	}

	function persist(ctx: ExtensionContext, next: GoalState | null) {
		goal = next;
		if (next?.status !== "active") {
			continuationQueued = false;
			waitingOnBackground = false;
		}
		pi.appendEntry(CUSTOM_TYPE, { goal: next, statusBarEnabled });
		updateStatusBar(ctx);
		syncGoalTools();
	}

	function persistSettings(ctx: ExtensionContext) {
		pi.appendEntry(CUSTOM_TYPE, { goal, statusBarEnabled });
		updateStatusBar(ctx);
	}

	function queueContinuation(state: GoalState) {
		if (continuationQueued || state.status !== "active") return;
		continuationQueued = true;
		queueMicrotask(() => {
			continuationQueued = false;
			if (!goal || goal.id !== state.id || goal.status !== "active") return;
			emitGoalEvent("continuation", goal, { triggerTurn: true, deliverAs: "followUp" });
		});
	}

	function setGoalStatus(ctx: ExtensionContext, status: GoalStatus, kind: GoalEventKind, note?: string): GoalState {
		const next: GoalState = { ...goal!, status, updatedAt: Date.now() };
		persist(ctx, next);
		emitGoalEvent(kind, next, { note });
		return next;
	}

	pi.registerMessageRenderer(EVENT_TYPE, (message, { expanded }, theme) => {
		const details = message.details as
			| { kind?: GoalEventKind; goal?: GoalState | null; note?: string; timestamp?: number }
			| undefined;
		const kind = details?.kind ?? "continuation";
		const state = details?.goal ?? null;
		const box = new Box(1, 1, (value) => theme.bg("customMessageBg", value));
		box.addChild(new Text(theme.fg("customMessageLabel", theme.bold("Goal")), 0, 0));
		box.addChild(new Spacer(1));
		if (!expanded) {
			box.addChild(new Text(`${theme.fg("customMessageText", goalEventStatus(kind))} ${theme.fg("dim", "(ctrl+o to expand)")}`, 0, 0));
			return box;
		}
		const lines = [`${theme.fg("dim", "Status: ")}${theme.fg("customMessageText", goalEventStatus(kind))}`];
		if (details?.note) lines.push(`${theme.fg("dim", "Reason: ")}${theme.fg("customMessageText", details.note)}`);
		if (state) {
			lines.push(`${theme.fg("dim", "Goal: ")}${theme.fg("customMessageText", state.objective)}`);
			lines.push(`${theme.fg("dim", "Usage: ")}${theme.fg("customMessageText", goalUsage(state))}`);
		}
		box.addChild(new Text(lines.join("\n"), 0, 0));
		return box;
	});

	pi.registerTool({
		name: "get_goal",
		label: "Get Goal",
		description: "Get the current goal for this thread, including status, budgets, token and elapsed-time usage, and remaining token budget.",
		promptSnippet: "Read the current pi-goal objective and remaining budget while pursuing it",
		promptGuidelines: [
			"Only call get_goal when you actually need the current objective or remaining budget; the continuation prompt already injects them.",
		],
		parameters: { type: "object", properties: {}, additionalProperties: false } as any,
		async execute() {
			const remainingTokens = goal?.tokenBudget == null ? null : Math.max(0, goal.tokenBudget - goal.tokensUsed);
			return {
				content: [{ type: "text", text: JSON.stringify({ goal, remainingTokens }, null, 2) }],
				details: { goal },
			};
		},
	});

	pi.registerTool({
		name: "create_goal",
		label: "Create Goal",
		description:
			"Create a goal only when explicitly requested by the user or system/developer instructions; do not infer goals from ordinary tasks. Set tokenBudget only when an explicit token budget is requested. Fails if an unfinished goal exists; use update_goal only for status. A goal must be a durable, evidence-checkable work contract: outcome, verification surface, constraints, boundaries, iteration policy, and blocked stop condition.",
		promptSnippet: "Create a pi-goal objective only when the user explicitly requests goal mode",
		promptGuidelines: [
			"Use create_goal only when the user explicitly asks to set/start/follow a goal, or system/developer instructions require a goal.",
			"Do not infer goals from ordinary coding tasks or one-off prompts.",
			"Before creating a goal, turn the request into a concrete objective with: outcome, verification surface, constraints, boundaries, iteration policy, and blocked stop condition.",
			"Use this objective shape when possible: <desired end state>, verified by <specific evidence>, while preserving <constraints>. Use <allowed scope/tools> and avoid <forbidden scope>. Between iterations, <how to choose the next action and what to re-check>. If blocked or no defensible path remains, stop with <evidence gathered, attempted paths, blocker, and next input needed>.",
			"Prefer a self-contained objective that survives continuation turns and context compaction.",
			"Do not create vague goals like 'improve this' or 'finish the feature'; ask a clarifying question if missing success criteria or boundaries materially affect the contract.",
			"create_goal fails while an unfinished goal exists; only call it when the user explicitly asked to set or start a goal. The user replaces a goal with /goal.",
			"Set tokenBudget only when the user explicitly requested a token budget.",
		],
		parameters: {
			type: "object",
			properties: {
				objective: { type: "string", description: "The concrete objective to pursue as an active thread goal." },
				tokenBudget: {
					type: "number",
					description: "Optional positive token budget for the goal, only when explicitly requested.",
				},
			},
			required: ["objective"],
			additionalProperties: false,
		} as any,
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const objective = typeof params.objective === "string" ? params.objective.trim() : "";
			if (!objective) {
				return { content: [{ type: "text", text: "objective is required." }], isError: true };
			}
			if (goal && goal.status !== "complete") {
				return {
					content: [
						{
							type: "text",
							text: `cannot create a new goal: an unfinished goal exists (status: ${goal.status}). Use update_goal to change its status, or ask the user to replace it with /goal.`,
						},
					],
					isError: true,
				};
			}
			const parsedBudget = normalizeTokenBudget(params.tokenBudget);
			if (parsedBudget.error) {
				return { content: [{ type: "text", text: parsedBudget.error }], isError: true };
			}
			const next = createGoalState(objective, parsedBudget.tokenBudget);
			guard.reset();
			persist(ctx, next);
			emitGoalEvent("active", next, { triggerTurn: ctx.isIdle() });
			return {
				content: [{ type: "text", text: JSON.stringify({ goal: next, remainingTokens: next.tokenBudget }, null, 2) }],
				details: { goal: next },
			};
		},
	});

	pi.registerTool({
		name: "update_goal",
		label: "Update Goal",
		description: `Update the existing goal.
Set status to \`paused\` only at the user's explicit request to pause this goal, never on your own initiative. Ask if unclear; a later resume revokes that request. Report the returned status and stop goal work. Budget limits take precedence over pausing.
Set status to \`complete\` only when the objective has actually been achieved and no required work remains.
Set status to \`blocked\` only when the same blocking condition has repeated for at least three consecutive goal turns, counting the original/user-triggered turn and any automatic continuations, and the agent cannot make meaningful progress without user input or an external-state change.
If the user resumes a goal that was previously marked \`blocked\`, treat the resumed run as a fresh blocked audit. If the same blocking condition then repeats for at least three consecutive resumed goal turns, set status to \`blocked\` again.
Once the blocked threshold is satisfied, do not keep reporting that you are still blocked while leaving the goal active; set status to \`blocked\`.
Do not use \`blocked\` merely because the work is hard, slow, uncertain, incomplete, or would benefit from clarification. Waiting on live background work is not blocked.
Do not mark a goal complete merely because its budget is nearly exhausted or because you are stopping work.
You cannot use this tool to resume or budget-limit a goal; those status changes are controlled by the user or system.
When marking a budgeted goal achieved with status \`complete\`, report the final token usage from the tool result to the user.`,
		promptSnippet: "Mark the goal complete (after a strict audit) or blocked (after the same blocker repeats three goal turns)",
		promptGuidelines: [
			"Use update_goal complete only when the current pi-goal objective is fully achieved and verified against concrete evidence.",
			"Use update_goal blocked only after the same blocker repeated for three consecutive goal turns and you cannot progress without user input; never on the first occurrence and never for work that is merely hard or slow.",
			"Use update_goal paused only when the user explicitly asked to pause this goal.",
		],
		parameters: {
			type: "object",
			properties: {
				status: {
					type: "string",
					enum: ["complete", "blocked", "paused"],
					description:
						"Required. `paused` requires an explicit user request. Set to `complete` only when the objective is achieved and no required work remains. Set to `blocked` only after the same blocking condition has recurred for at least three consecutive goal turns and the agent is at an impasse. After a previously blocked goal is resumed, the resumed run starts a fresh blocked audit.",
				},
			},
			required: ["status"],
			additionalProperties: false,
		} as any,
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const status = params.status;
			if (status !== "complete" && status !== "blocked" && status !== "paused") {
				return {
					content: [{ type: "text", text: "update_goal accepts status complete, blocked, or paused only." }],
					isError: true,
				};
			}
			if (!goal) {
				return { content: [{ type: "text", text: "No goal is set." }], isError: true };
			}
			if (goal.status !== "active" && goal.status !== "budget_limited") {
				return {
					content: [{ type: "text", text: `The goal is ${goal.status}; update_goal only applies to an active goal.` }],
					isError: true,
				};
			}
			if (goal.status === "budget_limited" && status !== "complete") {
				return {
					content: [{ type: "text", text: "The goal is budget_limited; only status=complete is accepted. budget_limited takes precedence over paused and blocked." }],
					isError: true,
				};
			}
			const next = setGoalStatus(ctx, status, status === "complete" ? "complete" : status === "blocked" ? "blocked" : "paused");
			return {
				content: [
					{
						type: "text",
						text: JSON.stringify(
							{
								goal: next,
								remainingTokens: next.tokenBudget == null ? null : Math.max(0, next.tokenBudget - next.tokensUsed),
								completionBudgetReport: status === "complete" ? completionBudgetReport(next) : null,
							},
							null,
							2,
						),
					},
				],
				details: { goal: next },
			};
		},
	});

	pi.registerCommand("goal", {
		description: "Set, view, pause, resume, clear, or configure a long-running goal",
		getArgumentCompletions: (prefix) => {
			const values = ["pause", "resume", "clear", "status", "statusbar", "statusbar on", "statusbar off"];
			const filtered = values.filter((value) => value.startsWith(prefix));
			return filtered.length ? filtered.map((value) => ({ value, label: value })) : null;
		},
		handler: async (args, ctx) => {
			const trimmed = args.trim();
			const now = Date.now();

			if (!trimmed || trimmed === "status") {
				if (!goal) ctx.ui.notify("Usage: /goal [--tokens 50k] <objective>", "info");
				else ctx.ui.notify(`${statusLine(goal, waitingOnBackground)}\nObjective: ${goal.objective}\nStatus bar: ${statusBarEnabled ? "on" : "off"}`, "info");
				return;
			}

			if (trimmed === "statusbar" || trimmed === "statusbar toggle" || trimmed === "statusbar on" || trimmed === "statusbar off") {
				const [, value] = trimmed.split(/\s+/, 2);
				statusBarEnabled = value === "on" ? true : value === "off" ? false : !statusBarEnabled;
				persistSettings(ctx);
				ctx.ui.notify(`Goal status bar ${statusBarEnabled ? "enabled" : "disabled"}.`, "info");
				return;
			}

			if (trimmed === "clear") {
				if (!goal) {
					ctx.ui.notify("No goal is set.", "info");
					return;
				}
				const previous = goal;
				guard.reset();
				persist(ctx, null);
				emitGoalEvent("cleared", previous);
				return;
			}

			if (trimmed === "pause" || trimmed === "resume") {
				if (!goal) {
					ctx.ui.notify("No goal is set.", "warning");
					return;
				}
				if (trimmed === "pause") {
					if (goal.status !== "active") {
						ctx.ui.notify(`Goal is ${goal.status}; nothing to pause.`, "info");
						return;
					}
					setGoalStatus(ctx, "paused", "paused");
					return;
				}
				if (goal.status === "active" || goal.status === "complete") {
					ctx.ui.notify(`Goal is ${goal.status}; nothing to resume.`, "info");
					return;
				}
				// A resumed goal starts a fresh blocked audit.
				guard.reset();
				const next = setGoalStatus(ctx, "active", "resumed");
				if (ctx.isIdle()) queueContinuation(next);
				return;
			}

			const parsed = parseTokenBudget(trimmed);
			if (parsed.error) {
				ctx.ui.notify(parsed.error, "warning");
				return;
			}
			if (!parsed.objective) {
				ctx.ui.notify("Usage: /goal [--tokens 50k] <objective>", "warning");
				return;
			}
			const replacedActive = goal?.status === "active";
			if (goal && goal.status !== "complete") {
				const ok = await ctx.ui.confirm("Replace goal?", `Current: ${goal.objective}\n\nNew: ${parsed.objective}`);
				if (!ok) return;
			}
			const next = createGoalState(parsed.objective, parsed.tokenBudget, now);
			guard.reset();
			persist(ctx, next);
			const idle = ctx.isIdle();
			if (replacedActive && !idle) {
				// Mid-run edit: steer the running turn onto the new objective instead of starting another.
				emitGoalEvent("objective_updated", next, { deliverAs: "steer" });
			} else {
				emitGoalEvent("active", next, { triggerTurn: idle });
			}
		},
	});

	pi.on("session_start", (event, ctx) => {
		const restored = latestStateFromSession(ctx);
		goal = restored.goal;
		statusBarEnabled = restored.statusBarEnabled;
		continuationQueued = false;
		waitingOnBackground = false;
		activeTurnStartedAt = null;
		activeGoalThisTurnId = null;
		run = emptyRunFacts();
		guard.reset();
		// Keep create_goal available, and hide read/update tools unless there is a goal to pursue.
		syncGoalTools();
		if (goal?.status === "active" && event.reason === "reload") {
			// Reload pauses an active goal so it does not silently resume.
			// We do not emit a goal event — the LLM has nothing to do here —
			// just persist the new status and tell the human.
			goal = { ...goal, status: "paused", updatedAt: Date.now() };
			persist(ctx, goal);
			ctx.ui.notify(
				`‖ Goal paused after reload: ${truncateObjective(goal.objective)}\nUse /goal resume to continue, or /goal clear to stop.`,
				"info",
			);
			return;
		}
		updateStatusBar(ctx);
		if (goal?.status === "active") {
			// Fresh session_start with an active goal restored from disk.
			// Notify the human; the next settled run delivers the full continuation prompt.
			ctx.ui.notify(
				`⚑ Goal restored: ${truncateObjective(goal.objective)}\nUse /goal pause to stop continuation, or /goal clear to remove it.`,
				"info",
			);
		}
	});

	// A user-typed prompt means a human is steering: restart the blocked audit.
	pi.on("before_agent_start", (event) => {
		if ((event as { messageType?: string }).messageType === "user") guard.reset();
	});

	pi.on("agent_start", (_event, ctx) => {
		if (!waitingOnBackground) return;
		waitingOnBackground = false;
		updateStatusBar(ctx);
	});

	pi.on("turn_start", () => {
		activeTurnStartedAt = Date.now();
		activeGoalThisTurnId = goal?.status === "active" || goal?.status === "budget_limited" ? goal.id : null;
	});

	// Per-run facts for the loop guard. Goal tools themselves are not progress.
	pi.on("tool_execution_end", (event) => {
		if (!goal || goal.status !== "active" || GOAL_TOOLS.has(event.toolName)) return;
		run.toolCalls += 1;
		if (!event.isError) run.successfulTools += 1;
		else if (event.toolName === "bash") run.failedExecs += 1;
	});

	pi.on("turn_end", (event, ctx) => {
		const message = event.message as { role?: string; stopReason?: string; usage?: UsageSnapshot } | undefined;
		if (message?.role === "assistant") {
			run.errored = message.stopReason === "error";
			if (message.stopReason === "aborted") run.aborted = true;
		}
		if (!goal || activeGoalThisTurnId !== goal.id) {
			activeTurnStartedAt = null;
			activeGoalThisTurnId = null;
			return;
		}
		const elapsed = activeTurnStartedAt ? Math.max(0, Math.round((Date.now() - activeTurnStartedAt) / 1000)) : 0;
		activeTurnStartedAt = null;
		activeGoalThisTurnId = null;
		const wasActive = goal.status === "active";
		const next = accountGoalTurn(goal, tokenDeltaFromUsage(message?.usage), elapsed);
		persist(ctx, next);
		// Steer the running turn to wrap up as soon as the budget is hit, once.
		if (wasActive && next.status === "budget_limited") {
			emitGoalEvent("budget_limited", next, { triggerTurn: true, deliverAs: "steer" });
		}
	});

	// Settlement is the one place the loop decides: pi has no retry, compaction, or queued
	// work left, so a continuation here cannot collide with anything in flight.
	pi.on("agent_settled", (event, ctx) => {
		if (ctx.hasPendingMessages()) return;
		const facts: RunFacts = { ...run, aborted: event.aborted || run.aborted };
		run = emptyRunFacts();
		if (!goal || goal.status !== "active") return;

		const decision = guard.settle(facts, backgroundWorkLive());
		switch (decision.action) {
			case "skip":
				// Esc: the user interrupted. Stay active, but do not auto-continue this time.
				return;
			case "wait":
				// Verified wait: the background job or sub-agent wakes the session on completion.
				waitingOnBackground = true;
				updateStatusBar(ctx);
				return;
			case "block": {
				const blocked = setGoalStatus(ctx, "blocked", "blocked", decision.message);
				ctx.ui.notify(`⛔ Goal blocked: ${decision.message}\nUse /goal resume to start a fresh run, or /goal clear.\n${truncateObjective(blocked.objective)}`, "warning");
				return;
			}
			case "continue":
				queueContinuation(goal);
		}
	});
}

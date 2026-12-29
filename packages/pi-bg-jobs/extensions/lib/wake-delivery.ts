/**
 * wake-delivery — the one wake/steer mechanism shared by the agent extensions
 * (bash-background, other background tools).
 *
 * Delivery model (proven in practice by bash-background in daily use):
 *   - send a custom message with { deliverAs: "steer", triggerTurn: true };
 *   - while a run is active the send enqueues into pi's steer queue (it cannot
 *     reject there), so the queue owning the message IS the delivery proof —
 *     pi emits it at the next tool-to-LLM boundary;
 *   - while idle the send starts a fresh run whose message_end ack
 *     (customType + wakeId) is the early success signal;
 *   - only a send that neither steered into a live run nor started one —
 *     and was not acknowledged — is requeued with backoff.
 *
 * User-input-run fix: a run started by a USER input that arrives while a
 * batch is in flight is NOT acceptance evidence. The previous acceptance
 * (`sawAgentStartSinceSend || sentDuringRun`) counted any agent_start after the
 * send, so a rejected idle send was silently dropped the moment the user (or
 * the tick timer) started an unrelated run: the batch was cleared without ever
 * entering the session. Symptom: several armed background watchers completed and
 * delivered nothing. Acceptance now requires
 * either steer ownership (sent mid-run) or a run start with no user input
 * since the send, or the message_end ack.
 *
 * A wake must never start a turn while pi is inside prompt() or compacting.
 *
 * Pi runs auto-compaction from two places. The post-turn path sits inside the
 * agent run, so agent_settled has not fired yet and agent_start/agent_settled
 * already covered it. The pre-prompt path runs from inside prompt()
 * (agent-session.js:865, before _runAgentPrompt at :919) with
 * `_isAgentRunActive` still false, so isStreaming and isIdle both report idle
 * and sendMessage({triggerTurn}) goes straight to a fresh agent run — which
 * then executes on the pre-compaction message array and discards the summary
 * pi is still generating, and collides with the original prompt when it
 * resumes.
 *
 * The suppression window therefore has to be the whole of prompt(), not just
 * the compaction inside it. `input` (agent-session.js:814) is the earliest
 * extension-visible point in prompt(); `session_compact` fires at :1677, still
 * inside it, so dispatching from that handler recreates the same race one step
 * later. Nothing dispatches until agent_start or agent_settled.
 *
 * Note: pi's compaction_start/compaction_end are UI events and are NOT
 * delivered to extensions (see ExtensionEvent in core/extensions/types.d.ts).
 * The only compaction hooks extensions get are session_before_compact (start of
 * both manual and auto compaction) and session_compact (success only).
 * Registering a session_before_compact handler is also what makes pi emit the
 * event at all.
 *
 * The gate is released by events, never by elapsed time while a compaction is
 * actually running. Letting a deadline reopen it mid-compaction is not a
 * harmless collision: the wake starts against the pre-compaction snapshot,
 * compaction then replaces agent.state.messages under it, and in the
 * pre-prompt case the user's original prompt hits the active-run guard and is
 * dropped. A wake that stalls instead is bounded in practice — any later
 * agent_start or agent_settled opens the gate, so the next thing the user does
 * releases it. The one path with no closing event at all is a manual compaction
 * that fails while the session is otherwise idle, and that is by definition
 * user-initiated.
 *
 * promptPending does get a deadline, because prompt() has preflight exits after
 * `input` that never reach a run: a "handled" input result (agent-session.js:815)
 * and missing model / expired auth (:847). Those orphan the flag, and an orphan
 * is only ever a stall. The deadline is suspended while `compacting` is set, so
 * a long compaction inside the same prompt() cannot expire it.
 */

import { randomUUID } from "node:crypto";
import { capTextKeepTail } from "./truncate.ts";

export interface WakeDeliveryPi {
	sendMessage(
		message: { customType: string; content: string; display: boolean; details: { wakeId: string } },
		options: { deliverAs: string; triggerTurn: boolean },
	): unknown;
	on(event: string, handler: (event: unknown) => unknown): unknown;
}

export interface WakeDeliveryOptions {
	customType?: string;
	pumpMs?: number;
	pumpMaxMs?: number;
	promptGateMaxMs?: number;
	/** Max bytes of one wake message (tail kept). Default: env PI_BACKGROUND_WAKE_MAX_BYTES, else 256 KiB. 0 = no cap. */
	maxWakeBytes?: number;
	/** Consecutive rejected sends before a batch is dropped instead of requeued (default 20). */
	maxRejectStreak?: number;
	/** Diagnostic sink for dropped batches (default: console.error). */
	diagnostics?: (message: string, error?: unknown) => void;
}

export interface WakeDelivery {
	/** Queue a completion message for this session; delivery is retried until accepted. */
	deliverWake(text: string): void;
	/** Drop all state (session shutdown: pending wakes are intentionally lost). */
	reset(): void;
	/** Session shutdown: reset, then ignore every later deliverWake/pump (a late tick must not touch a stale pi). */
	dispose(): void;
	/** Test/diagnostic hook: texts queued or in flight. */
	pendingTexts(): string[];
}

/**
 * Wakes arrive as custom messages, not tool results, so no tool-result limit
 * applies to them. Requeued or coalesced batches can grow to megabytes and
 * corrupt a session, so they are capped here: the tail is kept and the full
 * text is spilled to a private temp file. 0 disables the cap.
 */
export const DEFAULT_WAKE_MAX_BYTES = 256 * 1024;

function envWakeMaxBytes(): number | undefined {
	const raw = process.env.PI_BACKGROUND_WAKE_MAX_BYTES;
	if (raw === undefined || raw === "") return undefined;
	const n = Number(raw);
	return Number.isSafeInteger(n) && n >= 0 ? n : undefined;
}

export default function createWakeDelivery(pi: WakeDeliveryPi, options: WakeDeliveryOptions = {}): WakeDelivery {
	const customType = options.customType ?? "background-jobs-wake";
	const PUMP_MS = options.pumpMs ?? 500;
	const PUMP_MAX_MS = options.pumpMaxMs ?? 30_000;
	const PROMPT_GATE_MAX_MS = options.promptGateMaxMs ?? 2 * 60 * 1000;
	const WAKE_MAX_BYTES = options.maxWakeBytes ?? envWakeMaxBytes() ?? DEFAULT_WAKE_MAX_BYTES;
	const capWake = (text: string): string => capTextKeepTail(text, WAKE_MAX_BYTES);

	let agentBusy = false;
	let promptPending = false;
	let promptPendingSince: number | undefined;
	let compacting = false;
	let pumpTimer: ReturnType<typeof setTimeout> | undefined;
	let rejectStreak = 0;
	let disposed = false;
	const MAX_REJECT_STREAK = options.maxRejectStreak ?? 20;
	const diagnostics =
		options.diagnostics ??
		((message: string, error?: unknown) => console.error(`wake-delivery: ${message}`, error ?? ""));

	// pi throws these when the captured pi/ctx belongs to a replaced or reloaded
	// session (or to a runtime never bound). Backoff cannot fix them: drop at once.
	const isUnrecoverable = (error: unknown): boolean =>
		/extension ctx is stale|extension runtime not initialized/i.test(error instanceof Error ? error.message : String(error));

	// A wake batch handed to sendMessage, held until pi acknowledges it. sendMessage is
	// fire-and-forget (bindCore wraps it in .catch) and callers may have destroyed their
	// own copies, so this is the only copy until acceptance.
	let inFlight: string[] = [];
	let inFlightId: string | undefined;
	// Whether a run began after the current batch was sent. agent_settled is not causally
	// tied to our send — a rejected wrapper emits one while another run owns activeRun —
	// so this distinguishes "never accepted, requeue" from "accepted, ack is imminent".
	let sawAgentStartSinceSend = false;
	let sentDuringRun = false; // dispatched while an agent run was active (steer path)
	// user-input-run: a user input while the batch is in flight means the next run is the
	// user's, not our triggerTurn — it must not count as acceptance.
	let userInputSinceSend = false;
	const queue: string[] = [];

	function gateShut(): boolean {
		if (inFlightId !== undefined) return true;
		// No deadline while compacting: releasing into a live compaction is the failure
		// this gate exists to prevent.
		if (compacting) return true;
		return promptPending;
	}

	function releaseOrphanedPromptGate(): void {
		if (!promptPending || compacting) return;
		if (promptPendingSince !== undefined && Date.now() - promptPendingSince > PROMPT_GATE_MAX_MS) {
			promptPending = false;
			promptPendingSince = undefined;
		}
	}

	function openGate(): void {
		promptPending = false;
		promptPendingSince = undefined;
		compacting = false;
	}

	function clearInflight(): void {
		inFlight = [];
		inFlightId = undefined;
		sawAgentStartSinceSend = false;
		sentDuringRun = false;
		userInputSinceSend = false;
	}

	// A send that was neither steered, run-start-accepted, nor acked goes back on the
	// queue with backoff; unrecoverable errors and a full reject streak drop it instead.
	function requeueRejected(batch: string[], error: unknown): void {
		clearInflight();
		if (isUnrecoverable(error)) {
			diagnostics(`dropping ${batch.length}-line wake batch: pi handle is unusable, not retrying`, error);
			dispose();
			return;
		}
		rejectStreak += 1;
		if (rejectStreak > MAX_REJECT_STREAK) {
			diagnostics(`dropping ${batch.length}-line wake batch after ${rejectStreak} consecutive rejected sends`, error);
			rejectStreak = 0;
			if (queue.length) armWakePump();
			return;
		}
		queue.unshift(...batch);
		armWakePump();
	}

	function backoffMs(): number {
		return Math.min(PUMP_MS * 2 ** Math.max(0, rejectStreak - 1), PUMP_MAX_MS);
	}

	function armPump(delayMs = PUMP_MS): void {
		if (disposed || pumpTimer !== undefined) return;
		pumpTimer = setTimeout(() => {
			pumpTimer = undefined;
			flushWakes();
		}, delayMs);
		pumpTimer.unref?.();
	}

	function flushWakes(): void {
		if (disposed || !queue.length) return;
		releaseOrphanedPromptGate();
		if (gateShut()) {
			armPump(backoffMs());
			return;
		}
		const batch = queue.splice(0);
		const batchLength = batch.length;
		const wakeId = randomUUID();
		inFlight = batch;
		inFlightId = wakeId;
		sawAgentStartSinceSend = false;
		sentDuringRun = agentBusy;
		userInputSinceSend = false;
		try {
			// Pi queues an active steer for the next tool-to-LLM boundary; when idle this
			// starts a fresh turn. triggerTurn:false only appends at turn_end and can leave
			// a completion unseen until another prompt starts a turn.
			const sent = pi.sendMessage(
				{ customType, content: capWake(batch.join("\n\n")), display: true, details: { wakeId } },
				{ deliverAs: "steer", triggerTurn: true },
			);
			// An async rejection surfaces as a settle with no run-start and no
			// steer-ownership (and no user-input run may claim acceptance — user-input-run),
			// which requeues at agent_settled; a synchronous throw requeues here.
			// Never leave an unhandled rejection.
			Promise.resolve(sent).catch((error: unknown) => {
				if (isUnrecoverable(error)) {
					diagnostics(`dropping ${batchLength}-line wake batch: pi handle is unusable, not retrying`, error);
					dispose();
				}
			});
		} catch (error) {
			// Synchronous throw: the send never went out; requeue (or drop).
			requeueRejected([...inFlight], error);
		}
	}

	function armWakePump(): void {
		armPump(backoffMs());
	}

	pi.on("input", (event) => {
		// An input only latches the prompt gate when it can start a run. Slash
		// commands (interactive/extension commands like /reload) are known not to
		// start one, so the gate must not latch on them. Non-command inputs that
		// are handled or rejected upstream keep the gate latched until the
		// deadline or the next agent_start/agent_settled — conservative by design.
		const text = (event as { text?: string } | undefined)?.text;
		if (typeof text !== "string" || !text.startsWith("/")) {
			promptPending = true;
			promptPendingSince = Date.now();
			if (inFlightId !== undefined) userInputSinceSend = true;
		}
		return undefined;
	});
	pi.on("session_before_compact", () => {
		compacting = true;
		return undefined;
	});
	// Deliberately does NOT dispatch: session_compact still runs inside prompt(),
	// before the original prompt reaches _runAgentPrompt. Refresh the prompt
	// deadline instead — what remains of prompt() after this point is fast.
	pi.on("session_compact", () => {
		compacting = false;
		if (promptPending) promptPendingSince = Date.now();
	});
	pi.on("agent_start", () => {
		agentBusy = true;
		if (inFlightId !== undefined) sawAgentStartSinceSend = true;
		openGate();
	});
	// Pi emits message_end for every prompt message before the provider call,
	// custom messages included, so this is a true delivery acknowledgement.
	pi.on("message_end", (event) => {
		// pi delivers { message: { customType, details, ... } }; accept both that
		// shape and a flattened one so test harnesses cannot drift from pi.
		const envelope = event as { message?: { customType?: string; details?: { wakeId?: string } }; customType?: string; details?: { wakeId?: string } };
		const message = envelope?.message ?? envelope;
		if (inFlightId !== undefined && message?.customType === customType && message.details?.wakeId === inFlightId) {
			// The ack is the early success signal (idle triggerTurn path); steer
			// ownership accepted at agent_settled is the mid-run path.
			clearInflight();
			rejectStreak = 0;
		}
		return undefined;
	});
	pi.on("agent_settled", () => {
		agentBusy = false;
		openGate();
		if (inFlightId !== undefined) {
			// A wake is accepted if it was steered into the still-live run — pi's
			// steering queue owns the message and drains it on the next continuation —
			// or a run began for it (idle triggerTurn taken) with NO user input since
			// the send (user-input-run: a user-input run is not our wake's run). Only a
			// genuinely rejected send requeues.
			const accepted = sentDuringRun || (sawAgentStartSinceSend && !userInputSinceSend);
			const batch = inFlight;
			clearInflight();
			if (!accepted) {
				requeueRejected(batch, new Error("wake send not accepted at agent_settled"));
				return;
			}
			rejectStreak = 0;
		}
		flushWakes();
	});

	function reset(): void {
		if (pumpTimer !== undefined) clearTimeout(pumpTimer);
		agentBusy = false;
		promptPending = false;
		promptPendingSince = undefined;
		compacting = false;
		pumpTimer = undefined;
		rejectStreak = 0;
		clearInflight();
		queue.length = 0;
	}

	function dispose(): void {
		reset();
		disposed = true;
	}

	return {
		deliverWake(text: string): void {
			if (disposed) return;
			queue.push(text);
			flushWakes();
		},
		reset,
		dispose,
		pendingTexts(): string[] {
			return [...queue, ...inFlight];
		},
	};
}

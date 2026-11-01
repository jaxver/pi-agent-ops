/**
 * Host-side goal loop guard, modelled on codex-rs/ext/goal.
 *
 * Codex enforces "blocked after the same blocker three turns running" through the
 * prompt, and enforces three hard stops in the runtime. This guard owns the hard
 * stops and the wait/skip decisions, as pure state so it can be unit tested:
 *
 *   - turn error             -> block immediately (a retry loop would burn tokens)
 *   - 3 runs with only failed shell calls and no successful tool -> block
 *   - 5 runs with no tool calls (a run with no tool call cannot change state) -> block
 *   - live background work   -> wait; the run is a verified wait and counts for nothing
 *   - aborted run (Esc)      -> skip one continuation, counters untouched
 */
export const EMPTY_RUN_BLOCK_THRESHOLD = 5;
export const FAILED_EXEC_BLOCK_THRESHOLD = 3;

export type RunFacts = {
	/** Tool calls other than get_goal/update_goal. */
	toolCalls: number;
	successfulTools: number;
	/** Failed shell (bash) calls. */
	failedExecs: number;
	/** Final assistant message ended in an error. */
	errored: boolean;
	aborted: boolean;
};

export type BlockReason = "turn-error" | "execution-failures" | "no-progress";

export type GuardDecision =
	| { action: "continue" }
	| { action: "wait" }
	| { action: "skip" }
	| { action: "block"; reason: BlockReason; message: string };

export function emptyRunFacts(): RunFacts {
	return { toolCalls: 0, successfulTools: 0, failedExecs: 0, errored: false, aborted: false };
}

export class LoopGuard {
	private emptyRuns = 0;
	private failedExecRuns = 0;

	/** New objective, resume, clear, or a user-driven prompt: start counting fresh. */
	reset(): void {
		this.emptyRuns = 0;
		this.failedExecRuns = 0;
	}

	settle(facts: RunFacts, waiting: boolean): GuardDecision {
		if (facts.aborted) return { action: "skip" };
		if (facts.errored) {
			return {
				action: "block",
				reason: "turn-error",
				message: "The last goal turn ended in an error, so the goal was blocked to stop automatic continuation from looping.",
			};
		}
		if (waiting) {
			this.reset();
			return { action: "wait" };
		}

		if (facts.successfulTools > 0) this.failedExecRuns = 0;
		else if (facts.failedExecs > 0) this.failedExecRuns += 1;
		if (this.failedExecRuns >= FAILED_EXEC_BLOCK_THRESHOLD) {
			return {
				action: "block",
				reason: "execution-failures",
				message: `${FAILED_EXEC_BLOCK_THRESHOLD} consecutive goal turns ran only failing shell commands with no successful tool call, so the goal was blocked.`,
			};
		}

		this.emptyRuns = facts.toolCalls === 0 ? this.emptyRuns + 1 : 0;
		if (this.emptyRuns >= EMPTY_RUN_BLOCK_THRESHOLD) {
			return {
				action: "block",
				reason: "no-progress",
				message: `${EMPTY_RUN_BLOCK_THRESHOLD} consecutive goal turns made no tool calls and nothing was waiting in the background, so the goal was blocked.`,
			};
		}
		return { action: "continue" };
	}
}

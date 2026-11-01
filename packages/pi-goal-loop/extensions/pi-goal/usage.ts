export type UsageSnapshot = {
	totalTokens?: number;
	input?: number;
	output?: number;
	cacheRead?: number;
	cacheWrite?: number;
} | null | undefined;

/**
 * Goal budget counts newly processed tokens only: input + cache writes + output.
 * Cache reads are excluded (Codex: input - cached_input + output) so re-reading a
 * large context every turn does not burn the budget.
 */
export function tokenDeltaFromUsage(usage: UsageSnapshot): number {
	if (!usage) return 0;
	const input = Number(usage.input) || 0;
	const output = Number(usage.output) || 0;
	const cacheWrite = Number(usage.cacheWrite) || 0;
	const counted = input + output + cacheWrite;
	if (counted > 0 || typeof usage.totalTokens !== "number") return Math.max(0, counted);
	// Provider reported only a total (no breakdown).
	return Math.max(0, usage.totalTokens);
}

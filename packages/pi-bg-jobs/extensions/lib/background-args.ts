/** Pure helpers for bash-background.ts, kept free of pi imports so they can be unit-tested. */
import { randomBytes } from "node:crypto";

export const LOG_PREFIX = "pi-bg-";

/**
 * Models pass `timeout: 1800` (the built-in bash tool takes seconds). A bare
 * positive number is read as seconds instead of failing the pattern check;
 * unit-bearing durations and everything else pass through to validation.
 */
export function normalizeTimeoutArg<T>(args: T): T {
	if (!args || typeof args !== "object") return args;
	const { timeout } = args as { timeout?: unknown };
	const bare =
		typeof timeout === "number"
			? Number.isFinite(timeout) && timeout > 0
			: typeof timeout === "string" && /^[0-9]+(?:\.[0-9]+)?$/.test(timeout) && Number(timeout) > 0;
	return bare ? ({ ...args, timeout: `${timeout}s` } as T) : args;
}

/**
 * Six hex chars, not a UUID: the model has to copy this path back into a read
 * call, and 30 of 31 observed copy failures were mangled 36-character UUIDs.
 * The log is opened O_EXCL, so a collision fails loudly instead of sharing a log.
 */
export function logFileName(id: string): string {
	return `${LOG_PREFIX}${id}-${randomBytes(3).toString("hex")}.log`;
}

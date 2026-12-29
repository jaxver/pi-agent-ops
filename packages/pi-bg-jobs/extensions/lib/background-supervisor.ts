/** Supervisor for bash_background and monitor jobs, kept free of pi imports so it can be unit-tested. */

export const STRAGGLER_GRACE_MS = 5000;

/**
 * Runs the command, then exits with its status. Processes left in the process group (build servers such as
 * MSBuild or VBCSCompiler that daemonize and keep the output descriptor open) are waited for only
 * PI_BG_STRAGGLER_GRACE_MS, so a finished job reports its exit instead of hanging until the timeout.
 */
export const SUPERVISOR_SOURCE = [
	'const { spawn, spawnSync } = require("node:child_process");',
	"const [shell, command] = process.argv.slice(1);",
	"const rawGrace = process.env.PI_BG_STRAGGLER_GRACE_MS;",
	'const parsedGrace = rawGrace !== undefined && rawGrace.trim() !== "" ? Number(rawGrace) : NaN;',
	`const graceMs = Number.isFinite(parsedGrace) && parsedGrace >= 0 ? parsedGrace : ${STRAGGLER_GRACE_MS};`,
	'process.on("SIGTERM", () => {});',
	'process.on("SIGINT", () => {});',
	'const child = spawn(shell, ["-c", command], { stdio: "inherit" });',
	'child.on("error", () => process.exit(1));',
	'child.on("exit", (code) => {',
	"  const deadline = Date.now() + graceMs;",
	"  const check = () => {",
	"    if (Date.now() >= deadline) process.exit(code ?? 1);",
	'    const result = spawnSync("ps", ["-o", "pid=", "-g", String(process.pid)], { encoding: "utf8" });',
	"    if (result.error || Date.now() >= deadline) process.exit(code ?? 1);",
	"    if (result.status !== 0) return setTimeout(check, 50);",
	"    const others = result.stdout.split(/\\s+/).filter(Boolean).some((pid) => { const n = Number(pid); return n !== process.pid && n !== result.pid; });",
	"    if (others) return setTimeout(check, 50);",
	"    process.exit(code ?? 1);",
	"  };",
	"  check();",
	"});",
].join("\n");

/** Stops MSBuild worker nodes from outliving the build and holding the job's output open. */
export const BACKGROUND_JOB_ENV = { MSBUILDDISABLENODEREUSE: "1" };

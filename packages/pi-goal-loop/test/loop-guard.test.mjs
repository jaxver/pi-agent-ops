import assert from "node:assert/strict";
import test from "node:test";
import { EMPTY_RUN_BLOCK_THRESHOLD, FAILED_EXEC_BLOCK_THRESHOLD, LoopGuard, emptyRunFacts } from "../extensions/pi-goal/loop-guard.ts";
import { tokenDeltaFromUsage } from "../extensions/pi-goal/usage.ts";

const facts = (over = {}) => ({ ...emptyRunFacts(), ...over });
const working = () => facts({ toolCalls: 1, successfulTools: 1 });

test("continues while runs make tool calls", () => {
	const g = new LoopGuard();
	for (let i = 0; i < 20; i++) assert.equal(g.settle(working(), false).action, "continue");
});

test("blocks after 5 consecutive runs with no tool calls", () => {
	const g = new LoopGuard();
	for (let i = 1; i < EMPTY_RUN_BLOCK_THRESHOLD; i++) assert.equal(g.settle(facts(), false).action, "continue");
	const d = g.settle(facts(), false);
	assert.equal(d.action, "block");
	assert.equal(d.reason, "no-progress");
});

test("a tool call resets the empty-run streak", () => {
	const g = new LoopGuard();
	for (let i = 0; i < 4; i++) g.settle(facts(), false);
	g.settle(working(), false);
	for (let i = 0; i < 4; i++) assert.equal(g.settle(facts(), false).action, "continue");
	assert.equal(g.settle(facts(), false).action, "block");
});

test("verified waits are not counted and reset the streaks", () => {
	const g = new LoopGuard();
	for (let i = 0; i < 4; i++) g.settle(facts(), false);
	for (let i = 0; i < 50; i++) assert.equal(g.settle(facts(), true).action, "wait");
	for (let i = 0; i < 4; i++) assert.equal(g.settle(facts(), false).action, "continue");
});

test("abort skips one continuation without touching counters", () => {
	const g = new LoopGuard();
	for (let i = 0; i < 4; i++) g.settle(facts(), false);
	assert.equal(g.settle(facts({ aborted: true }), false).action, "skip");
	assert.equal(g.settle(facts(), false).action, "block");
});

test("turn error blocks immediately", () => {
	const d = new LoopGuard().settle(facts({ errored: true, toolCalls: 3, successfulTools: 3 }), false);
	assert.equal(d.action, "block");
	assert.equal(d.reason, "turn-error");
});

test("blocks after 3 runs of only failing shell commands", () => {
	const g = new LoopGuard();
	const bad = () => facts({ toolCalls: 2, failedExecs: 2 });
	for (let i = 1; i < FAILED_EXEC_BLOCK_THRESHOLD; i++) assert.equal(g.settle(bad(), false).action, "continue");
	const d = g.settle(bad(), false);
	assert.equal(d.action, "block");
	assert.equal(d.reason, "execution-failures");
});

test("a successful tool resets the failed-exec streak", () => {
	const g = new LoopGuard();
	const bad = () => facts({ toolCalls: 1, failedExecs: 1 });
	g.settle(bad(), false);
	g.settle(bad(), false);
	g.settle(facts({ toolCalls: 2, failedExecs: 1, successfulTools: 1 }), false);
	assert.equal(g.settle(bad(), false).action, "continue");
});

test("reset starts a fresh audit", () => {
	const g = new LoopGuard();
	for (let i = 0; i < 4; i++) g.settle(facts(), false);
	g.reset();
	for (let i = 0; i < 4; i++) assert.equal(g.settle(facts(), false).action, "continue");
});

test("budget counts input + output + cache writes, never cache reads", () => {
	assert.equal(tokenDeltaFromUsage({ input: 100, output: 50, cacheRead: 900_000, cacheWrite: 20, totalTokens: 900_170 }), 170);
	assert.equal(tokenDeltaFromUsage({ totalTokens: 42 }), 42);
	assert.equal(tokenDeltaFromUsage(undefined), 0);
});

// Wake-delivery contract tests for extensions/lib/wake-delivery.ts.
// Run from the repository root with: npm test
//
// user-input-run regression: a user input that arrives while a wake batch is in flight
// starts the USER's run, not the wake's triggerTurn run — it must never count
// as run-start acceptance, or a rejected idle send is silently dropped the
// moment the user (or the tick timer) starts an unrelated run. Symptom:
// several armed background watchers completed and delivered nothing.
import assert from "node:assert/strict";

const createWakeDelivery = (await import("../extensions/lib/wake-delivery.ts")).default;

function makePi() {
	const handlers = {};
	const attempts = []; // every sendMessage call, delivered or rejected
	const notices = []; // successful sends (a rejected send produces no notice)
	let failNextSend = false;
	let autoAck = false;
	const pi = {
		registerTool: () => {},
		sendMessage: (message, options) => {
			const notice = { content: message.content, options, message };
			attempts.push(notice);
			if (failNextSend) {
				failNextSend = false;
				// pi's bindCore wraps sendMessage in .catch: a rejected send surfaces
				// as NO message_end and NO run — never as a synchronous throw.
				return Promise.reject(new Error("core active-run guard"));
			}
			notices.push(notice);
			if (autoAck) ackNotice(notice);
			return {};
		},
		on: (event, handler) => {
			handlers[event] = handler;
		},
	};
	const ackNotice = (notice) =>
		handlers.message_end?.({ customType: notice.message.customType, details: notice.message.details });
	return { pi, handlers, notices, attempts, ackNotice, failNext: () => { failNextSend = true; }, setAutoAck: (v) => { autoAck = v; } };
}

async function waitFor(predicate, timeoutMs = 5_000, label = "condition") {
	const deadline = Date.now() + timeoutMs;
	while (!predicate()) {
		if (Date.now() > deadline) throw new Error(`waitFor timed out after ${timeoutMs}ms: ${label}`);
		await new Promise((resolve) => setTimeout(resolve, 25));
	}
}

// --- user-input-run regression: a rejected idle send must NOT be accepted by a user-input run. ---
{
	const { pi, handlers, notices, attempts, failNext } = makePi();
	const wakes = createWakeDelivery(pi, { customType: "background-jobs-wake", pumpMs: 25 });

	failNext();
	wakes.deliverWake("lost completion");
	assert.equal(attempts.length, 1, "the send was attempted once");
	// The send was rejected (no message_end, no run). The user now sends a
	// message; their run starts and settles.
	handlers.input({ text: "?first test returned", source: "interactive" });
	handlers.agent_start();
	handlers.agent_settled();
	// THE FIX: the user-input run is not acceptance evidence — the batch is
	// requeued and the pump re-sends it (previously it was silently dropped).
	await waitFor(() => attempts.length === 2, 5_000, "user-input-run: rejected send requeues after a user-input run instead of dropping");
	assert.match(attempts[1].content, /lost completion/, "the requeued wake redelivers");
	// The re-dispatch happened while the session is idle: triggerTurn offered.
	assert.equal(attempts[1].options.triggerTurn, true);
	console.log("ok: user-input-run — user-input run does not accept a rejected send; the wake requeues");
}

// --- Steer ownership: sent mid-run, accepted at settle without an ack. ---
{
	const { pi, handlers, notices } = makePi();
	const wakes = createWakeDelivery(pi, { customType: "background-jobs-wake", pumpMs: 25 });
	handlers.agent_start(); // a run is live
	wakes.deliverWake("mid-run completion");
	assert.equal(notices.length, 1, "mid-run send goes out once");
	handlers.agent_settled();
	await waitFor(() => wakes.pendingTexts().length === 0, 5_000, "steer-owned wake accepted at settle");
	console.log("ok: steer ownership accepted at settle");
}

// --- Idle triggerTurn: the run that starts for the wake (no user input) accepts. ---
{
	const { pi, handlers, notices, ackNotice } = makePi();
	const wakes = createWakeDelivery(pi, { customType: "background-jobs-wake", pumpMs: 25 });
	wakes.deliverWake("idle completion");
	assert.equal(notices.length, 1);
	handlers.agent_start(); // the triggerTurn run began — no user input involved
	handlers.agent_settled(); // the run ends; run-start acceptance holds
	assert.equal(wakes.pendingTexts().length, 0, "idle run-start accepted the wake");
	assert.equal(notices.length, 1, "no re-dispatch after acceptance");
	console.log("ok: idle run-start acceptance");
}

// --- The message_end ack alone accepts (early success path). ---
{
	const { pi, handlers, notices, ackNotice } = makePi();
	const wakes = createWakeDelivery(pi, { customType: "background-jobs-wake", pumpMs: 25 });
	wakes.deliverWake("acked completion");
	assert.equal(notices.length, 1);
	ackNotice(notices[0]);
	handlers.agent_settled();
	assert.equal(wakes.pendingTexts().length, 0, "ack accepted the wake before any run");
	console.log("ok: message_end ack accepts");
}

// --- Batching: wakes queued while the gate is shut go out as one send. ---
{
	const { pi, handlers, notices } = makePi();
	const wakes = createWakeDelivery(pi, { customType: "background-jobs-wake", pumpMs: 25 });
	handlers.agent_start(); // a run is live; the next send is in flight until settle
	wakes.deliverWake("first");
	wakes.deliverWake("second");
	assert.equal(notices.length, 1, "one message in flight; the next waits for acceptance");
	handlers.agent_settled();
	await waitFor(() => notices.length === 2, 5_000, "queued wake flushes after acceptance");
	assert.match(notices[1].content, /second/, "the queued wake redelivers after the first is accepted");
	console.log("ok: gate holds the next wake until acceptance; batches flush in order");
}

// --- The prompt gate: never start a run inside prompt(); slash commands do not latch. ---
{
	const { pi, handlers, notices, ackNotice } = makePi();
	const wakes = createWakeDelivery(pi, { customType: "background-jobs-wake", pumpMs: 25 });
	handlers.input({ text: "a real prompt", source: "interactive" });
	wakes.deliverWake("held completion");
	assert.equal(notices.length, 0, "wake held while prompt() is in flight");
	handlers.agent_start(); // the prompt's run begins; the gate opens
	await waitFor(() => notices.length === 1, 5_000, "held wake delivers after the gate opens");
	ackNotice(notices[0]);

	handlers.input({ text: "/reload", source: "interactive" }); // slash: no run can start
	wakes.deliverWake("command-window completion");
	await waitFor(() => notices.length === 2, 5_000, "slash-command input does not latch the gate");
	console.log("ok: prompt gate + slash-command exemption");
}

// --- dispose() clears timers and ignores subsequent deliverWake calls. ---
{
	const { pi, handlers, attempts } = makePi();
	const wakes = createWakeDelivery(pi, { customType: "background-jobs-wake", pumpMs: 25 });
	handlers.input({ text: "real prompt", source: "interactive" });
	wakes.deliverWake("held before dispose");
	assert.equal(attempts.length, 0);
	assert.equal(wakes.pendingTexts().length, 1);
	wakes.dispose();
	assert.equal(wakes.pendingTexts().length, 0, "dispose clears queued wakes");
	wakes.deliverWake("after dispose");
	handlers.agent_settled();
	await new Promise((r) => setTimeout(r, 100));
	assert.equal(attempts.length, 0, "disposed delivery ignores later wakes and cleared timers");
	assert.equal(wakes.pendingTexts().length, 0);
	console.log("ok: dispose clears timers and ignores subsequent deliverWake");
}

// --- maxRejectStreak drops after consecutive failures and invokes diagnostics. ---
{
	const diag = [];
	const { pi, handlers, attempts } = makePi();
	pi.sendMessage = () => {
		attempts.push("send");
		throw new Error("transient send failure");
	};
	const wakes = createWakeDelivery(pi, {
		customType: "background-jobs-wake",
		pumpMs: 10,
		pumpMaxMs: 20,
		maxRejectStreak: 2,
		diagnostics: (message, error) => diag.push({ message, error }),
	});
	wakes.deliverWake("doomed wake");
	await waitFor(() => diag.length === 1, 5_000, "maxRejectStreak drops batch and reports diagnostic");
	assert.equal(attempts.length, 3, "retried up to maxRejectStreak, dropped on failure maxRejectStreak + 1");
	assert.equal(wakes.pendingTexts().length, 0, "dropped batch is removed from queue");
	assert.match(diag[0].message, /after 3 consecutive rejected sends/);
	handlers.agent_settled();
	wakes.dispose();
	console.log("ok: maxRejectStreak drops after consecutive failures and invokes diagnostics");
}

// --- maxRejectStreak drop still re-arms pump for newer queued wakes. ---
{
	const diag = [];
	const delivered = [];
	let calls = 0;
	const { pi, handlers } = makePi();
	pi.sendMessage = (message) => {
		calls += 1;
		if (calls === 1) {
			return Promise.reject(new Error("transient async rejection"));
		}
		delivered.push(message.content);
		return {};
	};
	const wakes = createWakeDelivery(pi, {
		customType: "background-jobs-wake",
		pumpMs: 15,
		pumpMaxMs: 25,
		maxRejectStreak: 0,
		diagnostics: (message, error) => diag.push({ message, error }),
	});
	wakes.deliverWake("stale first");
	// Gate is shut while first batch is in flight, so this stays queued.
	wakes.deliverWake("queued second");
	assert.equal(calls, 1);
	// First batch is not accepted at agent_settled -> dropped immediately (maxRejectStreak: 0).
	handlers.agent_settled();
	assert.equal(diag.length, 1);
	assert.match(diag[0].message, /after 1 consecutive rejected sends/);
	await waitFor(() => delivered.length === 1, 5_000, "queued wake flushes after prior batch dropped");
	assert.equal(delivered[0], "queued second");
	wakes.dispose();
	console.log("ok: maxRejectStreak drop re-arms pump so newer queued wakes do not stall");
}

// --- isUnrecoverable() drops immediately and disposes (sync throw and async rejection). ---
{
	const syncDiag = [];
	const { pi: syncPi, attempts: syncAttempts } = makePi();
	syncPi.sendMessage = () => {
		syncAttempts.push("send");
		throw new Error("Extension ctx is stale");
	};
	const syncWakes = createWakeDelivery(syncPi, {
		customType: "background-jobs-wake",
		pumpMs: 10,
		diagnostics: (message, error) => syncDiag.push({ message, error }),
	});
	syncWakes.deliverWake("stale sync");
	assert.equal(syncAttempts.length, 1, "does not retry unrecoverable sync throw");
	assert.equal(syncWakes.pendingTexts().length, 0);
	assert.equal(syncDiag.length, 1);
	assert.match(syncDiag[0].message, /pi handle is unusable/);
	syncWakes.deliverWake("ignored after sync dispose");
	assert.equal(syncAttempts.length, 1);

	const asyncDiag = [];
	const { pi: asyncPi, attempts: asyncAttempts } = makePi();
	asyncPi.sendMessage = () => {
		asyncAttempts.push("send");
		return Promise.reject(new Error("extension runtime not initialized"));
	};
	const asyncWakes = createWakeDelivery(asyncPi, {
		customType: "background-jobs-wake",
		pumpMs: 10,
		diagnostics: (message, error) => asyncDiag.push({ message, error }),
	});
	asyncWakes.deliverWake("stale async");
	await waitFor(() => asyncDiag.length === 1, 5_000, "async unrecoverable rejection disposes");
	assert.equal(asyncAttempts.length, 1, "does not retry unrecoverable async rejection");
	assert.equal(asyncWakes.pendingTexts().length, 0);
	assert.match(asyncDiag[0].message, /pi handle is unusable/);
	asyncWakes.deliverWake("ignored after async dispose");
	assert.equal(asyncAttempts.length, 1);
	console.log("ok: isUnrecoverable drops immediately and disposes on sync and async errors");

	// Async rejection after inFlight is already cleared still reports original batch length.
	const lateDiag = [];
	let rejectLate;
	const { pi: latePi, handlers: lateHandlers } = makePi();
	let lateCall = 0;
	latePi.sendMessage = () => {
		lateCall += 1;
		if (lateCall === 1) return {};
		return new Promise((_resolve, reject) => {
			rejectLate = reject;
		});
	};
	const lateWakes = createWakeDelivery(latePi, {
		customType: "background-jobs-wake",
		pumpMs: 15,
		diagnostics: (message, error) => lateDiag.push({ message, error }),
	});
	lateHandlers.agent_start();
	lateWakes.deliverWake("first in-flight");
	lateWakes.deliverWake("batch line 1");
	lateWakes.deliverWake("batch line 2");
	// First settles and flushes the 2-line batch synchronously.
	lateHandlers.agent_settled();
	assert.equal(lateCall, 2);
	// Clear inFlight via agent_settled before the deferred promise rejects.
	lateHandlers.agent_start();
	lateHandlers.agent_settled();
	rejectLate(new Error("Extension ctx is stale"));
	await waitFor(() => lateDiag.length === 1, 5_000, "late unrecoverable async rejection reports captured batch length");
	assert.match(lateDiag[0].message, /dropping 2-line wake batch/);
	console.log("ok: async unrecoverable rejection reports captured batch length");
}

console.log("wake-delivery: all contract tests passed");

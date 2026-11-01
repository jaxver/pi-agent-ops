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

console.log("wake-delivery: all contract tests passed");

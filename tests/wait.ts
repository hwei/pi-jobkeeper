/**
 * `jobs wait`: the action that ends a turn without holding anything open.
 *
 * Run: bun run tests/wait.ts
 *
 * Why this is its own file: it is the only part of the extension that changes agent-loop control
 * flow (via `terminate: true`), so a failure here means the model keeps talking instead of waiting,
 * which is a different bug from a job not being tracked.
 *
 * Measured, the session that motivated it: 64 polling loops, 22 `sleep N; tail …` commands, and
 * exactly one `jobs` call — while the system prompt said "never use sleep". A prohibition does not
 * survive a model that wants to wait; an action does.
 */

import { createJobkeeperOperations } from "../src/operations.ts";
import { JobStore, WAKE_COALESCE_MS, DEFAULT_LIST_LIMIT } from "../src/jobstore.ts";
import { waitTerminates, waitText } from "../src/index.ts";
import { applyTimeoutPolicyToCall, resolveTimeoutPolicy } from "../src/timeout.ts";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { check, done } from "./harness.ts";

// ---------------------------------------------------------------- 6. `jobs wait`

console.log("\n6. jobs wait ends the turn without blocking");
{
	// Measured on a 220-job session: 64 polling loops, 22 `sleep N; tail` commands and exactly one
	// `jobs` call. The prompt said "never sleep" and the model slept anyway, because stopping without
	// a tool call does not feel like waiting. `jobs wait` is that missing action.
	const running = [
		{ id: "job-12", command: "adb -s emulator-5554 exec-out screencap -p > shot.png" },
		{ id: "job-13", command: "vite build --mode dev" },
	];
	const text = waitText(running);
	check("wait names every running job", text.includes("job-12") && text.includes("job-13"), text);
	check("wait states what wakes the model", /Wake on/.test(text), text);
	check("wait tells the model not to call another tool", /do not call another tool/i.test(text), text);
	check("wait does not claim it waited", !/waited|finished after/i.test(text), text);

	// No running job: saying "waiting" would let the model believe a wake is coming when none is.
	const empty = waitText([]);
	check("with nothing running it says nothing will wake you", /nothing will wake you except the user/i.test(empty), empty);
	check("even then it says not to sleep", /Do not sleep or poll/i.test(empty), empty);

	// But a completion already inside the coalesce window *is* about to arrive; saying otherwise
	// would make the model end the turn believing nothing is coming and then invent work.
	const pending = waitText([], 1);
	check("a held completion is announced, not denied", /wake is on its way/.test(pending), pending);
	check("a held completion is not counted as running", !/No running jobs/.test(pending), pending);

	// Session 01a27e88: job-17 timed out and left a detached curl alive, so no job was running.
	// `wait` said only "nothing will wake you" and still set terminate: true; the turn ended with
	// no reply and no wake ever arrived. The survivor has to be named, and with nothing coming the
	// turn must not be terminated so the model can answer or act on it.
	const withSurvivor = waitText([], 0, [{ id: "job-17", count: 2 }]);
	check("a live survivor is not hidden", /job-17 \(2 survivors\)/.test(withSurvivor), withSurvivor);
	check("the survivor is called untracked", /untracked/.test(withSurvivor) && /cannot report when they end/.test(withSurvivor), withSurvivor);
	check("the survivor has an actionable kill", /jobs kill job-17 force=true/.test(withSurvivor), withSurvivor);
	check("even then it does not claim a wake is coming", /nothing will wake you except the user/i.test(withSurvivor), withSurvivor);
	// Only terminate when a wake is actually guaranteed to bring the model back.
	check("wait terminates with a running job", waitTerminates(1, 0));
	check("wait terminates with a held wake", waitTerminates(0, 1));
	check("wait does not terminate with nothing in flight", !waitTerminates(0, 0));
}

console.log("\n6b. survivorJobs surfaces finished jobs that left processes behind");
{
	const root = mkdtempSync(join(tmpdir(), "jobkeeper-"));
	const session = "survivorswait";
	mkdirSync(join(root, session), { recursive: true });
	writeFileSync(
		join(root, session, "job-17.json"),
		JSON.stringify({
			id: "job-17",
			command: "nohup curl -o file &",
			cwd: process.cwd(),
			startedAt: Date.now() - 20_000,
			endedAt: Date.now() - 1_000,
			state: "timeout",
			exitCode: null,
			delivered: true,
			lines: 1,
			survivors: [{ pid: 28360, command: "curl.exe -o file" }],
		}),
	);
	writeFileSync(join(root, session, "job-17.log"), "started\n");
	const store = new JobStore({ sessionId: () => session, wake: () => true, log: () => {} }, root);
	store.reconcile();
	const jobs = store.survivorJobs();
	check("the timed-out job with a survivor is listed", jobs.length === 1 && jobs[0].id === "job-17", JSON.stringify(jobs.map((j) => j.id)));
	check("a running-free store still has no running jobs", store.running().length === 0);
	rmSync(root, { recursive: true, force: true });
}

// ---------------------------------------------------------------- 7. wake coalescing

console.log("\n7. a burst of completions is one wake");
{
	// Measured: 221 wakes for 220 jobs, and a build + `adb push` + `screencap` routinely landed in
	// the same second. Each separate steer costs a tool-step boundary.
	const root = mkdtempSync(join(tmpdir(), "jobkeeper-"));
	const woke: { ids: string[]; text: string }[] = [];
	const store = new JobStore(
		{
			sessionId: () => "coalesce",
			wake: (records, text) => woke.push({ ids: records.map((r) => r.id), text }),
			log: () => {},
		},
		root,
		{ coalesceMs: 400 },
	);
	const ops = createJobkeeperOperations({ store, graceMs: 150 } as never);
	// Three jobs that finish in the same window.
	const started = Date.now();
	await Promise.all([
		ops.exec("sleep 1", process.cwd(), { onData: () => {} }),
		ops.exec("sleep 1", process.cwd(), { onData: () => {} }),
		ops.exec("sleep 1", process.cwd(), { onData: () => {} }),
	]);
	for (let i = 0; i < 80 && store.running().length > 0; i++) await new Promise((r) => setTimeout(r, 100));
	await new Promise((r) => setTimeout(r, 800));
	check("three jobs finishing together produce one wake", woke.length === 1, `got ${woke.length} in ${Date.now() - started}ms`);
	check("the wake names all three ids", (woke[0]?.ids.length ?? 0) === 3, JSON.stringify(woke[0]?.ids));
	check("the batch header says how many finished", /3 jobs finished/.test(woke[0]?.text ?? ""), woke[0]?.text ?? "");
	// A clean job in a batch gets its log path, not three lines of tail: that is the 51 repeated
	// `ok` wakes from the measured session.
	const lines = (woke[0]?.text ?? "").split("\n");
	check("clean jobs in a batch are paths, not tails", (woke[0]?.text ?? "").match(/last output:/g)?.length !== 3, lines.slice(0, 6).join("\n"));
	rmSync(root, { recursive: true, force: true });
}

// ---------------------------------------------------------------- 8. the wake does not repeat itself

console.log("\n8. a wake does not repeat lines an earlier wake already showed");
{
	// Measured: 51 wakes ended with the same `ok`, 15 with the same `shot`. Those jobs were each
	// `…; tail -3 <same log>`, so the tail was the same across *different* jobs. A per-job cursor
	// cannot see that; the store has to remember what it already printed.
	const root = mkdtempSync(join(tmpdir(), "jobkeeper-"));
	const woke: string[] = [];
	const store = new JobStore(
		{ sessionId: () => "dedupe", wake: (_r, t) => woke.push(t), log: () => {} },
		root,
		{ coalesceMs: 100 },
	);
	const ops = createJobkeeperOperations({ store, graceMs: 100 } as never);
	for (let i = 0; i < 3; i++) {
		await ops.exec("echo SAME-LINE; sleep 0.4", process.cwd(), { onData: () => {} });
		for (let j = 0; j < 40 && store.running().length > 0; j++) await new Promise((r) => setTimeout(r, 50));
		await new Promise((r) => setTimeout(r, 250));
	}
	check("every job still gets its own wake", woke.length === 3, `got ${woke.length}`);
	// Only the tail section counts: every wake's `command:` line necessarily contains the echoed text.
	const tails = woke.map((text) => text.slice(text.indexOf("last output:")));
	const repeats = tails.filter((tail) => tail.includes("SAME-LINE")).length;
	check("the same output line is shown once, not three times", repeats === 1, `shown in ${repeats} tails`);
	check("the log path is still in every wake", woke.every((text) => /log: \/c\/|log: \//.test(text)), woke[1] ?? "");
	rmSync(root, { recursive: true, force: true });
}

// ---------------------------------------------------------------- 9. timeout attribution

console.log("\n9. a timeout says whose timeout it was");
{
	const root = mkdtempSync(join(tmpdir(), "jobkeeper-"));
	const woke: string[] = [];
	const store = new JobStore(
		{ sessionId: () => "attrib", wake: (_r, t) => woke.push(t), log: () => {} },
		root,
		{ coalesceMs: 100 },
	);
	const ops = createJobkeeperOperations({ store, graceMs: 100 } as never);
	const chunks: string[] = [];
	await ops.exec("sleep 10", process.cwd(), {
		onData: (chunk) => chunks.push(chunk.toString()),
		timeout: 1,
	});
	for (let i = 0; i < 60 && store.running().length > 0; i++) await new Promise((r) => setTimeout(r, 100));
	await new Promise((r) => setTimeout(r, 300));
	const text = woke[0] ?? "";
	check("the wake names the call timeout", /call timeout 1s/.test(text), text.split("\n")[0]);
	check("the wake says how to avoid it", /pass a larger timeout or split the wait/.test(text), text.split("\n")[0]);
	check("the pointer carried the deadline too", /killed by the call timeout at 1s/.test(chunks.join("")), chunks.join("").slice(-200));
	rmSync(root, { recursive: true, force: true });
}

// ---------------------------------------------------------------- 10. bounded list

console.log("\n10. jobs list is bounded");
{
	// Measured: the model asked once and got 220 lines back, about 8k tokens of finished work.
	const root = mkdtempSync(join(tmpdir(), "jobkeeper-"));
	const session = "bounded";
	mkdirSync(join(root, session), { recursive: true });
	for (let i = 1; i <= 60; i++) {
		writeFileSync(
			join(root, session, `job-${i}.json`),
			JSON.stringify({
				id: `job-${i}`,
				command: `echo job-${i}`,
				cwd: process.cwd(),
				startedAt: Date.now() - 60_000,
				endedAt: Date.now() - 59_000,
				state: "exited",
				exitCode: 0,
				delivered: true,
				lines: 1,
			}),
		);
		writeFileSync(join(root, session, `job-${i}.log`), `job-${i}\n`);
	}
	const store = new JobStore({ sessionId: () => session, wake: () => {}, log: () => {} }, root);
	store.reconcile();
	const list = store.listText();
	const listLines = list.split("\n").length;
	check("60 jobs do not become 60 lines", listLines <= DEFAULT_LIST_LIMIT + 1, `${listLines} lines`);
	check("the fold says how many are hidden and how to see them", /30 older finished jobs not shown/.test(list), list.split("\n").at(-1) ?? "");
	check("the newest jobs are the ones shown", /job-60/.test(list) && !/job-1  /.test(list), list.split("\n").slice(0, 2).join("\n"));
	check("`all` still shows everything", store.listText({ all: true }).split("\n").length === 60);
	check("`running` shows only live jobs", /No running jobs/.test(store.listText({ runningOnly: true })));
	rmSync(root, { recursive: true, force: true });
}

// ---------------------------------------------------------------- 12. background commands

console.log("\n12. an explicit background call skips the grace and the default timeout");
{
	const root = mkdtempSync(join(tmpdir(), "jobkeeper-"));
	const store = new JobStore(
		{ sessionId: () => "background", wake: () => {}, log: () => {} },
		root,
		{ coalesceMs: 100 },
	);
	const ops = createJobkeeperOperations({ store, graceMs: 5000 } as never);
	const started = Date.now();
	const chunks: string[] = [];
	await ops.exec("sleep 5; echo never", process.cwd(), {
		onData: (chunk) => chunks.push(chunk.toString()),
		background: true,
	});
	const elapsed = Date.now() - started;
	check("background hands off without waiting out the grace", elapsed < 1500, `took ${elapsed}ms`);
	check("it still returns a job pointer", /Running in background as job-/.test(chunks.join("")), chunks.join("").slice(0, 120));
	// `background` starts the clock at the handoff, not one grace earlier: the command has not been
	// running for 5 s when the tool never waited for 5 s.
	const bg = store.get("job-1");
	check("a background job's start time is now, not one grace ago", Boolean(bg) && Date.now() - (bg?.startedAt ?? 0) < 1500, `startedAt delta ${Date.now() - (bg?.startedAt ?? 0)}ms`);
	check("the job is tracked", store.running().length === 1);
	await store.kill("job-1");

	// The policy: `background` with no explicit timeout gets none, so a resident server is not killed
	// at 120 s. An explicit timeout is still honoured.
	const policy = resolveTimeoutPolicy({});
	check("a background call gets no default timeout", applyTimeoutPolicyToCall(undefined, policy, { background: true }) === undefined);
	check("a normal call still gets one", applyTimeoutPolicyToCall(undefined, policy) === policy.defaultSeconds);
	check("a background call that names a timeout keeps it", applyTimeoutPolicyToCall(30, policy, { background: true }) === 30);
	rmSync(root, { recursive: true, force: true });
}

// ---------------------------------------------------------------- 13. a wake lost in the coalesce window is recovered

console.log("\n13. a finished job whose wake never left is reported on the next start");
{
	// `delivered` used to be persisted at the job's exit, with the wake sent synchronously after.
	// With a coalesce window those two moments are 1.5 s apart, so a crash inside it would leave a
	// record that `reconcile()` skips. This pins the recovery instead of the hole.
	const root = mkdtempSync(join(tmpdir(), "jobkeeper-"));
	const session = "lostwake";
	mkdirSync(join(root, session), { recursive: true });
	writeFileSync(
		join(root, session, "job-1.json"),
		JSON.stringify({
			id: "job-1",
			command: "echo done",
			cwd: process.cwd(),
			startedAt: Date.now() - 60_000,
			endedAt: Date.now() - 59_000,
			state: "exited",
			exitCode: 0,
			// Terminal, but the wake never went out.
			delivered: false,
			lines: 1,
		}),
	);
	writeFileSync(join(root, session, "job-1.log"), "done\n");
	const woke: string[] = [];
	const store = new JobStore({ sessionId: () => session, wake: (_r, t) => woke.push(t), log: () => {} }, root);
	store.reconcile();
	check("the lost wake is delivered on reload", woke.length === 1, `got ${woke.length}`);
	check("it says the wake was never delivered", /wake was never delivered/.test(woke[0] ?? ""), woke[0] ?? "");
	check("it names the log to check", /jobs log job-1/.test(woke[0] ?? ""), woke[0] ?? "");
	check("it is not reported twice", (store.reconcile(), woke.length === 1), `got ${woke.length}`);
	rmSync(root, { recursive: true, force: true });
}

// ---------------------------------------------------------------- 14. a wait that lies

console.log("\n14. `wait` does not deny a wake that is already on its way");
{
	// Measured on session <session-id>: job-2 ended at 07:04:42.353, the model asked `jobs wait` at
	// 07:04:44.345, the answer was "No running jobs; nothing will wake you except the user", and the
	// wake landed at 07:04:44.351 — 3 ms later. 30 of 73 waits in that session, 59 of 223 across the
	// post-`jobs wait` sessions. `flushWakes()` had handed the message to pi, but a steer is drained
	// only after the assistant turn's tool calls, so `running()` and `pendingWakes` were both empty.
	const root = mkdtempSync(join(tmpdir(), "jobkeeper-"));
	const woke: string[] = [];
	const store = new JobStore(
		{ sessionId: () => "inflight", wake: (_r, t) => woke.push(t), log: () => {} },
		root,
		{ coalesceMs: 50 },
	);
	const ops = createJobkeeperOperations({ store, graceMs: 100 } as never);
	await ops.exec("sleep 0.4", process.cwd(), { onData: () => {} });
	for (let i = 0; i < 80 && store.running().length > 0; i++) await new Promise((r) => setTimeout(r, 50));
	for (let i = 0; i < 40 && woke.length === 0; i++) await new Promise((r) => setTimeout(r, 50));

	check("the completion was delivered to pi", woke.length === 1, `got ${woke.length}`);
	check("nothing is running any more", store.running().length === 0);
	// The exact window: wake handed off, message not yet drained into the transcript.
	const inWindow = store.pendingWakeCount();
	check("a handed-off wake still counts as pending", inWindow === 1, `got ${inWindow}`);
	const text = waitText(store.running(), inWindow);
	check("wait does not say nothing will wake you", !/No running jobs/.test(text), text);
	check("wait says the wake is on its way", /wake is on its way/.test(text), text);

	// Once the message lands, the store must stop claiming one is coming — a counter that only ever
	// goes up would lie in the other direction on the next wait.
	store.markWakeLanded();
	check("once the message lands it is no longer pending", store.pendingWakeCount() === 0, `got ${store.pendingWakeCount()}`);
	const after = waitText(store.running(), store.pendingWakeCount());
	check("and then the honest answer comes back", /No running jobs/.test(after), after);
	check("the counter cannot go negative", (store.markWakeLanded(), store.pendingWakeCount() === 0));
	rmSync(root, { recursive: true, force: true });
}

// ---------------------------------------------------------------- 15. the counter tracks messages

console.log("\n15. the in-flight count is one per message, not one per job");
{
	// `message_start` fires once per message, and a coalesced batch is one message. Counting per job
	// would leave the counter permanently above zero — the opposite lie, claiming a wake is coming
	// that already arrived — so the two numbers have to agree in both directions.
	const root = mkdtempSync(join(tmpdir(), "jobkeeper-"));
	const woke: string[] = [];
	const store = new JobStore(
		{ sessionId: () => "batchinflight", wake: (_r, t) => woke.push(t) > 0, log: () => {} },
		root,
		{ coalesceMs: 300 },
	);
	const ops = createJobkeeperOperations({ store, graceMs: 100 } as never);
	await Promise.all([
		ops.exec("sleep 0.4", process.cwd(), { onData: () => {} }),
		ops.exec("sleep 0.4", process.cwd(), { onData: () => {} }),
		ops.exec("sleep 0.4", process.cwd(), { onData: () => {} }),
	]);
	for (let i = 0; i < 80 && store.running().length > 0; i++) await new Promise((r) => setTimeout(r, 50));
	for (let i = 0; i < 40 && woke.length === 0; i++) await new Promise((r) => setTimeout(r, 50));
	check("three jobs coalesced into one message", woke.length === 1, `got ${woke.length}`);
	check("one in-flight count for the batch", store.pendingWakeCount() === 1, `got ${store.pendingWakeCount()}`);
	store.markWakeLanded();
	check("and one drain clears it", store.pendingWakeCount() === 0, `got ${store.pendingWakeCount()}`);
	rmSync(root, { recursive: true, force: true });
}

console.log("\n16. a wake that was never delivered does not count as in flight");
{
	// The delivery channel says "no" when the session is shut down or has no context. Counting it
	// anyway would make every later wait answer "a wake is on its way" about a message that will
	// never exist — the same class of lie, pointing the other way.
	const root = mkdtempSync(join(tmpdir(), "jobkeeper-"));
	const store = new JobStore(
		{ sessionId: () => "undelivered", wake: () => false, log: () => {} },
		root,
		{ coalesceMs: 50 },
	);
	const ops = createJobkeeperOperations({ store, graceMs: 100 } as never);
	await ops.exec("sleep 0.4", process.cwd(), { onData: () => {} });
	for (let i = 0; i < 80 && store.running().length > 0; i++) await new Promise((r) => setTimeout(r, 50));
	await new Promise((r) => setTimeout(r, 400));
	check("nothing is running", store.running().length === 0);
	check("a refused delivery leaves nothing in flight", store.pendingWakeCount() === 0, `got ${store.pendingWakeCount()}`);
	rmSync(root, { recursive: true, force: true });
}

done("wait");

/**
 * Core jobkeeper behaviour: pure-wait detection, the grace window, exit codes, the wake, reload.
 *
 * Run: bun run tests/smoke.ts
 *
 * These are the things that were actually broken in the plugins this replaces:
 *   1. a leading sleep is recognised in every spelling (the `;` form was the incident)
 *   2. a long command becomes a job and the turn is released in ~grace, not at the end
 *   3. the exit code survives, and killing actually kills the tree on Windows
 *   4. the wake is a pointer, and a reload can still resolve it
 */

import { detectPureWait, pureWaitRefusal } from "../src/waitguard.ts";
import { createJobkeeperOperations, handoffText, shellReadablePath } from "../src/operations.ts";
import {
	JobStore,
	MAX_LOG_BYTES,
	MAX_TAIL_CHARS,
	MAX_WAKE_BYTES,
	MAX_WAKE_CHARS,
	WAKE_COALESCE_MS,
	type JobRecord,
} from "../src/jobstore.ts";
import {
	JobStatusReporter,
	formatJobStatusClear,
	formatJobStatusNamespaceClear,
	formatJobStatusRecord,
	jobStatusId,
} from "../src/status.ts";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { check, done } from "./harness.ts";

// ---------------------------------------------------------------- 1. pure-wait detection

console.log("1. pure-wait detection");
{
	const mustCatch: [string, number][] = [
		["sleep 100; echo waited", 100], // the incident: `;` form
		["sleep 100 && echo waited", 100],
		["sleep 100", 100],
		["sleep 100 | cat", 100],
		["sleep 100 > /dev/null", 100], // redirect cannot hide it
		["sleep 100; echo $(date)", 100], // substitution cannot hide it
		["(sleep 100); echo x", 100], // subshell
		["sleep 5; sleep 100; echo x", 105], // consecutive sleeps sum
		["sleep 1m; echo waited", 60],
	];
	for (const [command, seconds] of mustCatch) {
		const wait = detectPureWait(command);
		check(`catches ${JSON.stringify(command)}`, wait?.seconds === seconds, `got ${JSON.stringify(wait)}`);
	}

	const mustMiss = [
		["sleep 100; echo a && git status", "real work follows"],
		["sleep 90; python -m unittest tests.x", "real work follows"],
		["sleep 5; echo x", "short sleep"],
		["sleep 0.5; echo x", "short sleep"],
		["echo sleep 100", "not a leading sleep"],
		["sleepy 100", "not the sleep word"],
		["sleep $N; echo x", "non-literal duration"],
		["make || sleep 100", "may never sleep"],
	];
	for (const [command, why] of mustMiss) {
		check(`ignores ${JSON.stringify(command)} (${why})`, detectPureWait(command) === undefined);
	}

	// The refusal must name the delivery, not just forbid the wait.
	const wait = detectPureWait("sleep 100; echo waited")!;
	const text = pureWaitRefusal(wait, [{ id: "job-1", command: "python -m unittest" }]);
	check("refusal names the running job", text.includes("job-1"));
	// The refusal must point at the action that does the waiting, not just forbid the sleep. The old
	// wording said "end your turn" three different ways and the measured session still slept 346
	// times; an instruction naming `jobs wait` is what a model can act on.
	check("refusal points at `jobs wait`", /jobs.*action.*wait/i.test(text), text);
	check("refusal explains `jobs wait` returns on completion or new message", /returns as soon as a job finishes or a new message arrives/i.test(text), text);
}

// ---------------------------------------------------------------- 2. grace window

console.log("\n2. grace window releases the turn");
{
	const root = mkdtempSync(join(tmpdir(), "jobkeeper-"));
	const woke: string[] = [];
	const store = new JobStore(
		{
			sessionId: () => "test",
			wake: (_records, text) => woke.push(text),
			log: () => {},
		},
		root,
	);
	const ops = createJobkeeperOperations({ store, graceMs: 800, root } as never);

	// Still running after the grace: must return quickly with a pointer, not block for 10 s.
	const started = Date.now();
	const chunks: string[] = [];
	const result = await ops.exec("sleep 10; echo done", process.cwd(), {
		onData: (chunk) => chunks.push(chunk.toString()),
	});
	const elapsed = Date.now() - started;
	const output = chunks.join("");

	check("returns at the grace, not at the end", elapsed < 3000, `took ${elapsed}ms`);
	check("reports success so the model does not retry", result.exitCode === 0);
	check("prints a job pointer", /Running in background as job-1/.test(output), output.slice(0, 200));
	check("names the delivery", /steer at your next tool step/.test(output));
	check("job is tracked as running", store.running().length === 1);
	check("log path exists", store.logPath("job-1").length > 0);
	// The pointer names this path, and a model reads it the moment it gets the pointer.
	// Measured in RPC mode: it did exactly that and got ENOENT before any output was produced.
	check("log file exists at handoff, not just later", existsSync(store.logPath("job-1")));

	const killed = await store.kill("job-1");
	check("kill reports a verdict", ["confirmed", "unconfirmed", "unverified"].includes(killed.verdict), killed.detail);
	await new Promise((r) => setTimeout(r, 600));
	check("process is gone after kill", store.running().length === 0);
	rmSync(root, { recursive: true, force: true });
}

// ---------------------------------------------------------------- 3. fast command is untouched

console.log("\n3. a fast command behaves exactly like pi's bash");
{
	const root = mkdtempSync(join(tmpdir(), "jobkeeper-"));
	const store = new JobStore({ sessionId: () => "test2", wake: () => {}, log: () => {} }, root);
	const ops = createJobkeeperOperations({ store, graceMs: 5000 } as never);
	const chunks: string[] = [];
	const result = await ops.exec('echo hello; exit 3', process.cwd(), {
		onData: (chunk) => chunks.push(chunk.toString()),
	});
	check("real exit code survives", result.exitCode === 3, `got ${result.exitCode}`);
	check("stdout is passed through", chunks.join("").includes("hello"));
	check("no job was created", store.all().length === 0);
	rmSync(root, { recursive: true, force: true });
}

// ---------------------------------------------------------------- 3b. path form

console.log("\n3b. the log path in the pointer must be runnable as printed");
{
	// Built from parts: a literal Windows path in a TS string is an escape minefield.
	const BS = String.fromCharCode(92);
	const win = ["C:", "Users", "dev", ".pi", "agent", "jobkeeper", "abc", "job-1.log"].join(BS);
	const shown = shellReadablePath(win);
	if (process.platform === "win32") {
		// Git Bash eats backslashes, so the printed path must not contain any.
		check("no backslashes in a Windows pointer", !shown.includes(BS), shown);
		check("uses the /c/ form Git Bash can read", shown.startsWith("/c/"), shown);
		check("keeps the tail intact", shown.endsWith("/jobkeeper/abc/job-1.log"), shown);
	} else {
		check("POSIX path is left alone", shown === win);
	}
	const text = handoffText("job-1", "sleep 30", win);
	check("pointer prints the runnable form", text.includes(shown) && !text.includes(`C:${BS}`));

	// Measured across every transcript on this machine: 1 of 69,124 shell calls passed
	// `background: true`, and 13 of 46 timed-out jobs had detached a process with `nohup … &` and
	// then been reaped by the 120 s default. The pointer is the one place the model is already
	// thinking about this job's lifetime, so the hint goes there — but only for a command that
	// actually detached something, or it becomes noise on every long build.
	const detached = handoffText("job-2", "nohup pnpm dev > .data/dev.log 2>&1 & sleep 12; cat .data/dev.log", win);
	check("a detached command gets the background hint", /background: true/.test(detached), detached);
	const plain = handoffText("job-3", "pnpm build", win);
	check("a normal build does not", !/background: true/.test(plain), plain);
}

// ---------------------------------------------------------------- 4. wake text

console.log("\n4. wake text");
{
	const root = mkdtempSync(join(tmpdir(), "jobkeeper-"));
	const woke: string[] = [];
	const store = new JobStore({ sessionId: () => "test3", wake: (_r, t) => woke.push(t), log: () => {} }, root);
	const ops = createJobkeeperOperations({ store, graceMs: 300 } as never);
	await ops.exec("sleep 3", process.cwd(), { onData: () => {} });
	// The store holds a completion for the coalesce window so a burst becomes one wake.
	await new Promise((r) => setTimeout(r, 3500 + WAKE_COALESCE_MS));
	check("one wake per job", woke.length === 1, `got ${woke.length}`);
	const text = woke[0] ?? "";
	check("wake carries a pointer, not a summary", /log:/.test(text) && text.length < 700, `${text.length} chars`);
	check("clean exit says no reply needed", /No reply needed/.test(text));
	rmSync(root, { recursive: true, force: true });
}

console.log("\n4b. the tool's timeout survives the handoff");
{
	// `shell-default-timeout.ts` injects a timeout into every bash call, and the model may set its
	// own. Measured before this was wired: `timeout: 2` with a 10 s sleep was still running at 4.2 s,
	// so the handoff silently turned "at most 2 s" into "forever".
	const root = mkdtempSync(join(tmpdir(), "jobkeeper-"));
	const woke: string[] = [];
	const store = new JobStore({ sessionId: () => "test4b", wake: (_r, t) => woke.push(t), log: () => {} }, root);
	const ops = createJobkeeperOperations({ store, graceMs: 200 } as never);
	await ops.exec("sleep 10; echo never", process.cwd(), { onData: () => {}, timeout: 2 });
	check("job starts out running", store.running().length === 1);
	for (let i = 0; i < 50 && store.running().length > 0; i++) await new Promise((r) => setTimeout(r, 100));
	await new Promise((r) => setTimeout(r, WAKE_COALESCE_MS + 200));
	const record = store.all()[0];
	check("the timeout still fires after handoff", record?.state === "timeout", `state=${record?.state}`);
	check("a timed-out job is not left running", store.running().length === 0);
	check("the wake says it timed out", /timed out/.test(woke[0] ?? ""), (woke[0] ?? "").split("\n")[0]);
	rmSync(root, { recursive: true, force: true });
}

// ---------------------------------------------------------------- 5. jobs inspection

console.log("\n5. jobs inspection");
{
	const root = mkdtempSync(join(tmpdir(), "jobkeeper-"));
	const store = new JobStore({ sessionId: () => "test5", wake: () => {}, log: () => {} }, root);
	check("empty store says so", /No jobs/.test(store.listText()));

	const ops = createJobkeeperOperations({ store, graceMs: 300 } as never);
	await ops.exec("sleep 1; echo inspect-me", process.cwd(), { onData: () => {} });
	// Poll instead of guessing a delay: process spawn + shell start + 1 s sleep is not a fixed cost.
	for (let i = 0; i < 60 && store.get("job-1")?.state === "running"; i++) {
		await new Promise((r) => setTimeout(r, 100));
	}

	const list = store.listText();
	check("list names the job and its outcome", /job-1/.test(list) && /exited 0/.test(list), list);
	check("list shows the command", /inspect-me/.test(list), list);
	check("tail returns the real output", store.tail("job-1").join("").includes("inspect-me"));
	check("unknown id has an empty tail", store.tail("job-99").length === 0);
	// The tail is read from disk, so it still works when nothing is in memory — which is exactly the
	// post-reload case a model is most likely to ask about.
	check("tail works from the file alone", store.tail("job-1", 1).length === 1);

	// A running job with no output must not read as "this command produced nothing".
	const ops2 = createJobkeeperOperations({ store, graceMs: 200 } as never);
	await ops2.exec("sleep 4", process.cwd(), { onData: () => {} });
	const live = store.all().find((job) => job.state === "running");
	check("a slow job is still tracked as running", Boolean(live), store.listText());
	if (live) {
		check("a running job has no tail yet", store.tail(live.id).length === 0);
		if (live) {
			// `jobs kill` uses the same path the tool does.
			const outcome = await store.kill(live.id);
			check("jobs kill reports a verdict", ["confirmed", "unconfirmed", "unverified"].includes(outcome.verdict), outcome.detail);
			check("a killed job is no longer running", store.running().length === 0);
			// `killTree` waits out a grace period, during which the child's own `close` handler fires.
			// Before `killing` existed it won that race and reported "exited 1" for a job that was
			// killed on purpose.
			const after = store.get(live.id);
			check("a killed job reports 'killed', not 'exited'", after?.state === "killed", `state=${after?.state} exit=${after?.exitCode}`);
		}
	}
	rmSync(root, { recursive: true, force: true });
}

console.log("\n4c. the log the pointer names really is the full output");
{
	// Measured regression: `adopt()` re-attached the stream at the handoff boundary, so everything
	// printed during the grace window ended up in the tool result and nowhere else. A suite that
	// diagnosed a failure and then hung left an empty log behind a pointer saying "Full output".
	const root = mkdtempSync(join(tmpdir(), "jobkeeper-"));
	const store = new JobStore({ sessionId: () => "test4c", wake: () => {}, log: () => {} }, root);
	const ops = createJobkeeperOperations({ store, graceMs: 600 } as never);
	await ops.exec("echo EARLY-MARKER; sleep 3; echo LATE-MARKER", process.cwd(), { onData: () => {} });
	for (let i = 0; i < 60 && store.get("job-1")?.state === "running"; i++) {
		await new Promise((r) => setTimeout(r, 100));
	}
	const log = store.tail("job-1", 50).join("\n");
	check("pre-handoff output is in the log", log.includes("EARLY-MARKER"), JSON.stringify(log));
	check("post-handoff output is in the log", log.includes("LATE-MARKER"), JSON.stringify(log));
	rmSync(root, { recursive: true, force: true });
}

// ---------------------------------------------------------------- 4d. reload keeps the history

console.log("\n4d. reconcile registers what it reports");
{
	// Measured regression: `reconcile()` wrote the wake but never called `jobs.set`, so the model was
	// told to check a log it then could not reach — `jobs list` said "No jobs" and `jobs log` threw.
	const root = mkdtempSync(join(tmpdir(), "jobkeeper-"));
	const session = "reload";
	mkdirSync(join(root, session), { recursive: true });
	writeFileSync(
		join(root, session, "job-1.json"),
		JSON.stringify({
			id: "job-1",
			command: "python -m unittest",
			cwd: process.cwd(),
			startedAt: Date.now() - 60_000,
			state: "running",
			exitCode: null,
			delivered: false,
			lines: 1,
		}),
	);
	writeFileSync(join(root, session, "job-1.log"), "diagnosis before the hang\n");
	writeFileSync(
		join(root, session, "job-2.json"),
		JSON.stringify({
			id: "job-2",
			command: "echo done",
			cwd: process.cwd(),
			startedAt: Date.now() - 120_000,
			state: "exited",
			exitCode: 0,
			delivered: true,
			lines: 1,
		}),
	);
	writeFileSync(join(root, session, "job-2.log"), "done\n");

	const woke: string[] = [];
	const store = new JobStore({ sessionId: () => session, wake: (_r, t) => woke.push(t), log: () => {} }, root);
	store.reconcile();

	check("the unsupervised wake still fires once", woke.length === 1, `got ${woke.length}`);
	check("the wake names `jobs log`", /jobs log job-1/.test(woke[0] ?? ""), woke[0]);
	check("an adopted job is listable", /job-1/.test(store.listText()), store.listText());
	check("a finished job from the previous run is listable", /job-2/.test(store.listText()), store.listText());
	check("`jobs log` can resolve the adopted job", store.tail("job-1").join("").includes("diagnosis"));
	check("an adopted running job reads as aborted", store.get("job-1")?.state === "aborted", String(store.get("job-1")?.state));
	check("no child handle is invented", store.running().length === 0);
	// The id counter has to move past adopted ids or the next job would reuse a name.
	const next = (store as unknown as { nextId: number }).nextId;
	check("the next job id does not collide", next === 3, `nextId=${next}`);
	rmSync(root, { recursive: true, force: true });
}

// ---------------------------------------------------------------- 4e. list duration is final

console.log("\n4e. a finished job's duration stops growing");
{
	// Measured regression: `listText` computed `Date.now() - startedAt` for terminal jobs too, so a
	// job that ended 30 minutes ago still read `exited 0 after 1800s` and the number grew per call.
	const root = mkdtempSync(join(tmpdir(), "jobkeeper-"));
	const session = "duration";
	mkdirSync(join(root, session), { recursive: true });
	writeFileSync(
		join(root, session, "job-1.json"),
		JSON.stringify({
			id: "job-1",
			command: "echo quick",
			cwd: process.cwd(),
			startedAt: Date.now() - 1_800_000,
			endedAt: Date.now() - 1_799_000,
			state: "exited",
			exitCode: 0,
			delivered: true,
			lines: 1,
		}),
	);
	writeFileSync(join(root, session, "job-1.log"), "quick\n");
	const store = new JobStore({ sessionId: () => session, wake: () => {}, log: () => {} }, root);
	store.reconcile();
	const first = store.listText();
	check("a finished job reports its own duration, not the time since it started", /after 1s/.test(first), first);
	await new Promise((r) => setTimeout(r, 1100));
	check("the number does not grow on a second call", store.listText() === first, `${first}\n---\n${store.listText()}`);
	rmSync(root, { recursive: true, force: true });
}

// ---------------------------------------------------------------- 4e-2. no invented duration

console.log("\n4e-2. a job whose end is unknown says so");
{
	// Measured on this machine's own history: 37 sidecars predate `endedAt`, and the first version of
	// the duration fix fell back to `startedAt`, so the whole backlog read `exited 0 after 0s`.
	// Reporting a confident zero is the same class of error as the number that kept climbing.
	const root = mkdtempSync(join(tmpdir(), "jobkeeper-"));
	const session = "legacy";
	mkdirSync(join(root, session), { recursive: true });
	const legacy = (id: string, state: string, exitCode: number | null) =>
		JSON.stringify({
			id,
			command: "echo hi",
			cwd: process.cwd(),
			startedAt: Date.now() - 600_000,
			state,
			exitCode,
			delivered: true,
			lines: 1,
		});
	writeFileSync(join(root, session, "job-1.json"), legacy("job-1", "exited", 0));
	writeFileSync(join(root, session, "job-2.json"), legacy("job-2", "killed", null));
	writeFileSync(join(root, session, "job-1.log"), "hi\n");
	writeFileSync(join(root, session, "job-2.log"), "");
	const store = new JobStore({ sessionId: () => session, wake: () => {}, log: () => {} }, root);
	store.reconcile();
	const list = store.listText();
	check("a legacy finished job does not claim `after 0s`", !/after 0s/.test(list), list);
	check("it says the duration is unknown", (list.match(/duration unknown/g) ?? []).length === 2, list);
	check("the exit code still shows", /exited 0/.test(list), list);
	rmSync(root, { recursive: true, force: true });
}

// ---------------------------------------------------------------- 4f. the log has a byte budget

console.log("\n4f. a runaway command cannot fill the disk");
{
	// Measured: a crash-looping Python REPL put 148 MB of nine repeated traceback lines into one
	// job log, because `MAX_LOG_BYTES` was a comment on an unused constant.
	const root = mkdtempSync(join(tmpdir(), "jobkeeper-"));
	const store = new JobStore({ sessionId: () => "budget", wake: () => {}, log: () => {} }, root);
	const ops = createJobkeeperOperations({ store, graceMs: 200 } as never);
	await ops.exec("sleep 2", process.cwd(), { onData: () => {} });
	const path = store.logPath("job-1");
	// Drive the private writer directly: spawning a real 5 MB flood is slow and flaky.
	const append = (store as unknown as { appendLog: (id: string, text: string) => void }).appendLog.bind(store);
	const line = `${"x".repeat(1023)}\n`;
	for (let i = 0; i < 5_000; i++) append("job-1", line);
	const bytes = statSync(path).size;
	check("the log stays at or under the budget", bytes <= MAX_LOG_BYTES + 512, `size=${bytes}`);
	check("the truncation is stated in the file", readFileSync(path, "utf8").includes("log truncated"), "no marker");
	check("the record carries the truncation", store.get("job-1")?.logTruncated === true);
	// The point of the ring surviving truncation: output produced *after* the file stopped growing is
	// still reachable. A check that only asserts "some x lines" would pass on the stale file tail too.
	append("job-1", "NEWEST-AFTER-TRUNCATION\n");
	check("the in-memory tail shows output newer than the frozen file", store.tail("job-1", 1).join("") === "NEWEST-AFTER-TRUNCATION", JSON.stringify(store.tail("job-1", 3)));
	check("the file never received that output", !readFileSync(path, "utf8").includes("NEWEST-AFTER-TRUNCATION"));
	await store.kill("job-1");
	rmSync(root, { recursive: true, force: true });
}

// ---------------------------------------------------------------- 4g. concurrent kills do not queue

console.log("\n4g. a burst of kills overlaps instead of blocking the event loop");
{
	// Measured on session <session-id>: 11 jobs were running when their 120 s timers fired and the wake
	// said `timed out after 171s`. The extra 50.7 s was `spawnSync("taskkill")` — 1.1 s each here —
	// running one after another on the event loop. The same pattern hit `kill --force` reaping several
	// survivors of one command. Three jobs killed together must cost about one taskkill, not three.
	const root = mkdtempSync(join(tmpdir(), "jobkeeper-"));
	const store = new JobStore({ sessionId: () => "killburst", wake: () => {}, log: () => {} }, root);
	const ops = createJobkeeperOperations({ store, graceMs: 150 } as never);
	await Promise.all([
		ops.exec("sleep 30", process.cwd(), { onData: () => {} }),
		ops.exec("sleep 30", process.cwd(), { onData: () => {} }),
		ops.exec("sleep 30", process.cwd(), { onData: () => {} }),
	]);
	const live = store.running();
	check("three jobs are running", live.length === 3, `got ${live.length}`);
	// The defect was not total elapsed time — three serial 1.1 s taskkills still finish in ~3.3 s. It
	// was that `spawnSync` froze the event loop for a second at a time, so every other job's timer,
	// every wake and every tool result in the batch waited behind it. Measure the stall directly: a
	// 10 ms interval that never fires for ~1 s is the regression, whatever the total is.
	let worstStall = 0;
	let last = Date.now();
	const ticker = setInterval(() => {
		const now = Date.now();
		worstStall = Math.max(worstStall, now - last);
		last = now;
	}, 10);
	const started = Date.now();
	await Promise.all(live.map((job) => store.kill(job.id)));
	const elapsed = Date.now() - started;
	clearInterval(ticker);
	check("all three are gone", store.running().length === 0, `still ${store.running().length}`);
	check("the event loop is not frozen by a kill", worstStall < 500, `${worstStall}ms worst timer stall in ${elapsed}ms`);
	check("concurrent kills do not serialise", elapsed < 6_000, `${elapsed}ms for 3 kills`);
	rmSync(root, { recursive: true, force: true });
}

// ---------------------------------------------------------------- 4h. old logs are pruned

console.log("\n4h. session directories are pruned by age, never the current one");
{
	// Measured on this machine: 150 MB in 52 session directories, 148 MB of it one log from a
	// crash-looping REPL. Nothing ever deleted them: `clearFiles()` is deliberately a no-op because a
	// pointer names a log path, so the logs were kept forever with no upper bound.
	const root = mkdtempSync(join(tmpdir(), "jobkeeper-"));
	const day = 24 * 60 * 60 * 1000;
	const mk = (session: string, ageDays: number) => {
		mkdirSync(join(root, session), { recursive: true });
		writeFileSync(join(root, session, "job-1.log"), "x".repeat(1024));
		writeFileSync(
			join(root, session, "job-1.json"),
			JSON.stringify({ id: "job-1", command: "echo hi", startedAt: Date.now() - ageDays * day, state: "exited", exitCode: 0, delivered: true }),
		);
		const when = new Date(Date.now() - ageDays * day);
		utimesSync(join(root, session, "job-1.log"), when, when);
		utimesSync(join(root, session, "job-1.json"), when, when);
	};
	mk("ancient", 40);
	mk("stale", 20);
	mk("recent", 1);
	mk("current", 90);

	const store = new JobStore({ sessionId: () => "current", wake: () => {}, log: () => {} }, root);
	const pruned = store.pruneOldSessions();
	check("two old sessions are removed", pruned.sessions === 2, JSON.stringify(pruned));
	check("the bytes are reported", pruned.bytes >= 2048, JSON.stringify(pruned));
	check("a recent session survives", existsSync(join(root, "recent")));
	check("the current session survives however old it looks", existsSync(join(root, "current")));
	check("the old ones are gone", !existsSync(join(root, "ancient")) && !existsSync(join(root, "stale")));
	rmSync(root, { recursive: true, force: true });
}

// ---------------------------------------------------------------- 4i. a giant single-line output is bounded

console.log("\n4i. a giant single-line output cannot blow up the injected wake");
{
	// Session 01a297ad: `grep ... tools | head -20` matched a 23.6 MB minified JSON file with zero
	// newlines. The job log reached ~4 MiB, and jobkeeper injected the whole 4,234,157-character last
	// output as one `custom_message`; the next request failed with `prompt_too_long`
	// (100001 > 100000 tokens) and the session stuck. Bounding line count never bounded this line.
	const root = mkdtempSync(join(tmpdir(), "jobkeeper-"));
	const woke: string[] = [];
	const store = new JobStore(
		{
			sessionId: () => "giantline",
			wake: (_records, text) => {
				woke.push(text);
				return true;
			},
			log: () => {},
		},
		root,
	);
	const ops = createJobkeeperOperations({ store, graceMs: 200 } as never);
	await ops.exec("sleep 2", process.cwd(), { onData: () => {} });
	const append = (store as unknown as { appendLog: (id: string, text: string) => void }).appendLog.bind(store);
	const giant = `{"blob":"${"z".repeat(1_500_000)}"}`; // >1 MB, no newline at all
	append("job-1", giant);
	const logBytes = statSync(store.logPath("job-1")).size;
	check("a >1 MB single-line output stays within the log budget", logBytes <= MAX_LOG_BYTES + 512, `size=${logBytes}`);

	await store.kill("job-1");
	store.flushWakes();
	check("the completion wake was delivered once", woke.length === 1, `got ${woke.length}`);
	const text = woke[0] ?? "";
	check("the injected wake is bounded in characters", text.length <= MAX_WAKE_CHARS, `length=${text.length}`);
	check(
		"the injected wake is bounded in UTF-8 bytes",
		Buffer.byteLength(text, "utf8") <= MAX_WAKE_BYTES,
		`bytes=${Buffer.byteLength(text, "utf8")}`,
	);
	check("the injected wake has no giant line", !text.includes("z".repeat(10_000)), `length=${text.length}`);
	check("the injected wake says the line was truncated", /chars omitted|truncated/.test(text), text.slice(0, 300));
	check("the bounded last output is still present", text.includes("last output:"), text.slice(0, 300));

	const tailJoined = store.tail("job-1", 40).join("\n");
	check("jobs log tail is bounded in characters", tailJoined.length <= MAX_TAIL_CHARS, `length=${tailJoined.length}`);
	check("jobs log tail has no giant line", !tailJoined.includes("z".repeat(10_000)), `length=${tailJoined.length}`);

	// After a reload only the file is available: the backward reader must not load and return the
	// whole no-newline file just because it never finds enough line breaks.
	const reloaded = new JobStore({ sessionId: () => "giantline", wake: () => true, log: () => {} }, root);
	reloaded.reconcile();
	const fileTail = reloaded.tail("job-1", 40).join("\n");
	check("a file-only tail is bounded in characters", fileTail.length <= MAX_TAIL_CHARS, `length=${fileTail.length}`);
	check("a file-only tail has no giant line", !fileTail.includes("z".repeat(10_000)), `length=${fileTail.length}`);
	rmSync(root, { recursive: true, force: true });
}

// ---------------------------------------------------------------- 4j. pending jobs report OSC 7501 child records

console.log("\n4j. pending jobs emit OSC 7501 child records herdr-core can wait on");
{
	const record: JobRecord = {
		id: "job-7",
		command: "sleep 100 && echo hi",
		cwd: process.cwd(),
		startedAt: Date.now(),
		state: "running",
		exitCode: null,
		delivered: false,
		lines: 0,
	};
	check("status id uses the jobkeeper namespace", jobStatusId("job-7") === "jobkeeper/job-7");
	const working = formatJobStatusRecord(record);
	check(
		"working record carries id, state and app",
		working.startsWith("\x1b]7501;") &&
			working.includes("id=jobkeeper/job-7") &&
			working.includes("state=working") &&
			working.includes("app=pi"),
		working,
	);
	const msgField = working.match(/(?:^|:)msg=([^:\x1b]+)/)?.[1];
	const decoded = msgField ? Buffer.from(msgField, "base64").toString("utf8") : "";
	check("working message is base64 and readable", decoded.includes("job-7 running"), decoded);
	check(
		"clear names the child record",
		formatJobStatusClear("job-7") === "\x1b]7501;state=clear:id=jobkeeper/job-7\x1b\\",
		formatJobStatusClear("job-7"),
	);
	check(
		"namespace clear removes the jobkeeper group",
		formatJobStatusNamespaceClear() === "\x1b]7501;state=clear:id=jobkeeper\x1b\\",
		formatJobStatusNamespaceClear(),
	);

	const out: string[] = [];
	const reporter = new JobStatusReporter({ write: (text) => out.push(text) });
	reporter.working(record);
	const finished: JobRecord = { ...record, state: "exited", exitCode: 0, endedAt: Date.now() };
	reporter.wakePending([finished]);
	check("wake pending keeps the record working", out.length === 2 && out[1]!.includes("state=working"), out[1]);
	reporter.wakeLanded(["job-7"]);
	check(
		"wake landed clears the record once",
		out.length === 3 && out[2] === formatJobStatusClear("job-7"),
		out[2],
	);
	reporter.wakeLanded(["job-7"]);
	check("a second clear is a no-op", out.length === 3);
	reporter.working(record);
	reporter.resetNamespace();
	check(
		"reset clears the whole namespace",
		out.at(-1) === formatJobStatusNamespaceClear(),
		out.at(-1),
	);
	const disabled = new JobStatusReporter();
	disabled.working(record);
	check("disabled reporter is silent", !disabled.enabled);

	// The store callback fires when a command becomes a job, which is when the working record is due.
	const root = mkdtempSync(join(tmpdir(), "jobkeeper-"));
	const started: string[] = [];
	const store = new JobStore(
		{
			sessionId: () => "status",
			wake: () => true,
			log: () => {},
			onJobStarted: (job) => started.push(job.id),
		},
		root,
	);
	const ops = createJobkeeperOperations({ store, graceMs: 200 } as never);
	await ops.exec("sleep 2", process.cwd(), { onData: () => {} });
	check("onJobStarted fires at the handoff", started.length === 1 && started[0] === "job-1", JSON.stringify(started));
	await store.kill("job-1");
	rmSync(root, { recursive: true, force: true });
}

done("core");

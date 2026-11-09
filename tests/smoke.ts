/**
 * Smoke tests for the pieces that do not need a live pi session.
 *
 * Run: bun run tests/smoke.ts
 *
 * These cover the three things that were actually broken in the plugins this replaces:
 *   1. a leading sleep is recognised in every spelling (the `;` form was the incident)
 *   2. a long command becomes a job and the turn is released in ~grace, not at the end
 *   3. the exit code survives, and killing actually kills the tree on Windows
 */

import { detectPureWait, pureWaitRefusal, MIN_INTERCEPTED_SLEEP_SECONDS } from "../src/waitguard.ts";
import { createJobkeeperOperations, handoffText, shellReadablePath } from "../src/operations.ts";
import { JobStore } from "../src/jobstore.ts";
import { pidAlive } from "../src/kill.ts";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

let failures = 0;
const ok = (label: string) => console.log(`ok   ${label}`);
const fail = (label: string, detail?: string) => {
	failures++;
	console.log(`FAIL ${label}${detail ? `\n     ${detail}` : ""}`);
};
const check = (label: string, condition: boolean, detail?: string) => (condition ? ok(label) : fail(label, detail));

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
	check("refusal states the handoff", /end your turn/i.test(text));
}

// ---------------------------------------------------------------- 2. grace window

console.log("\n2. grace window releases the turn");
{
	const root = mkdtempSync(join(tmpdir(), "jobkeeper-"));
	const woke: string[] = [];
	const store = new JobStore(
		{
			sessionId: () => "test",
			wake: (_record, text) => woke.push(text),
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
	const win = ["C:", "Users", "willhuang", ".pi", "agent", "jobkeeper", "abc", "job-1.log"].join(BS);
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
}

// ---------------------------------------------------------------- 4. wake text

console.log("\n4. wake text");
{
	const root = mkdtempSync(join(tmpdir(), "jobkeeper-"));
	const woke: string[] = [];
	const store = new JobStore({ sessionId: () => "test3", wake: (_r, t) => woke.push(t), log: () => {} }, root);
	const ops = createJobkeeperOperations({ store, graceMs: 300 } as never);
	await ops.exec("sleep 3", process.cwd(), { onData: () => {} });
	await new Promise((r) => setTimeout(r, 3500));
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

console.log(failures === 0 ? "\nall checks pass" : `\n${failures} FAILED`);
process.exit(failures === 0 ? 0 : 1);

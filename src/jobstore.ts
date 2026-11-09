/**
 * Job bookkeeping: one record per background command, a log file next to it, and an outcome to
 * report exactly once.
 *
 * Two design points that are easy to get wrong and expensive to get wrong:
 *
 * 1. A completion is sent with `deliverAs: "steer"`, never `"followUp"`.
 *    pi drains a follow-up only after the whole agent loop ends, so a job that finished 90 s into a
 *    run was announced 148 s late (measured, session 01a1aecd: m6 ended 03:09:25, its message
 *    arrived 03:11:54). A steer is drained at the next tool step of the same run, and once the
 *    model has settled it starts a turn by itself.
 *
 * 2. A finished job is reported once. `delivered` is persisted before the message is sent, so a
 *    reload between the two cannot double-report. Over-reporting is not a cosmetic problem: every
 *    extra wake is a full run paying for the system prompt and the whole transcript.
 */

import { appendFileSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { ChildProcess } from "node:child_process";
import { killTree, type KillOutcome, type KillVerdict } from "./kill.ts";
import { shellReadablePath } from "./operations.ts";

/** Where jobs live. Deliberately not `~/.pi/jobs` — `pi-jobs` (npm) uses that path for its own
 * marker-file protocol, and the two would fight over the same directory. */
export function defaultRoot(home = homedir()): string {
	return join(home, ".pi", "agent", "jobkeeper");
}

export type JobState = "running" | "exited" | "timeout" | "killed" | "aborted";

export interface JobRecord {
	id: string;
	command: string;
	cwd: string;
	startedAt: number;
	state: JobState;
	exitCode: number | null;
	/** Set when the kill could not be verified. */
	killVerdict?: KillVerdict;
	/** True once the outcome has been handed to pi. Persisted so a reload cannot re-report. */
	delivered: boolean;
	/** Set when the tool's `timeout` expired rather than the command finishing. */
	timedOut?: boolean;
	/** A kill is in flight; the child's own exit handler must not report it as a natural exit. */
	killing?: boolean;
	/** Line count, for the pointer text. */
	lines: number;
}

export interface AdoptInput {
	command: string;
	cwd: string;
	child: ChildProcess;
	startedAt: number;
	/** Called with each chunk while the job runs, so the UI can stream if it wants to. */
	onData?: (data: Buffer) => void;
	/**
	 * The tool call's own `timeout`, in ms. Applies to the job after the handoff just as it would
	 * have applied to the foreground call: a model that said "at most 2 s" meant it.
	 */
	timeoutMs?: number;
}

export interface StoreDeps {
	/** Sends the completion to the model. Must use `deliverAs: "steer"`. */
	wake(record: JobRecord, text: string): void;
	/** Session id, so two sessions do not share a job namespace. */
	sessionId(): string;
	/** Kill every job still running. Called on session shutdown. */
	log?(message: string): void;
}

/** Bounded so a runaway command cannot fill the disk or the transcript. */
const MAX_LOG_BYTES = 4 * 1024 * 1024;
const MAX_LINES = 2_000;

export class JobStore {
	private readonly jobs = new Map<string, JobRecord>();
	private readonly children = new Map<string, ChildProcess>();
	private readonly lines = new Map<string, string[]>();
	/** Per-job timeout timers, cleared when the job ends. */
	private readonly timeouts = new Map<string, NodeJS.Timeout>();
	private readonly deps: StoreDeps;
	private readonly root: string;
	private nextId = 1;

	constructor(deps: StoreDeps, root = defaultRoot()) {
		this.deps = deps;
		this.root = root;
	}

	/** Directory for the current session, created on demand. */
	private dir(): string {
		const path = join(this.root, this.deps.sessionId());
		mkdirSync(path, { recursive: true });
		return path;
	}

	logPath(id: string): string {
		return join(this.dir(), `${id}.log`);
	}

	private recordPath(id: string): string {
		return join(this.dir(), `${id}.json`);
	}

	/** Re-home a running child as a job and start reporting on it. */
	adopt(input: AdoptInput): JobRecord {
		const id = `job-${this.nextId++}`;
		const record: JobRecord = {
			id,
			command: input.command,
			cwd: input.cwd,
			startedAt: input.startedAt,
			state: "running",
			exitCode: null,
			delivered: false,
			lines: 0,
		};
		this.jobs.set(id, record);
		this.children.set(id, input.child);
		this.lines.set(id, []);
		// Create the log now, empty. The pointer we are about to return names this path, and a model
		// that reads it immediately must not get ENOENT: measured in RPC mode, the model did exactly
		// that and saw `cat: ...: No such file or directory` before the command produced any output.
		try {
			writeFileSync(this.logPath(id), "");
		} catch {
			// The log is best effort; a full disk must not break the job.
		}
		this.persist(record);

		const capture = (chunk: Buffer) => {
			input.onData?.(chunk);
			this.appendLog(id, chunk.toString("utf8"));
		};
		// Re-attach: `operations.ts` detaches its own listeners by replacing them here, so the log
		// starts at the handoff boundary and the model's pointer text is not duplicated into it.
		input.child.stdout?.removeAllListeners("data");
		input.child.stderr?.removeAllListeners("data");
		input.child.stdout?.on("data", capture);
		input.child.stderr?.on("data", capture);

		input.child.once("close", (code, signal) => {
			// A kill in progress owns the outcome: this callback would otherwise report "exited 1"
			// for a job that was just stopped on purpose.
			if (record.killing) return;
			const exitCode = code ?? (signal ? 128 : 1);
			this.finish(id, "exited", exitCode);
		});
		input.child.once("error", () => this.finish(id, "exited", 1));

		// The tool's timeout carries into the job. It is measured from the command's own start, not
		// from the handoff, because the grace period was already spent out of that budget.
		if (input.timeoutMs && input.timeoutMs > 0) {
			const remaining = Math.max(0, input.timeoutMs - (Date.now() - input.startedAt));
			const timer = setTimeout(() => {
				if (record.state !== "running") return;
				record.timedOut = true;
				void this.kill(id, "timeout");
			}, remaining);
			// Unref'd: a pending job timeout must not keep the process alive.
			timer.unref?.();
			this.timeouts.set(id, timer);
		}

		return record;
	}

	/** Append to the job's log and remember the last lines for a later pointer. */
	private appendLog(id: string, text: string): void {
		const record = this.jobs.get(id);
		if (!record) return;
		try {
			appendFileSync(this.logPath(id), text);
		} catch {
			// The log is best effort; a full disk must not break the job.
		}
		const kept = this.lines.get(id) ?? [];
		for (const line of text.split("\n")) if (line) kept.push(line);
		if (kept.length > MAX_LINES) kept.splice(0, kept.length - MAX_LINES);
		this.lines.set(id, kept);
		record.lines = kept.length;
	}

	/** Mark a job terminal and wake the model exactly once. */
	private finish(id: string, state: JobState, exitCode: number | null): void {
		const record = this.jobs.get(id);
		if (!record || record.state !== "running") return;
		record.state = state;
		record.exitCode = exitCode;
		this.children.delete(id);
		const timer = this.timeouts.get(id);
		if (timer) {
			clearTimeout(timer);
			this.timeouts.delete(id);
		}
		this.persist(record);
		if (record.delivered) return;
		record.delivered = true;
		this.persist(record);
		this.deps.wake(record, this.wakeText(record));
	}

	/**
	 * The wake. A pointer, not a summary: the model reads the log if it needs the detail.
	 *
	 * A clean exit is news, not a summons, so it says so — otherwise every finished job invites a
	 * written reply and a batch of test runs drags a full report out of an idle model.
	 */
	wakeText(record: JobRecord): string {
		const seconds = Math.round((Date.now() - record.startedAt) / 1000);
		const state =
			record.state === "exited"
				? record.exitCode === 0
					? `exited 0 after ${seconds}s`
					: `exited ${record.exitCode} after ${seconds}s`
				: record.state === "timeout"
					? `timed out after ${seconds}s and was killed`
					: `${record.state} after ${seconds}s`;
		const killNote = record.killVerdict === "unverified" ? " (kill unverified: Windows cannot see a re-parented child)" : "";
		const tail = this.lines.get(record.id)?.slice(-12) ?? [];
		const body = tail.length ? `\nlast output:\n${tail.map((line) => `  ${line}`).join("\n")}` : "";
		const needsWork = record.state !== "exited" || record.exitCode !== 0;
		const closing = needsWork
			? `Look at ${record.id} before replying. Nothing else here needs a response.`
			: "No reply needed — nothing here changes what you were doing. Do not summarise this wake.";
		return [
			`[${record.id}] ${state}${killNote}`,
			`command: ${record.command.replace(/\s+/g, " ").slice(0, 160)}`,
			`log: ${shellReadablePath(this.logPath(record.id))}${body}`,
			closing,
		].join("\n");
	}

	/** Stop one job. Used by the model, by the timeout, and by shutdown. */
	async kill(id: string, reason: "killed" | "timeout" = "killed"): Promise<KillOutcome> {
		const child = this.children.get(id);
		const record = this.jobs.get(id);
		if (!record) return { verdict: "unconfirmed", detail: `no job ${id}` };
		if (record.state !== "running") return { verdict: "confirmed", detail: `${id} already ${record.state}` };
		if (!child) return { verdict: "unconfirmed", detail: `no handle for ${id}` };

		// `killTree` waits out a grace period. During it the child's own `close` handler fires and
		// would record "exited 1" — a lie, because this job is being killed on purpose. `killing`
		// makes that handler stand down so the outcome below is the one reported.
		record.killing = true;
		const outcome = await killTree(child, "SIGTERM");
		record.killVerdict = outcome.verdict;
		this.finish(id, reason, null);
		return outcome;
	}

	/** Everything still running, for `jobs list` and for the sleep guard. */
	running(): JobRecord[] {
		return [...this.jobs.values()].filter((job) => job.state === "running");
	}

	/**
	 * The last `count` lines of a job's log, read from disk.
	 *
	 * Read from the file rather than the in-memory ring: after a reload the ring is empty but the
	 * log is still the evidence, and that is exactly when a model is most likely to ask.
	 */
	tail(id: string, count = 40): string[] {
		const record = this.jobs.get(id);
		if (!record) return [];
		try {
			const text = readFileSync(this.logPath(id), "utf8");
			const lines = text.split(/\r?\n/).filter((line) => line.length > 0);
			return lines.slice(-Math.max(1, count));
		} catch {
			return [];
		}
	}

	/** One line per job, for the `jobs` tool's list action. */
	listText(): string {
		const jobs = this.all();
		if (jobs.length === 0) return "No jobs this session.";
		return jobs
			.map((job) => {
				const seconds = Math.round((Date.now() - job.startedAt) / 1000);
				const state =
					job.state === "running"
						? `running ${seconds}s`
						: job.state === "exited"
							? `exited ${job.exitCode} after ${seconds}s`
							: `${job.state} after ${seconds}s`;
				return `${job.id}  ${state}  ${job.command.replace(/\s+/g, " ").slice(0, 70)}`;
			})
			.join("\n");
	}

	all(): JobRecord[] {
		return [...this.jobs.values()];
	}

	get(id: string): JobRecord | undefined {
		return this.jobs.get(id);
	}

	/** Kill every running job. A session shutdown must not leave work writing to a repo. */
	async shutdown(): Promise<void> {
		for (const id of [...this.children.keys()]) {
			try {
				await this.kill(id);
			} catch (error) {
				this.deps.log?.(`could not stop ${id} at shutdown: ${(error as Error).message}`);
			}
		}
	}

	/** Write the sidecar so a later session can adopt what is still running. */
	private persist(record: JobRecord): void {
		try {
			const path = this.recordPath(record.id);
			const tmp = `${path}.tmp`;
			writeFileSync(tmp, JSON.stringify(record, null, 2));
			renameSync(tmp, path);
		} catch (error) {
			this.deps.log?.(`could not persist ${record.id}: ${(error as Error).message}`);
		}
	}

	/**
	 * Read sidecars from a previous session with the same id and forget the ones that are gone.
	 *
	 * Only reporting is restored: a job adopted this way has no ChildProcess, so it cannot be
	 * signalled and its exit code is unknown. That is stated in the wake rather than papered over.
	 */
	reconcile(): void {
		let entries: string[];
		try {
			entries = readdirSync(this.dir());
		} catch {
			return;
		}
		for (const entry of entries) {
			if (!entry.endsWith(".json")) continue;
			try {
				const record = JSON.parse(readFileSync(join(this.dir(), entry), "utf8")) as JobRecord;
				if (record.state === "running") {
					// The process outlived a reload but this session has no handle for it. Report it
					// as unverified rather than pretend to know whether it finished.
					record.state = "aborted";
					record.killVerdict = "unverified";
					if (!record.delivered) {
						record.delivered = true;
						this.persist(record);
						this.deps.wake(record, `[${record.id}] was running when the session reloaded; it is no longer supervised.\nlog: ${this.logPath(record.id)}\nCheck the log before replying.`);
					}
				}
				const id = Number(record.id.replace(/^job-/, ""));
				if (Number.isInteger(id) && id >= this.nextId) this.nextId = id + 1;
			} catch {
				// A corrupt sidecar is not worth failing a session over.
			}
		}
	}

	/** Remove this session's job files, keeping the logs.
	 *
	 * The pointer the model was given names a log path, and it may read that path after the session
	 * has ended. Deleting the logs at shutdown turns a valid pointer into a broken one.
	 */
	clearFiles(): void {
		// Intentionally does nothing to the log files. Sidecars are rewritten on the next start by
		// `reconcile()`; the logs are the evidence and are left for the user to remove.
	}
}

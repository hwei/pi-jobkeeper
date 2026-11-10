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

import {
	appendFileSync,
	closeSync,
	mkdirSync,
	openSync,
	readFileSync,
	readSync,
	readdirSync,
	renameSync,
	statSync,
	writeFileSync,
} from "node:fs";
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
	/**
	 * When the job reached a terminal state.
	 *
	 * Absent on records written before this field existed. `listText` uses it to report how long the
	 * command ran, which is not the same thing as `Date.now() - startedAt` — that number keeps growing
	 * after the job is over, so a job that finished 30 minutes ago read as "exited 0 after 1800s".
	 */
	endedAt?: number;
	/** Set once the log file hit its byte budget and stopped accepting output. */
	logTruncated?: boolean;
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
	/**
	 * Output the command produced *before* the handoff, already streamed to the tool result.
	 *
	 * The pointer says `Full output: <log>`, so the file it names has to contain the whole run, not
	 * just the part after the grace window. Measured before this existed: `echo HEAD-1; sleep 5;
	 * echo TAIL-3` left a log containing `TAIL-3` only, and a test suite that printed its failure
	 * stack inside the first four seconds left an empty log to diagnose it from.
	 */
	initialOutput?: string;
}

export interface StoreDeps {
	/** Sends the completion to the model. Must use `deliverAs: "steer"`. */
	wake(record: JobRecord, text: string): void;
	/** Session id, so two sessions do not share a job namespace. */
	sessionId(): string;
	/** Kill every job still running. Called on session shutdown. */
	log?(message: string): void;
}

/**
 * How long a job ran, for `jobs list`.
 *
 * Two ways this line used to lie, both measured on this machine:
 *
 *   - `Date.now() - startedAt` was used for terminal jobs too, so a job that ended 30 minutes ago
 *     still read `exited 0 after 1800s` and the number grew with every call.
 *   - Falling back to `startedAt` when `endedAt` is unknown made that `after 0s`, which is the same
 *     lie pointing the other way. Sidecars written before `endedAt` existed are exactly this case,
 *     and there were 37 of them: every past job claimed to have taken no time at all.
 *
 * A running job's elapsed time is honest because it is still growing. A finished job whose end is
 * unknown says so instead of inventing a number.
 */
export function describeDuration(job: JobRecord): string {
	if (job.state === "running") {
		return `running ${Math.max(0, Math.round((Date.now() - job.startedAt) / 1000))}s`;
	}
	const label = job.state === "exited" ? `exited ${job.exitCode}` : job.state;
	if (job.endedAt === undefined) return `${label} (duration unknown)`;
	const seconds = Math.max(0, Math.round((job.endedAt - job.startedAt) / 1000));
	return `${label} after ${seconds}s`;
}

/**
 * Bounded so a runaway command cannot fill the disk.
 *
 * This used to be a comment on an unused constant: `appendFileSync` was unconditional, and a
 * crash-looping Python REPL wrote 148 MB of nine repeated traceback lines into one job log before
 * anyone noticed. The budget is enforced in `appendLog` now — once it is hit the file gets one
 * truncation marker and stops growing, while the in-memory ring keeps collecting the newest lines
 * so wakes and `jobs log` still show what just happened.
 */
export const MAX_LOG_BYTES = 4 * 1024 * 1024;
const MAX_LINES = 2_000;
/** How much of the end of a log `tail` reads. Bounds the read, not just the result. */
const TAIL_READ_BYTES = 256 * 1024;

export class JobStore {
	private readonly jobs = new Map<string, JobRecord>();
	private readonly children = new Map<string, ChildProcess>();
	private readonly lines = new Map<string, string[]>();
	/** Bytes written to each log, so the budget is a running total instead of a stat per chunk. */
	private readonly logBytes = new Map<string, number>();
	/** The trailing partial line of each log, so the ring holds complete lines only. */
	private readonly pending = new Map<string, string>();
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
		this.pending.set(id, "");
		// Create the log now, empty. The pointer we are about to return names this path, and a model
		// that reads it immediately must not get ENOENT: measured in RPC mode, the model did exactly
		// that and saw `cat: ...: No such file or directory` before the command produced any output.
		try {
			writeFileSync(this.logPath(id), "");
		} catch {
			// The log is best effort; a full disk must not break the job.
		}
		this.logBytes.set(id, 0);
		// Seed what the command printed before the handoff. The pointer promises "full output", and a
		// command that diagnoses itself and *then* hangs puts that diagnosis in exactly this window.
		if (input.initialOutput) this.appendLog(id, input.initialOutput);
		this.persist(record);

		const capture = (chunk: Buffer) => {
			input.onData?.(chunk);
			this.appendLog(id, chunk.toString("utf8"));
		};
		// Re-attach with our own capture. The old listeners are replaced rather than added to so the
		// handoff pointer text (which goes through `options.onData` directly) is not written into the
		// log a second time; the command's own earlier output was already seeded above.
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

	/**
	 * The newest output this process has seen, complete lines plus any trailing partial line.
	 *
	 * The file is not consulted: after truncation its tail is the oldest surviving output, and an
	 * output that never emitted a newline lives only in `pending`.
	 */
	private snapshot(id: string): string[] {
		const ring = this.lines.get(id) ?? [];
		const fragment = this.pending.get(id) ?? "";
		return fragment.length > 0 ? [...ring, fragment] : [...ring];
	}

	/** Append to the job's log, and keep the last lines in memory for a later pointer. */
	private appendLog(id: string, text: string): void {
		const record = this.jobs.get(id);
		if (!record) return;

		// The file stops at the byte budget; the in-memory ring keeps going. A runaway command must
		// not fill the disk, but the wake still has to be able to show its newest output.
		const written = this.logBytes.get(id) ?? 0;
		if (written < MAX_LOG_BYTES) {
			const room = MAX_LOG_BYTES - written;
			const chunk = Buffer.from(text, "utf8");
			const slice = chunk.length <= room ? chunk : chunk.subarray(0, room);
			try {
				appendFileSync(this.logPath(id), slice);
			} catch {
				// The log is best effort; a full disk must not break the job.
			}
			this.logBytes.set(id, written + slice.length);
		}
		// Mark once, whichever way the budget was reached: a chunk that overshot it (cut to fit) and
		// a chunk that landed exactly on it both end the file without explanation otherwise.
		if ((this.logBytes.get(id) ?? 0) >= MAX_LOG_BYTES && !record.logTruncated) {
			try {
				appendFileSync(
					this.logPath(id),
					`\n[log truncated at ${Math.round(MAX_LOG_BYTES / (1024 * 1024))} MB; later output is in the in-memory tail and in the tool transcript only]\n`,
				);
			} catch {
				// The log is best effort.
			}
			record.logTruncated = true;
			this.persist(record);
		}

		// Split on newlines but keep the trailing fragment: a chunk boundary is not a line boundary,
		// and a progress log written one character at a time was previously stored as one line per
		// character.
		const combined = `${this.pending.get(id) ?? ""}${text}`;
		const parts = combined.split("\n");
		this.pending.set(id, parts.pop() ?? "");
		const kept = this.lines.get(id) ?? [];
		for (const line of parts) if (line.length > 0) kept.push(line);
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
		record.endedAt = Date.now();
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
		const truncNote = record.logTruncated ? "\n(log truncated at the size budget; newer output is in the tail below and in the tool transcript)" : "";
		const tail = this.snapshot(record.id).slice(-12);
		const body = tail.length ? `\nlast output:\n${tail.map((line) => `  ${line}`).join("\n")}` : "";
		const needsWork = record.state !== "exited" || record.exitCode !== 0;
		const closing = needsWork
			? `Look at ${record.id} before replying. Nothing else here needs a response.`
			: "No reply needed — nothing here changes what you were doing. Do not summarise this wake.";
		return [
			`[${record.id}] ${state}${killNote}`,
			`command: ${record.command.replace(/\s+/g, " ").slice(0, 160)}`,
			`log: ${shellReadablePath(this.logPath(record.id))}${truncNote}${body}`,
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
	 * The last `count` lines of a job's output.
	 *
	 * Prefers the in-memory ring, falls back to the file. Both matter:
	 *
	 *   - The file is the durable evidence and it is all there is after a reload, which is exactly
	 *     when a model is most likely to ask.
	 *   - Once the file hits its byte budget it stops at a truncation marker, so the file's tail is
	 *     the *oldest* surviving output while the ring still holds the newest. Reading the file in
	 *     that state answers the wrong question.
	 *
	 * The fallback reads backwards from the end in `TAIL_READ_BYTES` windows instead of loading the
	 * whole file. The previous version read the entire log and split it to return 40 lines, which is
	 * fine until a crash-looping command leaves a 148 MB file behind — then one `jobs log` call cost
	 * a full read plus a full split inside the extension host.
	 */
	tail(id: string, count = 40): string[] {
		const record = this.jobs.get(id);
		if (!record) return [];
		const wanted = Math.max(1, count);
		// The live ring wins when it has anything: once the file hits its byte budget it stops at the
		// truncation marker, so reading the file would answer with the *oldest* surviving output while
		// the ring holds the newest. In-process the ring and the file agree until that point, so
		// preferring the ring costs nothing; after a reload the ring is empty and the file answers.
		const ring = this.lines.get(id) ?? [];
		if (ring.length > 0 || (this.pending.get(id) ?? "").length > 0) {
			return this.snapshot(id).slice(-wanted);
		}
		try {
			const path = this.logPath(id);
			const size = statSync(path).size;
			if (size === 0) return [];
			const handle = openSync(path, "r");
			try {
				let end = size;
				let text = "";
				while (end > 0) {
					const start = Math.max(0, end - TAIL_READ_BYTES);
					const buffer = Buffer.allocUnsafe(end - start);
					readSync(handle, buffer, 0, buffer.length, start);
					text = buffer.toString("utf8") + text;
					// A newline inside the window means we have at least `wanted` line breaks.
					if (text.split(/\r?\n/).length - 1 >= wanted + 1 || start === 0) break;
					end = start;
				}
				const lines = text.split(/\r?\n/).map((line) => line.replace(/\r$/, "")).filter((line) => line.length > 0);
				return lines.slice(-wanted);
			} finally {
				closeSync(handle);
			}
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
				const truncated = job.logTruncated ? " [log truncated]" : "";
				return `${job.id}  ${describeDuration(job)}${truncated}  ${job.command.replace(/\s+/g, " ").slice(0, 70)}`;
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
	 * Load sidecars from this session so a reload does not lose the job history.
	 *
	 * Two things happen here, and the first one was missing: the record is registered in the map,
	 * and only then is an unsupervised job reported.
	 *
	 * Before that, `reconcile()` wrote the wake and dropped the record. A model that responded to
	 * "check the log before replying" found `jobs list` saying `No jobs this session` and `jobs log`
	 * throwing `No job job-1`. Every finished job from the previous run was silently forgotten too,
	 * so the transcript kept pointers that nothing could resolve. Only reporting was ever restored,
	 * and even that could not be followed up on.
	 *
	 * A job that is still `running` in its sidecar has no ChildProcess in this process. It is
	 * re-registered as `aborted`/`unverified` so it reads honestly, and reported once if it never was.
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
				if (!record?.id) continue;
				if (record.state === "running") {
					// The process outlived a reload but this session has no handle for it. Report it
					// as unverified rather than pretend to know whether it finished.
					record.state = "aborted";
					record.killVerdict = "unverified";
					record.endedAt ??= Date.now();
					if (!record.delivered) {
						record.delivered = true;
						this.persist(record);
						this.deps.wake(
							record,
							`[${record.id}] was running when the session reloaded; it is no longer supervised.\n` +
								`log: ${shellReadablePath(this.logPath(record.id))}\nCheck the log with \`jobs log ${record.id}\` before replying.`,
						);
					}
				}
				// Registered either way: this is what makes the pointer in the wake resolvable.
				this.jobs.set(record.id, record);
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

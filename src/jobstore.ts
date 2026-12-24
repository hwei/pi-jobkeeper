/**
 * Job bookkeeping: one record per background command, a log file next to it, and an outcome to
 * report exactly once.
 *
 * Two design points that are easy to get wrong and expensive to get wrong:
 *
 * 1. A completion is sent with `deliverAs: "steer"`, never `"followUp"`.
 *    pi drains a follow-up only after the whole agent loop ends, so a job that finished 90 s into a
 *    run was announced 148 s late (measured, session <session-id>: m6 ended 03:09:25, its message
 *    arrived 03:11:54). A steer is drained at the next tool step of the same run, and once the
 *    model has settled it starts a turn by itself.
 *
 * 2. A finished job is reported once. `delivered` is persisted before the message is sent, so a
 *    reload between the two cannot double-report. Over-reporting is not a cosmetic problem: every
 *    extra wake is a full run paying for the system prompt and the whole transcript.
 *
 *    That ordering is now kept at *delivery* rather than at the job's exit, because completions sit
 *    in a coalesce window before they are sent. Marking at exit would lose a job for good if the
 *    process died inside the window; `reconcile()` picks up a terminal record whose `delivered` is
 *    still false and says so.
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
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { ChildProcess } from "node:child_process";
import { killTree, type KillOutcome, type KillVerdict } from "./kill.ts";
import { shellReadablePath } from "./operations.ts";
import { mayHaveDetached, scanSurvivors, killSurvivors, type ProcessSurvivor } from "./survivors.ts";

export type { ProcessSurvivor };

/** Where jobs live. Deliberately not `~/.pi/jobs` — `pi-jobs` (npm) uses that path for its own
 * marker-file protocol, and the two would fight over the same directory. */
export function defaultRoot(home = homedir()): string {
	return join(home, ".pi", "agent", "jobkeeper");
}

/** How long a session's job logs are kept after its last write. */
export const RETENTION_DAYS = 14;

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
	/**
	 * The call's own `timeout` in ms, kept for attribution.
	 *
	 * Measured: `timed out after 121s and was killed` was read twice by the model as "the command
	 * itself failed". The number it needed — that this was the injected 120 s default, not the
	 * command — was nowhere in the message.
	 */
	timeoutMs?: number;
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
	/**
	 * Processes still alive after the job was declared finished.
	 *
	 * Measured on a 220-job session: `(nohup python Tools/device_debug/serve_overlay.py … &)` jobs
	 * exited 0 and left the server holding :8766, and the one job that did time out left it too. The
	 * model then spent a manual `Get-NetTCPConnection` + `Stop-Process` hunt per round, five PIDs
	 * deep. `unverified` was honest but not actionable; this is.
	 */
	survivors?: ProcessSurvivor[];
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

export interface WakeDelivery {
	records: readonly JobRecord[];
	text: string;
}

export interface StoreDeps {
	/**
	 * Sends one or more completions to the model. Must use `deliverAs: "steer"`.
	 *
	 * Takes a batch because completions arrive in bursts: a build, an `adb screencap` and a PIL
	 * check routinely finish inside the same second, and each separate steer costs a tool-step
	 * boundary. Measured on a 220-job session: 221 wakes for 220 jobs, and 3 in a row on the same
	 * second was common.
	 *
	 * Returns whether the message was actually handed to pi. One call is one message, however many
	 * jobs it names, so the store's in-flight counter advances by one per `true` — not by the batch
	 * size. A `false` means nothing was queued (shut down, no context) and must not leave the counter
	 * claiming a wake is coming that never will.
	 */
	wake(records: readonly JobRecord[], text: string): boolean;
	/** Session id, so two sessions do not share a job namespace. */
	sessionId(): string;
	/** Kill every job still running. Called on session shutdown. */
	log?(message: string): void;
	/** A command became a background job (after the grace handoff). */
	onJobStarted?(record: JobRecord): void;
	/** A completion batch was handed directly to an active `jobs wait` caller instead of `wake()`. */
	onWakeClaimed?(records: readonly JobRecord[]): void;
	/** Workspace-wide forward declaration comment for the test seam. */
}

/** Extra store options. Mostly a test seam for the coalesce window. */
export interface StoreOptions {
	/** How long a burst of completions is held so it becomes one wake. Default 1.5 s. */
	coalesceMs?: number;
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

/** `1234 (serve_overlay.py --port 8766), 5678 (…)`, safe to put in front of a model. */
/**
 * One line naming what survived, for a tool result. Keeps the pid and the command line, because a
 * human/model deciding whether to kill it needs to know *what* it is. Short enough to be cheap.
 */
export function describeSurvivors(survivors: readonly ProcessSurvivor[]): string {
	return survivors
		.map((p) =>
			p.port !== undefined
				? `${p.pid} (on :${p.port})`
				: `${p.pid} (${p.command.replace(/\s+/g, " ").slice(0, 80)})`,
		)
		.join(", ");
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

/**
 * Hard bounds on anything kept in memory or injected into the transcript.
 *
 * A job that grepped a 23.6 MB minified JSON file produced a single 4,234,157-character line with
 * no newline at all. The wake injected that line verbatim as a `custom_message`, the next model
 * request was rejected with `prompt_too_long` (100001 > 100000 tokens), and the session was stuck.
 * Line count alone (`MAX_LINES`) never bounded a line that had no line breaks, so the ring, the
 * pending fragment, `jobs log`, and the wake itself all need a character budget too.
 */
export const MAX_LINE_CHARS = 1_000;
/** Total characters returned by `tail` and shown as `last output:` in a wake. */
export const MAX_TAIL_CHARS = 8_000;
/** One injected jobkeeper message, across all jobs it names. */
export const MAX_WAKE_CHARS = 8_000;
export const MAX_WAKE_BYTES = 16 * 1024;

/**
 * Bound one displayed line by characters, keeping its head and tail so both the start and the
 * newest end of a giant single-line output remain visible. The marker states how much was dropped.
 */
export function boundLine(line: string, maxChars: number = MAX_LINE_CHARS): string {
	if (line.length <= maxChars) return line;
	if (maxChars <= 16) return line.slice(0, Math.max(0, maxChars));
	let keep = Math.max(0, maxChars - 32);
	for (let i = 0; i < 4; i++) {
		const marker = ` … [${line.length - keep} chars omitted] … `;
		if (keep + marker.length <= maxChars) break;
		keep = maxChars - marker.length;
	}
	keep = Math.max(0, Math.min(keep, maxChars));
	const headLen = Math.ceil(keep * 0.6);
	const tailLen = Math.max(0, keep - headLen);
	const omitted = Math.max(0, line.length - headLen - tailLen);
	const marker = ` … [${omitted} chars omitted] … `;
	const result = line.slice(0, headLen) + marker + (tailLen > 0 ? line.slice(-tailLen) : "");
	return result.length <= maxChars ? result : result.slice(0, maxChars);
}

/** Keep the newest lines that fit in a total character budget, bounding each line first. */
function fitTail(lines: readonly string[], maxChars: number = MAX_TAIL_CHARS): string[] {
	if (lines.length === 0) return [];
	const out: string[] = [];
	let total = 0;
	for (let i = lines.length - 1; i >= 0; i--) {
		const bounded = boundLine(lines[i]!, MAX_LINE_CHARS);
		const cost = bounded.length + (out.length > 0 ? 1 : 0);
		if (total + cost > maxChars) {
			if (out.length === 0) return [boundLine(bounded, maxChars)];
			break;
		}
		out.push(bounded);
		total += cost;
	}
	return out.reverse();
}

/** Clamp arbitrary text by both characters and UTF-8 bytes, appending a note when cut. */
export function clampText(text: string, maxChars: number, maxBytes: number): string {
	if (text.length <= maxChars && Buffer.byteLength(text, "utf8") <= maxBytes) return text;
	const note = "\n… [jobkeeper wake truncated to stay within the context budget; read the job log for the rest]";
	const noteBytes = Buffer.byteLength(note, "utf8");
	const charBudget = Math.max(0, maxChars - note.length);
	const byteBudget = Math.max(0, maxBytes - noteBytes);
	let out = "";
	let bytes = 0;
	for (const ch of text) {
		if (out.length + ch.length > charBudget) break;
		const size = Buffer.byteLength(ch, "utf8");
		if (bytes + size > byteBudget) break;
		out += ch;
		bytes += size;
	}
	const result = out + note;
	return result.length <= maxChars && Buffer.byteLength(result, "utf8") <= maxBytes
		? result
		: result.slice(0, Math.max(0, maxChars));
}

/** One completion/reconcile message must never be able to blow up the model context. */
export function clampWakeText(text: string): string {
	return clampText(text, MAX_WAKE_CHARS, MAX_WAKE_BYTES);
}

/**
 * How long finished jobs are held so a burst becomes one wake.
 *
 * Long enough to catch the common `build && push && screencap` triple (measured gaps of a few
 * hundred ms), short enough that a lone finishing job is still announced promptly — the single-job
 * case is the p50, at 18.4 s of work, so 1.5 s of extra latency is noise against it.
 */
export const WAKE_COALESCE_MS = 1_500;

/** Default number of finished jobs `jobs list` shows before folding the rest. */
export const DEFAULT_LIST_LIMIT = 30;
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
	/** Characters dropped from the front of the partial line because it grew without a newline. */
	private readonly pendingOmitted = new Map<string, number>();
	/** Per-job timeout timers, cleared when the job ends. */
	private readonly timeouts = new Map<string, NodeJS.Timeout>();
	/** Finished jobs whose wake has not been delivered yet, so a burst becomes one message. */
	private pendingWakes: JobRecord[] = [];
	private wakeTimer: NodeJS.Timeout | undefined;
	/**
	 * Wakes handed to pi whose message has not entered the transcript yet.
	 *
	 * `deps.wake` returns as soon as pi has queued the steer; the message is drained after the
	 * current assistant turn finishes its tool calls. In that gap `pendingWakes` is already empty and
	 * `running()` is already empty, so `jobs wait` used to answer "nothing will wake you except the
	 * user" — and a wake arrived 3 ms later. Measured on session <session-id>: 30 of 73 waits, and 59 of
	 * 223 across the post-`jobs wait` sessions. The model then decided whether to end the turn while
	 * holding a false statement.
	 *
	 * The caller tells the store when the message lands (`markWakeLanded`), because only it can see
	 * `message_start`. Counting up without a matching count-down would lie in the other direction.
	 */
	private wakesInFlight = 0;
	/**
	 * Orphan scans still running. A wake waits for them: the first thing the model does with a
	 * "job finished" is ask whether the thing it started is still holding a port.
	 */
	private scansInFlight = 0;
	/** Active `jobs wait` callers that claim the next flushed completion batch directly. */
	private readonly waiters = new Set<(delivery: WakeDelivery) => void>();
	private readonly deps: StoreDeps;
	private readonly root: string;
	private readonly coalesceMs: number;
	private nextId = 1;

	constructor(deps: StoreDeps, root = defaultRoot(), options: StoreOptions = {}) {
		this.deps = deps;
		this.root = root;
		this.coalesceMs = options.coalesceMs ?? WAKE_COALESCE_MS;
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
			...(input.timeoutMs && input.timeoutMs > 0 ? { timeoutMs: input.timeoutMs } : {}),
		};
		this.jobs.set(id, record);
		this.children.set(id, input.child);
		this.lines.set(id, []);
		this.pending.set(id, "");
		this.pendingOmitted.set(id, 0);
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
		this.deps.onJobStarted?.(record);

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
		const fragment = this.pendingDisplay(id);
		return fragment.length > 0 ? [...ring, fragment] : [...ring];
	}

	/**
	 * The trailing partial line, bounded by characters. A writer that never emits a newline used to
	 * grow `pending` to the whole 4 MB JSON row; it is now capped to the newest `MAX_LINE_CHARS`.
	 */
	private pendingDisplay(id: string): string {
		const raw = this.pending.get(id) ?? "";
		const omitted = this.pendingOmitted.get(id) ?? 0;
		if (omitted <= 0) return raw;
		const prefix = ` … [${omitted} earlier chars omitted] … `;
		const room = Math.max(0, MAX_LINE_CHARS - prefix.length);
		return prefix + raw.slice(-room);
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
		// character. Every stored line is bounded by characters — a single-line 4 MB JSON output has
		// no newline to split on, so `MAX_LINES` alone never bounded it.
		const existingRaw = this.pending.get(id) ?? "";
		const existingOmitted = this.pendingOmitted.get(id) ?? 0;
		const combined = `${existingRaw}${text}`;
		const parts = combined.split("\n");
		const trailing = parts.pop() ?? "";
		const hadNewline = parts.length > 0;
		const kept = this.lines.get(id) ?? [];
		for (let i = 0; i < parts.length; i++) {
			const line = parts[i]!;
			if (line.length === 0) continue;
			const omitted = i === 0 ? existingOmitted : 0;
			if (omitted > 0) {
				const prefix = ` … [${omitted} earlier chars omitted] … `;
				const room = Math.max(0, MAX_LINE_CHARS - prefix.length);
				kept.push(prefix + line.slice(-room));
			} else {
				kept.push(boundLine(line, MAX_LINE_CHARS));
			}
		}
		if (kept.length > MAX_LINES) kept.splice(0, kept.length - MAX_LINES);
		this.lines.set(id, kept);
		record.lines = kept.length;

		// Bound the trailing partial line too: output with no newline must not accumulate unbounded.
		let raw = trailing;
		let omitted = hadNewline ? 0 : existingOmitted;
		if (raw.length > MAX_LINE_CHARS) {
			const drop = raw.length - MAX_LINE_CHARS;
			raw = raw.slice(drop);
			omitted += drop;
		}
		this.pending.set(id, raw);
		this.pendingOmitted.set(id, omitted);
	}

	/** Mark a job terminal and wake the model exactly once. */
	private finish(id: string, state: JobState, exitCode: number | null, options: { skipScan?: boolean } = {}): void {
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
		// `delivered` is deliberately NOT set here. It used to be, because the wake was sent
		// synchronously right afterwards and the persist was what made a reload between the two
		// unable to double-report. The wake now waits in a coalesce window, so marking it delivered
		// here would lose it for good if the process died inside that window: `reconcile()` skips
		// any record whose `delivered` is true. It is marked in `flushWakes()`, still before the
		// message is sent, which keeps the original guarantee and adds none of that risk.
		// A `kill()` already scanned before calling this; scanning twice would pay for the same answer
		// twice and could overwrite a `kill … force` result with a pre-kill `found` list.
		if (!options.skipScan && mayHaveDetached(record.command)) {
			this.scansInFlight++;
			void scanSurvivors({
				command: record.command,
				startedAt: record.startedAt,
				excludePids: this.livePids(),
			})
				.then((survivors) => {
					if (survivors.length === 0) return;
					record.survivors = survivors;
					this.persist(record);
				})
				.catch(() => {})
				.finally(() => {
					this.scansInFlight--;
					this.scheduleFlush();
				});
		}
		this.enqueueWake(record);
	}

	/** Pids still owned by a live job, so one job's scan never claims another job's child. */
	private livePids(): Set<number> {
		const pids = new Set<number>();
		for (const child of this.children.values()) if (child.pid) pids.add(child.pid);
		return pids;
	}

	/**
	 * Hold a finished job for a moment, then announce everything that finished in that window at once.
	 *
	 * One steer per job means one tool-step boundary per job. Measured on a 220-job session: a build,
	 * its `adb` push and its screenshot almost always landed together, and three separate wakes for one
	 * logical step cost three round trips. Bursts become one message; a lone job waits only the window
	 * (1.5 s) that any other job could have joined.
	 */
	private enqueueWake(record: JobRecord): void {
		this.pendingWakes.push(record);
		this.scheduleFlush();
	}

	/** Start the coalesce timer once nothing is still being found out about the batch. */
	private scheduleFlush(): void {
		if (this.pendingWakes.length === 0) return;
		// An orphan scan takes about a second; flushing before it lands would announce a job without
		// the survivors the model is about to need.
		if (this.scansInFlight > 0) return;
		this.wakeTimer ??= setTimeout(() => this.flushWakes(), this.coalesceMs);
		// Unref'd: a pending coalesce window must not hold the process open.
		this.wakeTimer.unref?.();
	}

	/**
	 * Deliver every held completion as one message, returning how many were delivered.
	 *
	 * A truthful count matters to `jobs wait`: "nothing will wake you" is wrong if a completion is
	 * sitting in the coalesce window right now.
	 */
	flushWakes(): number {
		if (this.wakeTimer) {
			clearTimeout(this.wakeTimer);
			this.wakeTimer = undefined;
		}
		const batch = this.pendingWakes;
		this.pendingWakes = [];
		if (batch.length === 0) return 0;
		// Persist before sending or handing to a waiter, so a reload in between cannot re-report.
		// This is the same ordering the per-job path always had; only the moment moved, from the
		// job's exit to the delivery.
		for (const record of batch) {
			record.delivered = true;
			this.persist(record);
		}
		const text = this.wakeText(batch);
		if (this.waiters.size > 0) {
			// A `jobs wait` call is blocked right now: hand it the batch directly as its tool result
			// instead of also sending a `custom_message` steer (which would double-report).
			const listeners = [...this.waiters];
			this.waiters.clear();
			this.deps.onWakeClaimed?.(batch);
			for (const listener of listeners) listener({ records: batch, text });
			return batch.length;
		}
		// One message, however many jobs it names: the in-flight counter tracks messages because that is
		// what `message_start` reports, and one message is what a queued steer becomes.
		if (this.deps.wake(batch, text)) this.wakesInFlight++;
		return batch.length;
	}

	/**
	 * Register a listener that claims the next flushed completion batch directly instead of letting
	 * `deps.wake` send a separate `custom_message` steer. Returns an unsubscribe function.
	 */
	claimNextWake(onWake: (delivery: WakeDelivery) => void): () => void {
		this.waiters.add(onWake);
		return () => {
			this.waiters.delete(onWake);
		};
	}

	/** One queued wake has become a message in the transcript. */
	markWakeLanded(): void {
		if (this.wakesInFlight > 0) this.wakesInFlight--;
	}

	/**
	 * Lines already shown in a previous wake this session.
	 *
	 * Measured on a 220-job session: 51 wakes ended with the same `ok`, 15 with the same `shot`.
	 * Those jobs were each `… ; tail -3 <same log>` — the job differed, the three lines did not. A
	 * per-job cursor cannot see that, because every job is new; the transcript can. Same rule as
	 * `jobs list`, applied to the tail: say it once.
	 */
	private shownWakeLines = new Set<string>();

	/**
	 * The wake. A pointer, not a summary: the model reads the log if it needs the detail.
	 *
	 * A clean exit is news, not a summons, so it says so — otherwise every finished job invites a
	 * written reply and a batch of test runs drags a full report out of an idle model.
	 */
	wakeText(records: readonly JobRecord[]): string {
		if (records.length === 1) return this.singleWakeText(records[0]!);

		// A burst: a build, its push and its screenshot. One line each with its own command, then the
		// detail of whichever ones need looking at. A clean job in a batch gets its log path, not a
		// tail — that is what kept three full wake messages per verification step.
		//
		// The command stays on its own job's line rather than in one joined `command:` row: a batch of
		// three with a single `a | b | c` line leaves the model unable to tell which failed.
		const header = records
			.map(
				(record) =>
					`[${record.id}] ${this.stateLine(record)}\n  ${record.command.replace(/\s+/g, " ").slice(0, 100)}`,
			)
			.join("\n");
		const needsWork = records.filter((record) => this.needsWork(record));
		const detail = needsWork.map((record) => this.detailBlock(record)).join("\n");
		const clean = records.filter((record) => !this.needsWork(record));
		const paths = clean
			.map((record) => `[${record.id}] log: ${shellReadablePath(this.logPath(record.id))}`)
			.join("\n");
		const closing = needsWork.length
			? `Look at ${needsWork.map((record) => record.id).join(", ")} before replying. Nothing else here needs a response.`
			: `No reply needed — nothing here changes what you were doing. Do not summarise this wake.`;
		return clampWakeText(
			[
				`${records.length} jobs finished:`,
				header,
				...(detail ? [detail] : []),
				...(paths ? [paths] : []),
				closing,
			].join("\n"),
		);
	}

	private singleWakeText(record: JobRecord): string {
		const body = this.detailBlock(record);
		const closing = this.needsWork(record)
			? `Look at ${record.id} before replying. Nothing else here needs a response.`
			: "No reply needed — nothing here changes what you were doing. Do not summarise this wake.";
		return clampWakeText(
			[
				`[${record.id}] ${this.stateLine(record)}`,
				`command: ${record.command.replace(/\s+/g, " ").slice(0, 160)}`,
				...(body ? [body] : [`log: ${shellReadablePath(this.logPath(record.id))}`]),
				closing,
			].join("\n"),
		);
	}

	/**
	 * One line of state, with the reason when there is one.
	 *
	 * `timed out after 121s and was killed` cost the model two misdiagnoses: it read the number as
	 * the command's own limit and concluded the command had failed. The timeout that fired was the
	 * injected 120 s default, which the model never chose and could not see.
	 */
	private stateLine(record: JobRecord): string {
		const seconds = Math.round(((record.endedAt ?? Date.now()) - record.startedAt) / 1000);
		const killNote =
			record.killVerdict === "unverified" ? " (kill unverified: Windows cannot see a re-parented child)" : "";
		if (record.state === "timeout") {
			const limit = record.timeoutMs ? Math.round(record.timeoutMs / 1000) : undefined;
			// The elapsed time includes the kill's own grace, so it can read as longer than the limit
			// — `timed out after 2s (call timeout 1s)` looks like a contradiction until it says why.
			const why = limit
				? ` (call timeout ${limit}s; the rest was the kill) — pass a larger timeout or split the wait`
				: " — pass a larger timeout or split the wait";
			return `timed out after ${seconds}s${why} and was killed${killNote}`;
		}
		if (record.state === "exited") return `exited ${record.exitCode} after ${seconds}s${killNote}`;
		return `${record.state} after ${seconds}s${killNote}`;
	}

	private needsWork(record: JobRecord): boolean {
		// A job that exited 0 while leaving a server holding a port is not done work: the next
		// verification round will fail on that port. Measured: five such jobs in one session.
		if (record.survivors?.length) return true;
		return record.state !== "exited" || record.exitCode !== 0;
	}

	/** Log path, truncation note, survivors, and the part of the tail nobody has seen yet. */
	private detailBlock(record: JobRecord): string {
		const truncNote = record.logTruncated
			? "\n(log truncated at the size budget; newer output is in the tail below and in the tool transcript)"
			: "";
		const lines: string[] = [`log: ${shellReadablePath(this.logPath(record.id))}${truncNote}`];
		if (record.survivors?.length) {
			// The reason the port stayed busy: `taskkill /T` cannot see these, and `unverified` alone
			// only tells the model that something might be there, not what to do about it.
			//
			// A port the model can act on: 55 characters that end in the command that fixes it.
			// The pid and command line are still available via `jobs log`, which is where a reader
			// who needs to judge *what* the survivor is will look anyway.
			const ports = record.survivors.map((p) => p.port).filter((port) => port !== undefined);
			if (ports.length > 0) {
				const held = ports.map((port) => `:${port}`).join(", ");
				lines.push(
					`⚠ ${held} still held by ${record.survivors.map((p) => p.pid).join(", ")}` +
						` — \`jobs kill ${record.id} force=true\``,
				);
			} else {
				lines.push(`survivors: ${describeSurvivors(record.survivors)} — \`jobs kill ${record.id} force=true\``);
			}
		}
		const tail = this.unseenTail(record);
		if (tail.length) lines.push(`last output:\n${tail.map((line) => `  ${line}`).join("\n")}`);
		else if (this.snapshot(record.id).length > 0) {
			// Not silence: every line was already shown by an earlier wake. Saying so is the whole
			// point of the dedupe — otherwise the model re-reads the same three lines gratuitously.
			lines.push("no new output (everything in the tail was already shown)");
		}
		return lines.join("\n");
	}

	/**
	 * The newest lines, minus anything an earlier wake already showed.
	 *
	 * An empty array with a non-empty log is not silence: it means every line was already shown, and
	 * the caller says so rather than printing the same three lines for the fifteenth time.
	 */
	private unseenTail(record: JobRecord): string[] {
		const seen = this.snapshot(record.id).slice(-12);
		const fresh = seen.filter((line) => !this.shownWakeLines.has(line));
		for (const line of fresh) this.shownWakeLines.add(line);
		// Bounded: a session with 220 jobs must not accumulate every line it ever printed.
		if (this.shownWakeLines.size > 4_000) {
			const kept = [...this.shownWakeLines].slice(-2_000);
			this.shownWakeLines = new Set(kept);
		}
		return fresh;
	}

	/**
	 * Stop one job. Used by the model, by the timeout, and by shutdown.
	 *
	 * `force` also kills whatever the command left behind. It has to be a choice, not the default:
	 * the survivor test is a heuristic on the command line, and a false positive would kill a
	 * sibling server that the model is still using.
	 */
	async kill(
		id: string,
		reason: "killed" | "timeout" = "killed",
		force = false,
		opts: { notify?: boolean } = {},
	): Promise<KillOutcome> {
		const child = this.children.get(id);
		const record = this.jobs.get(id);
		if (!record) return { verdict: "unconfirmed", detail: `no job ${id}` };
		if (record.state !== "running") return { verdict: "confirmed", detail: `${id} already ${record.state}` };
		if (!child) {
			// A job adopted after a reload has no handle. Its command may still be running, so a scan
			// is exactly as useful here as after a normal kill.
			const survivors = await this.collectSurvivors(record, force);
			return {
				verdict: "unconfirmed",
				detail: `no handle for ${id}${survivors ? `; survivors: ${describeSurvivors(survivors)}` : ""}`,
			};
		}

		// `killTree` waits out a grace period. During it the child's own `close` handler fires and
		// would record "exited 1" — a lie, because this job is being killed on purpose. `killing`
		// makes that handler stand down so the outcome below is the one reported.
		record.killing = true;
		const outcome = await killTree(child, "SIGTERM");
		record.killVerdict = outcome.verdict;
		const survivors = await this.collectSurvivors(record, force);
		this.finish(id, reason, null, { skipScan: true });
		if (opts.notify === false) {
			// An explicit `jobs kill` already returned the verdict synchronously; a follow-up
			// `[job-N] killed` steer only starts a redundant turn acknowledging it. Persist
			// `delivered` so a reload inside the coalesce window does not resurrect the wake.
			this.pendingWakes = this.pendingWakes.filter((job) => job.id !== id);
			record.delivered = true;
			this.persist(record);
		}
		if (!survivors || survivors.length === 0) return outcome;
		return {
			verdict: survivors.length > 0 && force ? "unconfirmed" : outcome.verdict,
			detail: `${outcome.detail}; ${survivors.length} survivor(s): ${describeSurvivors(survivors)}`,
		};
	}

	/**
	 * Find (and with `force`, kill) what the command left behind, recording it on the record.
	 *
	 * Returns the survivors that are still alive after an optional kill. `undefined` means the scan
	 * did not run: not Windows, or a command shape that cannot detach anything.
	 */
	private async collectSurvivors(record: JobRecord, force: boolean): Promise<ProcessSurvivor[] | undefined> {
		if (!mayHaveDetached(record.command)) return undefined;
		const found = await scanSurvivors({
			command: record.command,
			startedAt: record.startedAt,
			excludePids: this.livePids(),
		});
		if (found.length === 0) return [];
		const remaining = force ? await killSurvivors(found) : found;
		record.survivors = remaining.length > 0 ? remaining : undefined;
		this.persist(record);
		return remaining;
	}

	/**
	 * Scan a job that has already finished for processes it left behind, optionally killing them.
	 *
	 * The case this exists for: `job-54` timed out holding :8766, and the model's next move was
	 * `Get-NetTCPConnection -LocalPort 8766` + a manual `Stop-Process` hunt, five pids deep. Asking
	 * `jobs kill job-54 force` should answer that question instead.
	 *
	 * Returns a one-line report, or undefined when the command shape cannot detach anything.
	 */
	async reap(id: string, force: boolean): Promise<string | undefined> {
		const record = this.jobs.get(id);
		if (!record) return undefined;
		const survivors = await this.collectSurvivors(record, force);
		if (survivors === undefined) {
			return "Its command cannot leave a detached process behind, so there is nothing to reap.";
		}
		if (survivors.length === 0) return "No survivors found.";
		return force
			? `${survivors.length} survivor(s) still alive after the kill: ${describeSurvivors(survivors)}`
			: `survivors: ${describeSurvivors(survivors)} (pass force to kill them)`;
	}

	/** Everything still running, for `jobs list` and for the sleep guard. */
	running(): JobRecord[] {
		return [...this.jobs.values()].filter((job) => job.state === "running");
	}

	/**
	 * Finished jobs whose recorded survivor processes may still be alive.
	 *
	 * These are not tracked children, so no completion wake will ever arrive for them. `jobs wait`
	 * must still mention them: on session 01a27e88, job-17 timed out leaving a detached curl alive,
	 * and `wait` answered "No running jobs; nothing will wake you except the user" without saying
	 * there was still an unmonitored process the model had just been shown.
	 */
	survivorJobs(): JobRecord[] {
		return [...this.jobs.values()].filter((job) => (job.survivors?.length ?? 0) > 0);
	}

	/** Completions currently held in the coalesce window (not yet handed to pi or a waiter). */
	coalescingWakeCount(): number {
		return this.pendingWakes.length;
	}

	/** Completions already handed to pi as a steer whose `message_start` has not landed yet. */
	inFlightWakeCount(): number {
		return this.wakesInFlight;
	}

	/** Orphan scans still running for recently exited jobs. */
	scansInFlightCount(): number {
		return this.scansInFlight;
	}

	/**
	 * Completions that are about to arrive on their own: held by the coalesce window, or already
	 * handed to pi and waiting for the end of this turn's tool calls.
	 *
	 * `jobs wait` must not say "nothing will wake you" while one of these is on its way.
	 */
	pendingWakeCount(): number {
		return this.pendingWakes.length + this.wakesInFlight;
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
			return fitTail(this.snapshot(id).slice(-wanted), MAX_TAIL_CHARS);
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
					// A newline inside the window means we have at least `wanted` line breaks. Stop on a
					// character cap too: a file consisting of one 4 MB line never has a newline, and the old
					// loop read it all the way back to offset 0 just to return that one giant line.
					if (
						text.split(/\r?\n/).length - 1 >= wanted + 1 ||
						start === 0 ||
						text.length >= MAX_TAIL_CHARS * 2
					)
						break;
					end = start;
				}
				const lines = text
					.split(/\r?\n/)
					.map((line) => boundLine(line.replace(/\r$/, ""), MAX_LINE_CHARS))
					.filter((line) => line.length > 0);
				return fitTail(lines.slice(-wanted), MAX_TAIL_CHARS);
			} finally {
				closeSync(handle);
			}
		} catch {
			return [];
		}
	}

	/**
	 * One line per job, for the `jobs` tool's list action.
	 *
	 * Bounded by default: measured on a 220-job session, the model asked once and got 220 lines back
	 * — about 8k tokens of finished work it could not act on. Running jobs are always shown; the
	 * limit only ever applies to history.
	 */
	listText(options: { all?: boolean; runningOnly?: boolean; limit?: number } = {}): string {
		const everything = this.all();
		if (everything.length === 0) return "No jobs this session.";
		const running = everything.filter((job) => job.state === "running");
		if (options.runningOnly) {
			return running.length === 0
				? "No running jobs."
				: running.map((job) => this.describeLine(job)).join("\n");
		}

		const line = (job: JobRecord) => this.describeLine(job);
		if (options.all) return everything.map(line).join("\n");

		const limit = Math.max(1, options.limit ?? DEFAULT_LIST_LIMIT);
		// Recent first: the last N finished jobs are the ones still in the model's working memory.
		const finished = everything.filter((job) => job.state !== "running");
		const shownFinished = finished.slice(-limit);
		const hidden = finished.length - shownFinished.length;
		const shown = [...shownFinished, ...running];
		const lines = shown.map(line);
		if (hidden > 0) {
			// Not just a count: the model needs to know how to get the rest without guessing.
			lines.push(
				`${hidden} older finished job${hidden === 1 ? "" : "s"} not shown (use \`jobs list all\` or \`jobs log job-N\`)`,
			);
		}
		return lines.join("\n");
	}

	private describeLine(job: JobRecord): string {
		const truncated = job.logTruncated ? " [log truncated]" : "";
		const survivors = job.survivors?.length ? ` [${job.survivors.length} survivor(s)]` : "";
		return `${job.id}  ${describeDuration(job)}${truncated}${survivors}  ${job.command.replace(/\s+/g, " ").slice(0, 70)}`;
	}

	all(): JobRecord[] {
		return [...this.jobs.values()];
	}

	get(id: string): JobRecord | undefined {
		return this.jobs.get(id);
	}

	/**
	 * Kill every running job. A session shutdown must not leave work writing to a repo.
	 *
	 * `force` here: the process is going away, so no sibling can still be relying on a survivor.
	 */
	async shutdown(): Promise<void> {
		for (const id of [...this.children.keys()]) {
			try {
				await this.kill(id, "killed", true);
			} catch (error) {
				this.deps.log?.(`could not stop ${id} at shutdown: ${(error as Error).message}`);
			}
		}
		// Anything finished but still inside the coalesce window would otherwise never be announced.
		this.flushWakes();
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
						if (
							this.deps.wake(
								[record],
								clampWakeText(
									`[${record.id}] was running when the session reloaded; it is no longer supervised.\n` +
										`log: ${shellReadablePath(this.logPath(record.id))}\nCheck the log with \`jobs log ${record.id}\` before replying.`,
								),
							)
						)
							this.wakesInFlight++;
					}
				} else if (!record.delivered) {
					// A finished job whose wake never left: the process died inside the coalesce window.
					// It used to be marked `delivered` at the job's exit, so this state could not exist.
					// Now that it can, dropping it silently would leave a pointer in the transcript that
					// nothing ever speaks about.
					record.delivered = true;
					this.persist(record);
					if (
						this.deps.wake(
							[record],
							clampWakeText(
								`[${record.id}] finished before the last reload and its wake was never delivered.\n` +
									`log: ${shellReadablePath(this.logPath(record.id))}\nCheck it with \`jobs log ${record.id}\` before replying.`,
							),
						)
					)
						this.wakesInFlight++;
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

	/**
	 * Delete session directories that have not been written to in `RETENTION_DAYS`.
	 *
	 * Logs are deliberately kept across sessions — the pointer a model was given names a path and may
	 * be read after the session ends — but nothing ever deleted them, so they accumulated without
	 * bound. Measured on this machine: 150 MB over 52 sessions, most of it one 148 MB log from a
	 * crash-looping Python REPL before the byte budget existed.
	 *
	 * Age is the last write in the directory, not the directory name: a sidecar is rewritten when a
	 * job finishes, so an old session that was resumed is not deleted out from under the model.
	 * Nothing here touches the current session. Returns what it removed, for the log line.
	 */
	pruneOldSessions(now = Date.now(), keepMs = RETENTION_DAYS * 24 * 60 * 60 * 1000): { sessions: number; bytes: number } {
		const cutoff = now - keepMs;
		const current = this.deps.sessionId();
		let sessions = 0;
		let bytes = 0;
		let entries: string[];
		try {
			entries = readdirSync(this.root);
		} catch {
			return { sessions: 0, bytes: 0 };
		}
		for (const entry of entries) {
			if (entry === current) continue;
			const dir = join(this.root, entry);
			try {
				if (!statSync(dir).isDirectory()) continue;
				const files = readdirSync(dir);
				// Age is the newest *file* write in the directory, not the directory's own mtime: creating a
				// subdirectory updates the parent, so a fresh mkdir would otherwise make an old session look
				// young forever. An empty directory falls back to its own mtime.
				let newest = 0;
				for (const file of files) {
					try {
						newest = Math.max(newest, statSync(join(dir, file)).mtimeMs);
					} catch {
						// A file vanished between readdir and stat; ignore it.
					}
				}
				if (newest === 0) newest = statSync(dir).mtimeMs;
				if (newest > cutoff) continue;
				let size = 0;
				for (const file of files) {
					try {
						size += statSync(join(dir, file)).size;
					} catch {
						// Same race as above.
					}
				}
				rmSync(dir, { recursive: true, force: true });
				sessions++;
				bytes += size;
			} catch {
				// A directory we cannot read or remove is not worth failing a session over.
			}
		}
		return { sessions, bytes };
	}
}

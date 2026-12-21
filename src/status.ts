/**
 * OSC 7501 child records for background jobs.
 *
 * pi's own ProgramStatusReporter reports `done` when a run settles. That is true for the turn, not
 * for the task: `jobs wait` ends the turn while a background job is still running, so herdr-core
 * sees the root `done` and `hc wait --children` returns before the job finishes.
 *
 * OSC 7501 already has the right shape for this: a report with an `id` is a child record next to
 * the root record. herdr-core stores those in `records` on the terminal, where `hc get` exposes
 * them. We keep one `working` record per pending job until the completion wake has actually landed
 * in the transcript, so a parent wait can tell "turn ended waiting for a job" from "task finished".
 */

import type { JobRecord } from "./jobstore.ts";

const ESC = "\x1b";
const ST = `${ESC}\\`;
export const JOB_STATUS_NAMESPACE = "jobkeeper";

/** One job's child-record id. Slashes create a namespace herdr-core can clear as a group. */
export function jobStatusId(jobId: string): string {
	return `${JOB_STATUS_NAMESPACE}/${jobId}`;
}

function base64(text: string): string {
	return Buffer.from(text, "utf8").toString("base64");
}

/** What the record says to a human/agent inspecting `hc get`. Bounded before base64. */
export function describeJobStatus(record: JobRecord, state: "working" | "done" = "working"): string {
	const command = record.command.replace(/\s+/g, " ").trim().slice(0, 80);
	if (state === "working") {
		if (record.state === "running") return `${record.id} running: ${command}`;
		const outcome = record.exitCode !== null ? `${record.state} ${record.exitCode}` : record.state;
		return `${record.id} ${outcome} — wake pending: ${command}`;
	}
	const outcome = record.exitCode !== null ? `${record.state} ${record.exitCode}` : record.state;
	return `${record.id} ${outcome}: ${command}`;
}

/** Format one OSC 7501 child record (working/done) for a job. */
export function formatJobStatusRecord(
	record: JobRecord,
	state: "working" | "done" = "working",
	message: string = describeJobStatus(record, state),
): string {
	const fields = [`id=${jobStatusId(record.id)}`, `state=${state}`, "app=pi"];
	if (message) fields.push(`msg=${base64(message)}`);
	return `${ESC}]7501;${fields.join(":")}${ST}`;
}

/** Clear one job's child record. */
export function formatJobStatusClear(jobId: string): string {
	return `${ESC}]7501;state=clear:id=${jobStatusId(jobId)}${ST}`;
}

/**
 * Clear the whole `jobkeeper/*` namespace. A reload can leave records from the previous extension
 * instance in herdr-core; clearing the namespace removes the `jobkeeper` record and its children
 * without touching pi's root status record.
 */
export function formatJobStatusNamespaceClear(): string {
	return `${ESC}]7501;state=clear:id=${JOB_STATUS_NAMESPACE}${ST}`;
}

export interface StatusWriter {
	write(text: string): void;
}

/**
 * Tracks which child records this session has emitted, so each one is cleared exactly once.
 * `writer` is undefined when stdout is not a PTY (print/json/rpc, tests); all methods are no-ops.
 */
export class JobStatusReporter {
	private readonly active = new Set<string>();

	constructor(private readonly writer?: StatusWriter) {}

	get enabled(): boolean {
		return this.writer !== undefined;
	}

	private write(text: string): void {
		try {
			this.writer?.write(text);
		} catch {
			// Terminal status is advisory; a broken stdout must never break a job.
		}
	}

	/** A job started: report it as working. */
	working(record: JobRecord): void {
		if (!this.writer) return;
		this.active.add(record.id);
		this.write(formatJobStatusRecord(record, "working"));
	}

	/** A completion wake is queued/in flight: keep the record working until the message lands. */
	wakePending(records: readonly JobRecord[]): void {
		if (!this.writer) return;
		for (const record of records) {
			this.active.add(record.id);
			this.write(formatJobStatusRecord(record, "working"));
		}
	}

	/** The completion message entered the transcript: clear those jobs' records. */
	wakeLanded(jobIds: readonly string[]): void {
		if (!this.writer) return;
		for (const id of jobIds) {
			if (!this.active.has(id)) continue;
			this.active.delete(id);
			this.write(formatJobStatusClear(id));
		}
	}

	/** Clear every record this reporter emitted. */
	clearAll(): void {
		if (!this.writer) return;
		for (const id of [...this.active]) this.write(formatJobStatusClear(id));
		this.active.clear();
	}

	/** Remove stale `jobkeeper/*` records left by a previous extension instance. */
	resetNamespace(): void {
		if (!this.writer) return;
		this.active.clear();
		this.write(formatJobStatusNamespaceClear());
	}
}

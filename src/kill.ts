/**
 * Killing a job's process tree, and telling the truth about whether it worked.
 *
 * Why this is not `process.kill(-pid)`:
 *
 *   Windows has no process groups. Node maps a negative pid onto the Unix `kill(2)` path, so it
 *   fails with ESRCH on win32, and the usual fallback `process.kill(pid)` kills only the shell
 *   pi-monitor spawned while every grandchild keeps running. Measured on this machine with a
 *   monitor running `sleep 6; echo DONE`: single kill returned OK, and the marker file still got
 *   written afterwards. Every "timed out / stopped" report was cosmetic.
 *
 * `taskkill /F /T` is the only mechanism Windows has. It walks *recorded parent pids*, so it
 * cannot see a descendant that re-parented away from the shell — `bash` re-execs, and npm.cmd's
 * `cmd.exe` exits — and it does not report that it could not: it exits 0 having killed what it
 * could see. That is why this returns a verdict instead of a boolean, and why the wake says
 * "unverified" rather than implying a clean kill.
 */

import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";

export type KillVerdict = "confirmed" | "unconfirmed" | "unverified";

export interface KillOutcome {
	verdict: KillVerdict;
	/** Human-readable detail, safe to put in front of a model. */
	detail: string;
}

/** How long a killed process may take to leave the process table. */
const KILL_GRACE_MS = 400;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Is this pid still in the process table? */
export function pidAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		// EPERM = it exists but is not ours to signal. Anything else means it is gone.
		return (error as NodeJS.ErrnoException).code === "EPERM";
	}
}

/**
 * Kill one child process and everything under it.
 *
 * POSIX signals the whole process group (the child was spawned `detached`, so it leads one).
 * Windows shells out to `taskkill /F /T`, because there is nothing else.
 */
export async function killTree(child: ChildProcess, signal: NodeJS.Signals = "SIGTERM"): Promise<KillOutcome> {
	const pid = child.pid;
	if (!pid) return { verdict: "unconfirmed", detail: "no pid: the process never started" };

	const detail = process.platform === "win32" ? await taskkill(pid) : posixGroupKill(pid, signal);
	await sleep(KILL_GRACE_MS);

	// Escalate once. `taskkill` can miss a launcher that is still shutting down, and a direct
	// signal works even where taskkill is blocked by policy.
	if (pidAlive(pid)) {
		try {
			process.kill(pid, "SIGKILL");
		} catch {
			// Already gone between the check and the call.
		}
		await sleep(KILL_GRACE_MS);
	}

	if (pidAlive(pid)) {
		return { verdict: "unconfirmed", detail: `${detail}; pid ${pid} is still alive after the retry` };
	}
	// Nothing visible survived. On Windows that is not proof of anything: a child that re-parented
	// past the shell is invisible to the parent-pid walk, so say so rather than claim success.
	if (process.platform === "win32") {
		return { verdict: "unverified", detail: `${detail}; no visible survivor, but taskkill cannot see a re-parented child` };
	}
	return { verdict: "confirmed", detail };
}

/** POSIX: signal the process group the child leads. */
function posixGroupKill(pid: number, signal: NodeJS.Signals): string {
	try {
		process.kill(-pid, signal);
		return `signalled process group ${pid} with ${signal}`;
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		if (code === "ESRCH") {
			// No group leader: fall back to the single pid so a non-detached child still dies.
			try {
				process.kill(pid, signal);
				return `no group ${pid}; signalled the pid directly with ${signal}`;
			} catch (inner) {
				return `no group ${pid} and pid signal failed: ${(inner as Error).message}`;
			}
		}
		return `group kill of ${pid} failed: ${(error as Error).message}`;
	}
}

/**
 * Windows: `taskkill /F /T`.
 *
 * `/F` is required — without it taskkill asks the process to close, which a console app with no
 * message pump never does (measured: `/T` alone exited 128). `/T` is required — without it only
 * one pid dies.
 *
 * Asynchronous on purpose. `spawnSync` measures 1.1 s per call on this machine, and a job timeout
 * fires for every concurrent job at once: in session <session-id>, 11 jobs were running when their
 * 120 s timers fired, and the reported "timed out after 171s" was 50.7 s of taskkill calls queued
 * behind each other on the event loop — the timeout was never that long. Awaiting `close` lets the
 * kills overlap, and the event loop keeps serving wakes, tool calls and the summary while they run.
 */
async function taskkill(pid: number): Promise<string> {
	// `taskkill` writes in the console's OEM code page, which is GBK on a zh-CN Windows. Decoding it
	// as utf8 produced mojibake in the text shown to the model (`�ɹ�: ����ֹ PID ...`), so the output
	// is captured as bytes and only its *shape* is used. A localised success message is not worth
	// carrying into the transcript. Stdio is captured and thrown away for the same reason.
	const result = await new Promise<{ status: number | null; error?: Error }>((resolve) => {
		const child = spawn("taskkill", ["/F", "/T", "/PID", String(pid)], {
			stdio: ["ignore", "ignore", "ignore"],
			windowsHide: true,
		});
		const timer = setTimeout(() => {
			// Same 10 s ceiling `spawnSync` had: a hung taskkill must not hold the kill forever.
			try {
				child.kill("SIGKILL");
			} catch {
				// Already gone.
			}
			resolve({ status: null, error: new Error(`taskkill for pid ${pid} did not finish within 10s`) });
		}, 10_000);
		timer.unref?.();
		child.once("error", (error) => {
			clearTimeout(timer);
			resolve({ status: null, error });
		});
		child.once("close", (status) => {
			clearTimeout(timer);
			resolve({ status });
		});
	});
	if (result.error) return `taskkill could not run: ${result.error.message}`;
	if (result.status === 0) return `taskkill stopped the tree under pid ${pid}`;
	// A non-zero exit usually means the pid was already gone. Say that without quoting the
	// localised text, which would be mojibake on any non-English Windows.
	return `taskkill exited ${result.status ?? "?"} for pid ${pid} (it may already have been gone)`;
}

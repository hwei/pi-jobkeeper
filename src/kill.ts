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

import { spawnSync } from "node:child_process";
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
 */
async function taskkill(pid: number): Promise<string> {
	const result = spawnSync("taskkill", ["/F", "/T", "/PID", String(pid)], {
		encoding: "utf8",
		timeout: 10_000,
		windowsHide: true,
	});
	if (result.error) return `taskkill could not run: ${result.error.message}`;
	const out = `${result.stdout ?? ""}${result.stderr ?? ""}`.trim().replace(/\s+/g, " ");
	// "not found" means it already exited, which is the outcome we wanted.
	if (/not found|не найдено|找不到/i.test(out)) return `pid ${pid} was already gone`;
	return `taskkill exit ${result.status ?? "?"}${out ? `: ${out}` : ""}`;
}

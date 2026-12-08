/**
 * The exec layer: pi's own bash tool, with one change — a command that is still running after the
 * grace period hands back a job pointer instead of holding the turn open.
 *
 * This replaces `BashOperations.exec` rather than rewriting commands shell-side. That matters:
 *
 *   - We own the ChildProcess handle, so the exit code is real and the process tree is killable.
 *   - pi's truncation, `full_output_path`, rendering and error handling stay exactly as they were.
 *   - The shell comes from `getShellConfig()`, so a user-set `shellPath` (Git Bash, niubash, …) is
 *     honoured without this extension knowing what a shell is.
 *
 * The alternative — a `tool_call` hook that rewrites the command into a polling script — cannot do
 * any of that. It has no pid, it fakes the exit code, and it needs a status file as IPC.
 *
 * Contract note: `BashOperations.exec` returns only `{ exitCode }`. Everything the model sees must
 * reach it through `onData`, which is why the handoff pointer is written there before returning.
 */

import { spawn, type ChildProcess } from "node:child_process";
import { AsyncLocalStorage } from "node:async_hooks";
import { getPowerShellConfig, getShellConfig } from "@earendil-works/pi-coding-agent";
import type { JobStore } from "./jobstore.ts";
import { killTree } from "./kill.ts";
import { detachesShape } from "./survivors.ts";

/** How long a bash command may hold the turn before it becomes a job. */
export const DEFAULT_GRACE_MS = 5_000;

/**
 * The same for powershell, longer on purpose.
 *
 * Measured over this machine's session history: bash median 0.4 s, powershell median 2.0 s (P75
 * 7.6 s, P90 23.3 s). With a 5 s grace, 31.8% of powershell calls would become jobs against 15.4%
 * of bash calls; 10 s covers about 78% of them and keeps the common case inline.
 */
export const DEFAULT_POWERSHELL_GRACE_MS = 10_000;

/**
 * How much grace-window output is kept for seeding the job log.
 *
 * Mirrors `MAX_LOG_BYTES` in `jobstore.ts` but is declared here so this module does not import a
 * value from the module that imports it. The log's own budget is the authority; this only keeps a
 * flooding command from turning "stream to the tool result" into "hold it all in memory too".
 */
const EARLY_OUTPUT_CAP_BYTES = 4 * 1024 * 1024;

/**
 * Per-call execution flags.
 *
 * pi's bash tool calls `operations.exec(command, cwd, options)` with a fixed option set that has no
 * room for an extension-only flag, and tool calls from one assistant message run in parallel. A
 * module-level variable would let two concurrent calls read each other's flag; the async context
 * does not, because `execute()` and `exec()` are on the same await chain.
 */
const execFlags = new AsyncLocalStorage<{ background?: boolean }>();

/** Run a tool call with the flags that `exec()` should see for it. */
export function runWithExecFlags<T>(flags: { background?: boolean }, fn: () => Promise<T>): Promise<T> {
	return execFlags.run(flags, fn);
}

export interface ExecOptions {
	/** Receives stdout and stderr chunks, already merged, exactly as pi's bash tool expects. */
	onData: (data: Buffer) => void;
	signal?: AbortSignal;
	/** Seconds, from the tool's `timeout` parameter. */
	timeout?: number;
	env?: NodeJS.ProcessEnv;
	/**
	 * Hand off immediately instead of racing the grace window.
	 *
	 * For a command the model already knows is long-lived (`vite dev`, a Jenkins build, a resident
	 * server). Racing the grace there is not wrong, just wasted: measured on a 220-job session, p50
	 * job duration was 18.4 s, so most of those 5 s waits bought nothing.
	 */
	background?: boolean;
}

export interface ExecResult {
	exitCode: number | null;
}

export interface OperationsDeps {
	store: JobStore;
	/** pi's `shellPath` setting, if the user set one. Passed straight to `getShellConfig`. */
	shellPath?: string;
	/** Grace before the turn is released. Test seam. */
	graceMs?: number;
	now?: () => number;
}

/** True when this exec handed the command to the job store instead of waiting for it. */
export interface HandoffMark {
	jobId: string;
}

/** How a shell is launched. Supplied per shell so powershell can keep its UTF-8 preamble. */
export interface Spawner {
	spawn(command: string, cwd: string, env: NodeJS.ProcessEnv | undefined): ChildProcess;
	/** Human name for messages, e.g. "bash" or "powershell". */
	label: string;
}

/**
 * pi 1.8.0's `SHELL_COMMAND_ENV_VAR` (breaking change, 2026-12-03). `getShellConfig()` now returns
 * `commandTransport: "env"` for Git Bash on Windows and puts the command in this variable instead
 * of after `args`, because argv mangles long commands and backslashes ([#12340]). An extension that
 * still appends the command to `args` runs the wrapper without its payload and every call fails
 * with `bash: line 1: PI_BASH_COMMAND: pi: the command was not passed in PI_BASH_COMMAND`, exit 127
 * — exactly what happened here on 2026-12-08, the first day after the 1.8.0 upgrade.
 *
 * Not imported from pi: `peerDependencies` resolves to whatever pi the host runs, and the types
 * pinned in this package's `node_modules` are 1.5.0, which has no such export.
 */
const SHELL_COMMAND_ENV_VAR = "PI_BASH_COMMAND";

/** bash, resolved through pi's own shell config so `shellPath` is honoured. */
export function bashSpawner(shellPath?: string): Spawner {
	return {
		label: "bash",
		spawn(command, cwd, env) {
			const shell = getShellConfig(shellPath);
			// "env" is new in pi 1.8.0 and is not in the 1.5.0 types, hence the widened shape.
			const transport = (shell as { commandTransport?: string }).commandTransport;
			const fromStdin = transport === "stdin";
			const fromEnv = transport === "env";
			// stdin and env both carry the command outside argv; only legacy argv appends it.
			const args = fromStdin || fromEnv ? [...shell.args] : [...shell.args, command];
			const baseEnv = env ?? process.env;
			const child = spawn(shell.shell, args, {
				cwd,
				// POSIX needs its own process group so the tree can be signalled as a group. On
				// Windows `taskkill /T` walks recorded parent pids instead, and `detached: true`
				// there is what makes a child outlive a shell that exits.
				detached: process.platform !== "win32",
				env: fromEnv ? { ...baseEnv, [SHELL_COMMAND_ENV_VAR]: command } : baseEnv,
				stdio: [fromStdin ? "pipe" : "ignore", "pipe", "pipe"],
				windowsHide: true,
			});
			if (fromStdin) {
				child.stdin?.on("error", () => {});
				child.stdin?.end(command);
			}
			return child;
		},
	};
}

/**
 * PowerShell, launched through pi's own resolved config.
 *
 * The UTF-8 preamble is the one thing that must not be lost. pi prepends it inside
 * `createLocalPowerShellOperations()` — not in the tool definition — so passing our own
 * `operations` to `createPowerShellToolDefinition()` silently drops it, and PowerShell then writes
 * GBK on a zh-CN console. Measured on this machine before the guard existed: 18.3% of
 * `bash -c pwsh` output was mojibake against 2.1% for the powershell tool, a 9x difference.
 *
 * `UTF8_OUTPUT_PREFIX` is not exported by pi, so this mirrors it and `tests/compat.ts` compares the
 * two strings at test time: if a pi upgrade changes the preamble, the test says so instead of the
 * encoding quietly regressing.
 */
export const POWERSHELL_UTF8_PREAMBLE =
	"try { [Console]::OutputEncoding=[System.Text.Encoding]::UTF8 } catch {}" + "\n";

export function powershellSpawner(preamble: string = POWERSHELL_UTF8_PREAMBLE): Spawner {
	return {
		label: "powershell",
		spawn(command, cwd, env) {
			const shell = getPowerShellConfig();
			const child = spawn(shell.shell, [...shell.args, `${preamble}${command}`], {
				cwd,
				// Same reasoning as bash: no process groups on Windows, and taskkill /T needs a live
				// parent pid, so the child stays attached.
				detached: false,
				env: env ?? process.env,
				stdio: ["ignore", "pipe", "pipe"],
				windowsHide: true,
			});
			return child;
		},
	};
}

/**
 * The grace race, shared by every shell tool.
 *
 * Resolves as soon as either the command exits or the grace period elapses. In the second case the
 * child is re-homed into the job store and a pointer is written as the tool output; the job's
 * completion later arrives as a wake, not as this tool result.
 */
export function createJobkeeperOperations(deps: OperationsDeps, spawner: Spawner = bashSpawner(deps.shellPath)) {
	const graceMs = deps.graceMs ?? DEFAULT_GRACE_MS;
	const now = deps.now ?? Date.now;
	return {
		async exec(command: string, cwd: string, options: ExecOptions): Promise<ExecResult> {
			const background = options.background ?? execFlags.getStore()?.background ?? false;
			const child = spawner.spawn(command, cwd, options.env);

			// Output is streamed straight through while we are still in the grace window, so a
			// command that finishes quickly behaves exactly like pi's own bash tool.
			//
			// It is also buffered, because the handoff pointer promises `Full output: <log>` and the
			// log used to start at the handoff boundary. Measured before this buffer existed:
			// `echo HEAD-1; sleep 5; echo TAIL-3` produced a log containing `TAIL-3` only, so a
			// suite that printed its failure and then hung left nothing to diagnose it from.
			//
			// Bounded by the log budget: a command that floods output for the whole grace window must
			// not turn "stream it to the tool result" into "also hold all of it in this process". What
			// is dropped is dropped from the log too, which the log's own truncation marker covers.
			const early: Buffer[] = [];
			let earlyBytes = 0;
			const emit = (data: Buffer) => {
				if (earlyBytes < EARLY_OUTPUT_CAP_BYTES) {
					early.push(data);
					earlyBytes += data.length;
				}
				options.onData(data);
			};
			child.stdout?.on("data", emit);
			child.stderr?.on("data", emit);

			const outcome = await Promise.race<Outcome>([
				exitOf(child),
				abortOf(options.signal),
				timeoutOf(options.timeout),
				background ? Promise.resolve<Outcome>({ kind: "grace" }) : graceOf(graceMs),
			]);

			if (outcome.kind === "exited") return { exitCode: outcome.exitCode };

			if (outcome.kind === "aborted") {
				// Esc or a cancelled run: kill the tree and report it the way pi's bash tool does,
				// so callers see a cancelled command rather than a success.
				await killTree(child, "SIGTERM");
				throw new Error("aborted");
			}

			if (outcome.kind === "timeout") {
				await killTree(child, "SIGKILL");
				throw new Error(`timeout:${options.timeout}`);
			}

			// Grace elapsed with the command still running: it becomes a job.
			//
			// The tool's `timeout` must survive the handoff. It is the model's own statement that the
			// command should not run forever, and `shell-default-timeout.ts` injects one into every call;
			// dropping it here would silently turn "this may run for 2 s" into "this may run forever".
			// Measured before this was wired: `timeout: 2` with a 10 s sleep was still running at 4.2 s.
			const job = deps.store.adopt({
				command,
				cwd,
				child,
				// With `background` the handoff is immediate, so the job starts now, not one grace ago.
				startedAt: background ? now() : now() - graceMs,
				onData: options.onData,
				// Everything already emitted goes into the log too, so the file the pointer names
				// really is the full output and not just the post-handoff remainder.
				initialOutput: Buffer.concat(early).toString("utf8"),
				...(options.timeout && options.timeout > 0 ? { timeoutMs: options.timeout * 1000 } : {}),
			});
			// The pointer reaches the model as this tool call's output.
			options.onData(
				Buffer.from(handoffText(job.id, command, deps.store.logPath(job.id), options.timeout)),
			);
			// Exit 0 on purpose: the tool call succeeded, it just did not finish the work. A non-zero
			// code would make the model treat a healthy handoff as a failure and retry the command.
			return { exitCode: 0 };
		},
	};
}

type Outcome =
	| { kind: "exited"; exitCode: number | null }
	| { kind: "aborted" }
	| { kind: "timeout" }
	| { kind: "grace" };

/** Resolve when the child exits. Never rejects. */
function exitOf(child: ChildProcess): Promise<Outcome> {
	return new Promise((resolve) => {
		let settled = false;
		const done = (exitCode: number | null) => {
			if (settled) return;
			settled = true;
			resolve({ kind: "exited", exitCode });
		};
		child.once("error", () => done(1));
		// `close` rather than `exit`: `exit` fires while output may still be buffered in the pipes,
		// and resolving then would truncate a command's last lines (earendil-works/pi#5303).
		child.once("close", (code, signal) => done(code ?? (signal ? 128 + signalNumber(signal) : 1)));
	});
}

function abortOf(signal: AbortSignal | undefined): Promise<Outcome> {
	if (!signal) return never();
	if (signal.aborted) return Promise.resolve({ kind: "aborted" });
	return new Promise((resolve) => {
		signal.addEventListener("abort", () => resolve({ kind: "aborted" }), { once: true });
	});
}

function timeoutOf(seconds: number | undefined): Promise<Outcome> {
	if (!seconds || seconds <= 0) return never();
	return new Promise((resolve) => {
		const timer = setTimeout(() => resolve({ kind: "timeout" }), seconds * 1000);
		// Unref'd: a pending timeout must not be the reason the event loop stays alive.
		timer.unref?.();
	});
}

function graceOf(ms: number): Promise<Outcome> {
	return new Promise((resolve) => {
		const timer = setTimeout(() => resolve({ kind: "grace" }), ms);
		timer.unref?.();
	});
}

function never<T>(): Promise<T> {
	return new Promise<T>(() => {});
}

const SIGNALS: Record<string, number> = {
	SIGHUP: 1,
	SIGINT: 2,
	SIGQUIT: 3,
	SIGKILL: 9,
	SIGTERM: 15,
	SIGBREAK: 21,
};

function signalNumber(signal: string): number {
	return SIGNALS[signal] ?? 1;
}

/**
 * The pointer the model gets instead of a held turn.
 *
 * Deliberately short — one line of state, the command, the log path — and deliberately ends by
 * naming the delivery. A model that is unsure whether it will be told will poll; a model that knows
 * where the message lands ends its turn instead.
 *
 * The path is given in the form the shell can use. A Windows path handed to Git Bash loses its
 * backslashes (`C:\Users\...` becomes `C:Users...`), which is a trap this repo's AGENTS.md already
 * documents; measured here, the model pasted the path straight into `cat` and got ENOENT. Quoting
 * and forward slashes make the exact string in the pointer runnable in the same shell that produced
 * the job.
 */
export function handoffText(id: string, command: string, logPath: string, timeoutSeconds?: number): string {
	const oneLine = command.replace(/\s+/g, " ").trim();
	const shown = oneLine.length > 88 ? `${oneLine.slice(0, 87)}…` : oneLine;
	// The call's timeout still applies after the handoff, and the model cannot see that anywhere else.
	// Measured: two jobs died at 121 s and the model read it as "the command failed" both times.
	const deadline =
		timeoutSeconds && timeoutSeconds > 0
			? ` (killed by the call timeout at ${timeoutSeconds}s if still running)`
			: "";
	// The one moment the model is thinking about this job's lifetime is the moment it gets the pointer
	// back. Measured across every transcript on this machine: 1 of 69,124 shell calls passed
	// `background: true`, while 13 of 46 timed-out jobs had detached a process with `nohup … &` and
	// then been killed by a 120 s default. The guideline exists in the prompt, but by the time the
	// model is reading this pointer the relevant context is `this command is still running`.
	const backgroundHint = detachesShape(command)
		? `This command detached a process. If it is meant to stay up, pass \`background: true\` next time — no default timeout is applied to it.`
		: undefined;
	return [
		``,
		`Running in background as ${id} (${shown}).`,
		`It reaches you when it ends: a steer at your next tool step, or a new turn once you have ended yours.`,
		`Full output: ${shellReadablePath(logPath)}${deadline}`,
		...(backgroundHint ? [backgroundHint] : []),
		// Points at the action instead of re-stating the prohibition. `do not re-run it` stays: that is
		// about side effects, not about waiting, and `jobs wait` cannot prevent it.
		`To wait: \`jobs\` with \`action: "wait"\`. Do not poll it, and do not re-run it.`,
	].join("\n");
}

/**
 * A path the harness's shell can read literally.
 *
 * Git Bash translates POSIX paths to Windows ones itself, so `/c/Users/x` is both valid and immune
 * to the backslash-eating that mangles `C:\Users\x`. Left alone on POSIX, where it already is one.
 */
export function shellReadablePath(path: string): string {
	if (process.platform !== "win32") return path;
	const drive = /^([A-Za-z]):[\\/](.*)$/.exec(path);
	if (!drive) return path;
	return `/${drive[1]!.toLowerCase()}/${drive[2]!.replace(/\\/g, "/")}`;
}

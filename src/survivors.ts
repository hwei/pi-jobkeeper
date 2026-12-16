/**
 * Orphan cleanup: find processes a job left behind after `taskkill /T` gave up.
 *
 * Why this is needed even though `killTree` is honest:
 *
 *   Measured on a 220-job session, `job-54` ran `nohup python Tools/device_debug/serve_overlay.py
 *   … --port 8766 > log 2>&1 & sleep 12; tail …`. It timed out at 121 s, `taskkill /F /T` reported
 *   `unverified` because the Python child had re-parented past the shell, and :8766 stayed held.
 *   Every later verification round then failed on a busy port, and the model spent a manual
 *   `Get-NetTCPConnection -LocalPort 8766` + `Stop-Process` hunt — five PIDs deep — each round.
 *
 *   The same command shape written as `(nohup … &); for i in …` exited 0 and left the server
 *   behind too, so "only scan after a timeout" would have missed most of them. The gate is the
 *   command shape, not the verdict.
 *
 * `unverified` is the truthful verdict. It is not an actionable one. This turns it into one.
 *
 * ## Two tiers, because the cheap one is usually enough
 *
 * Orphans in practice hold a **port** — that is exactly what makes them painful. And on Windows
 * the cost difference between the two ways to find them is 20x, measured on this machine:
 *
 *   - `netstat -ano -p TCP`                                   54 ms
 *   - `Get-CimInstance Win32_Process | ConvertTo-Json`      1094 ms
 *
 * So a command that names a port gets a `netstat` lookup for that port only. Everything else that
 * could have detached falls back to the process table. In the measured session that sends 13 of 22
 * candidates down the 54 ms path.
 *
 * There is no exact mechanism short of a Job Object (`JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE` +
 * `TerminateJobObject`), which needs a native addon or an install-time helper. The heuristic here is
 * deliberately conservative: it requires *distinctive* tokens from the command line to match, so it
 * cannot mistake a sibling job for a survivor of this one; it never reports a process older than the
 * job that supposedly spawned it; and it never reports the extension host or its ancestors.
 */

import { spawn } from "node:child_process";

/**
 * Written into the command line of the process-table probe `listProcesses` spawns, so its own
 * process can never be matched as a survivor. Measured 2026-12-15 (job-6 in 01a27861): the probe
 * ran the same `Get-CimInstance Win32_Process` script the job had just run, shared both tokens, and
 * was reported back to the model as a leaked process — `jobs kill job-6 force=true` pointed at
 * jobkeeper's own scanner.
 */
export const SURVIVOR_PROBE_MARKER = "pi-jobkeeper-process-scan";

export interface ProcessSurvivor {
	pid: number;
	command: string;
	/** The port the survivor is listening on, when it was found that way. */
	port?: number;
}

interface SnapshotRow {
	pid: number;
	parentPid: number;
	createdAt: number;
	command: string;
}

/**
 * Shell keywords, builtins and launcher names. Matching one of these proves nothing: every job in a
 * session whose command starts with `cd /f/C3/…` would match every other job's `cd`.
 */
const GENERIC = new Set([
	"bash", "bash.exe", "sh", "sh.exe", "cmd", "cmd.exe", "powershell", "powershell.exe", "pwsh",
	"pwsh.exe", "nohup", "nohup.exe", "python", "python.exe", "python3", "python3.exe", "node",
	"node.exe", "bun", "bun.exe", "npm", "npm.cmd", "pnpm", "pnpm.cmd", "yarn", "yarn.cmd", "git",
	"git.exe", "timeout", "timeout.exe", "start", "env", "exec", "sudo", "setsid", "cd", "export",
	"set", "unset", "source", "echo", "printf", "test", "true", "false", "exit", "sleep", "tail",
	"head", "cat", "grep", "sed", "awk", "curl", "wget", "adb", "adb.exe", "make", "mkdir", "rm",
	"cp", "mv", "ls", "for", "while", "do", "done", "if", "then", "else", "fi", "in", "and", "or",
	"not", "disown",
]);

/** A leftover line of a shell command that is not a usable token. */
const NOT_A_TOKEN = /^[-=&|<>%$(){}[\],:;'"`\\/]+$/;

/**
 * The command with heredoc bodies blanked out, for everything that must not be fooled by payloads.
 *
 * Only **heredocs** are removed here, not quoted strings. That distinction is load-bearing:
 *
 *   - A heredoc body is inert for both purposes. `python - <<'PY' … &amp; … PY` starts no process from
 *     that `&`, and no token inside it identifies the worker either. Measured: 9 of 22 candidate
 *     jobs in one session were heredoc payloads containing XML.
 *   - A quoted string is inert only for **operator** detection. `echo "a & b"` backgrounds nothing,
 *     but `nohup python "Tools/device_debug/serve_overlay.py" &` names exactly the file that makes a
 *     survivor identifiable. Blanking quotes there made `distinctiveTokens` return `[]` and tier 2
 *     match nothing — a real regression, caught by comparing quoted and unquoted spellings.
 */
export function stripInertText(command: string): string {
	let out = "";
	let i = 0;
	while (i < command.length) {
		// Heredoc: `<<'TAG'`, `<<"TAG"`, `<<TAG`. Skip through the terminator line.
		if (command[i] === "<" && command[i + 1] === "<" && command[i + 2] !== "<") {
			let j = i + 2;
			if (command[j] === "-") j++;
			while (j < command.length && /\s/.test(command[j]!)) j++;
			const quote = command[j] === "'" || command[j] === '"' ? command[j] : undefined;
			if (quote) j++;
			const start = j;
			while (j < command.length && /[A-Za-z0-9_]/.test(command[j]!)) j++;
			const tag = command.slice(start, j);
			if (quote && command[j] === quote) j++;
			if (!tag) {
				i++;
				continue;
			}
			out += "<<TAG";
			const newline = command.indexOf("\n", j);
			if (newline === -1) return out;
			const end = new RegExp(`(?:^|\\n)${tag.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*(?:\\n|$)`);
			const match = end.exec(command.slice(newline));
			if (!match) return out;
			i = newline + match.index + match[0].length;
			continue;
		}
		out += command[i];
		i++;
	}
	return out;
}

/**
 * The command with heredoc bodies **and quoted strings** blanked, for operator detection only.
 *
 * `echo "a & b"` contains no background operator, and `2>&1` is a redirect rather than one. Both
 * are false positives that would cost a 1 s process-table scan; the first also risks a wrong kill.
 * Never use this to extract identities — see `stripInertText`.
 */
export function stripOperatorsInert(command: string): string {
	const text = stripInertText(command);
	let out = "";
	let i = 0;
	while (i < text.length) {
		const char = text[i];
		// Single quotes cannot contain escapes in POSIX shell: everything up to the next `'` is inert.
		if (char === "'" || char === '"') {
			const close = text.indexOf(char, i + 1);
			if (close === -1) return out;
			out += char + char;
			i = close + 1;
			continue;
		}
		out += char;
		i++;
	}
	return out;
}

/**
 * The identifying part of a path token.
 *
 * The whole path is the wrong unit in both directions:
 *
 *   - `/f/C3/c3-client-tree4` is a `cd` target shared by every job in a repo, so matching it proves
 *     nothing — it would let one job's `kill force` take a sibling's server.
 *   - `Tools/device_debug/serve_overlay.py` is exactly the thing that identifies the worker, and
 *     dropping it (as the first version did) made a real orphan scan find nothing at all.
 *
 * So a path contributes its **basename**, and only when that basename looks like a file. A bare
 * directory (`c3-client-tree4`) contributes nothing.
 */
function pathToken(token: string): string | undefined {
	const looksLikePath = token.startsWith("/") || /^[A-Za-z]:[\\/]/.test(token) || /[\\/]/.test(token);
	if (!looksLikePath) return undefined;
	const parts = token.split(/[\\/]/).filter(Boolean);
	const base = parts.at(-1);
	if (!base) return undefined;
	// A directory name is not a worker identity; a file name with an extension (or a long, dotted
	// name) is.
	if (!/[.]/.test(base) || base.length < 4) return undefined;
	if (GENERIC.has(base.toLowerCase())) return undefined;
	return base;
}

/**
 * The distinctive words in a command line.
 *
 * `serve_overlay.py`, `8766` survive; `cd`, `python`, `bash`, `export`, `--port` and every flag
 * spelling that is too short to be identifying do not. Two of these must match before a process is
 * called a survivor, which is what stops one job's leftovers from being attributed to another job
 * that ran in the same directory.
 */
export function distinctiveTokens(command: string): string[] {
	const found = new Set<string>();
	for (const raw of stripInertText(command).split(/[\s;&|()<>{}[\]]+/)) {
		// A quoted path keeps its quotes in this text (only heredocs are blanked), and a token with a
		// trailing `"` matches nothing in a real command line.
		const token = raw.replace(/^\d*>>?&?/, "").replace(/^["'`]+|["'`]+$/g, "").trim();
		if (!token) continue;
		if (NOT_A_TOKEN.test(token)) continue;
		// A flag *name* is not an identity: `--port` appears on every server ever started. Its value
		// is (`8766` below). Same for `--patch`, `--res-url`, `-m`.
		if (token.startsWith("-")) continue;
		// A path contributes its basename, or nothing at all. `/f/C3/c3-client-tree4` must not fall
		// through to the plain-token branch: it is a `cd` target shared by every job in the repo.
		if (token.startsWith("/") || /^[A-Za-z]:[\\/]/.test(token) || /[\\/]/.test(token)) {
			const fromPath = pathToken(token);
			if (fromPath) found.add(fromPath);
			continue;
		}
		// A bare number is not an identity. A port is: `--port 8766` is what distinguishes two runs
		// of the same server, which is the whole `serve_overlay.py` problem.
		if (/^\d+$/.test(token)) {
			if (token.length >= 4) found.add(token);
			continue;
		}
		if (token.length < 6) continue;
		if (GENERIC.has(token.toLowerCase())) continue;
		found.add(token);
	}
	return [...found];
}

/**
 * Ports the command is likely to listen on.
 *
 * Deliberately narrow: `--port 8766`, `--port=8766`, `PORT=8766`, and a literal `:8766` in a URL or
 * bind address. A bare four-digit number is *not* enough — it would turn a timestamp or a byte count
 * into a netstat lookup. Range-checked because `--port 1` is valid and `12345` in a URL path is not
 * a port.
 */
export function declaredPorts(command: string): number[] {
	const text = stripInertText(command);
	const found = new Set<number>();
	for (const match of text.matchAll(/(?:--port[=\s]+|--listen[=\s]+|\bPORT=)(\d{2,5})\b/gi)) {
		const port = Number(match[1]);
		if (port > 0 && port < 65_536) found.add(port);
	}
	for (const match of text.matchAll(/(?:127\.0\.0\.1|localhost|0\.0\.0\.0):(\d{2,5})\b/g)) {
		const port = Number(match[1]);
		if (port > 0 && port < 65_536) found.add(port);
	}
	return [...found];
}

/**
 * Whether this command could plausibly leave a process behind.
 *
 * Only these are worth any scan at all. A plain `make` that ran to completion under a shell has no
 * way to detach a grandchild, and a `taskkill /T` on it is already conclusive.
 *
 * Measured on the 220-job session: 22 candidates by this test, and 9 of those were heredoc payloads
 * (`&amp;` in XML) before `stripInertText` existed.
 */
export function mayHaveDetached(command: string): boolean {
	return process.platform === "win32" && detachesShape(command);
}

/**
 * The shape test behind `mayHaveDetached`, without the platform gate.
 *
 * The scan only runs on Windows (that is where a shell cannot see its grandchildren), but the same
 * shape is what makes `background: true` the right choice anywhere: `nohup`, `start /b` and a bare
 * `&` all mean "this outlives the shell". Used for the handoff hint.
 */
export function detachesShape(command: string): boolean {
	const text = stripOperatorsInert(command);
	// `nohup` and `start` are explicit detach requests.
	if (/\bnohup\b/.test(text)) return true;
	if (/\bstart\s+\/\w/.test(text)) return true;
	// A shell background operator, told apart from `&&` and from redirects (`2>&1`, `&>file`).
	// Strip the redirect forms first, then `&&`; anything `&` left is a background operator.
	const withoutRedirects = text.replace(/\d*>&\d*/g, " ").replace(/&>/g, " ");
	const withoutAndAnd = withoutRedirects.replace(/&&/g, " ");
	// A background operator follows a command, not a statement boundary: `cmd &` is a detach, but
	// PowerShell's call operator (`& powershell.exe`, `$x = & cmd`, `...; & cmd`) has no command
	// token before it. Treating that `&` as a detach cost a 1.1 s process-table scan and produced
	// a false "this command detached a process" hint (job-6, 2026-12-15).
	if (/[^\s;&|={}(][ \t]*&(?=\s|$)/.test(withoutAndAnd)) return true;
	// `( … & )` and `$( … & )`: the operator is there, possibly without surrounding whitespace
	// once quotes are involved.
	return /[^\s;&|={}(][ \t]*&[ \t]*\)/.test(withoutAndAnd);
}

/** Every process on the machine, or an empty list when Windows cannot be asked. */
async function listProcesses(): Promise<SnapshotRow[]> {
	if (process.platform !== "win32") return [];
	// `-NoProfile` and `-NonInteractive` keep this from loading a user profile into a 1 s call, and
	// `ConvertTo-Json -Compress` keeps it to one parse instead of a table to scrape.
	// Measured on this machine: 560 processes, ~1.1 s, ~220 KB.
	const script = [
		`# ${SURVIVOR_PROBE_MARKER}`,
		"$ErrorActionPreference='Stop'",
		"try { [Console]::OutputEncoding=[System.Text.Encoding]::UTF8 } catch {}",
		"Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,CreationDate,CommandLine | ConvertTo-Json -Compress",
	].join("\n");
	let probePid: number | undefined;
	const stdout = await new Promise<string>((resolve) => {
		const child = spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], {
			windowsHide: true,
			stdio: ["ignore", "pipe", "ignore"],
		});
		probePid = child.pid;
		let out = "";
		child.stdout?.on("data", (chunk: Buffer) => (out += chunk.toString("utf8")));
		child.once("error", () => resolve(""));
		child.once("close", () => resolve(out));
	});
	if (!stdout) return [];
	let parsed: unknown;
	try {
		parsed = JSON.parse(stdout);
	} catch {
		return [];
	}
	const rows = Array.isArray(parsed) ? parsed : [parsed];
	const out: SnapshotRow[] = [];
	for (const row of rows as Record<string, unknown>[]) {
		const pid = Number(row.ProcessId);
		if (!Number.isFinite(pid) || pid <= 0) continue;
		if (pid === probePid) continue;
		out.push({
			pid,
			parentPid: Number(row.ParentProcessId ?? 0) || 0,
			// `/Date(1793952455109)/` from CIM; 0 when it is absent.
			createdAt: Number(/\d+/.exec(String(row.CreationDate ?? ""))?.[0] ?? 0) || 0,
			command: String(row.CommandLine ?? ""),
		});
	}
	return out;
}

/**
 * Pids listening on a port, via `netstat -ano -p TCP`.
 *
 * 54 ms measured against 1094 ms for the process table, which is what makes the port tier worth
 * having. `netstat` writes in the console's OEM code page, but only the numeric columns are read,
 * so the localised header cannot hurt anything.
 *
 * The command line is deliberately *not* looked up here. Doing so costs another PowerShell start
 * (measured: 56 ms became 904 ms for one pid), and for a port hit the pid is the answer — the model
 * needs to kill it, not to read what it is. `jobs log` still shows the full command when asked.
 */
async function listenersOn(port: number): Promise<number[]> {
	const stdout = await new Promise<string>((resolve) => {
		const child = spawn("netstat", ["-ano", "-p", "TCP"], {
			windowsHide: true,
			stdio: ["ignore", "pipe", "ignore"],
		});
		let out = "";
		child.stdout?.on("data", (chunk: Buffer) => (out += chunk.toString("latin1")));
		child.once("error", () => resolve(""));
		child.once("close", () => resolve(out));
	});
	const pids = new Set<number>();
	for (const line of stdout.split(/\r?\n/)) {
		// Columns: Proto  Local  Foreign  State  PID. Only LISTENING holds a port against reuse.
		const cols = line.trim().split(/\s+/);
		if (cols.length < 5) continue;
		const [proto, local, , state, pid] = cols;
		if (proto?.toUpperCase() !== "TCP") continue;
		if (state?.toUpperCase() !== "LISTENING") continue;
		if (!local?.endsWith(`:${port}`)) continue;
		const value = Number(pid);
		if (Number.isFinite(value) && value > 0) pids.add(value);
	}
	return [...pids];
}

/** Pids of this process and everything above it: the extension host must never report itself. */
function ownChain(rows: readonly SnapshotRow[]): Set<number> {
	const byPid = new Map(rows.map((row) => [row.pid, row]));
	const chain = new Set<number>();
	let pid: number | undefined = process.pid;
	while (pid && pid > 0 && !chain.has(pid)) {
		chain.add(pid);
		pid = byPid.get(pid)?.parentPid;
	}
	return chain;
}

export interface SurvivorQuery {
	command: string;
	/** When the job started. A process older than this did not come from this job. */
	startedAt: number;
	/** Pids that already belong to a live job: never claim another job's child. */
	excludePids?: ReadonlySet<number>;
}

/**
 * Processes that look like they came from `command` and are still running, found by command line.
 *
 * Conservative on purpose; a false positive here would kill an unrelated process, which is worse
 * than a missed orphan.
 */
export function findSurvivors(query: SurvivorQuery, rows: readonly SnapshotRow[]): ProcessSurvivor[] {
	const tokens = distinctiveTokens(query.command);
	if (tokens.length < 2) return [];
	// A port is the thing that makes two runs of the same server different, and it is exactly the
	// resource that stayed busy in the measured incident. If the job named ports, a candidate that
	// does not carry the same one is a *different* server: `serve_overlay.py … --port 9001` shares
	// the script name and the patch path with `--port 8766`, and matching on those alone would let
	// one job's `kill force` take the other's.
	const requiredPorts = tokens.filter((token) => /^\d{4,}$/.test(token));
	const skip = ownChain(rows);
	const matches: ProcessSurvivor[] = [];
	for (const row of rows) {
		if (skip.has(row.pid)) continue;
		if (query.excludePids?.has(row.pid)) continue;
		if (!row.command) continue;
		// jobkeeper's own process-table probe describes itself with the same CIM cmdlet names a job
		// may have used. The marker excludes every concurrent probe, not just this call's pid.
		if (row.command.includes(SURVIVOR_PROBE_MARKER)) continue;
		// A process created before the job cannot be its child. The slack covers clock skew between
		// CIM's CreationDate and our Date.now(); re-parented grandchildren are still created after.
		if (row.createdAt > 0 && row.createdAt < query.startedAt - 5_000) continue;
		const lower = row.command.toLowerCase();
		if (requiredPorts.some((port) => !lower.includes(port))) continue;
		let hits = 0;
		for (const token of tokens) {
			if (lower.includes(token.toLowerCase())) hits++;
		}
		// Two distinctive tokens, not one: a single shared fragment matches every job that touched
		// the same file or ran in the same directory.
		if (hits < 2) continue;
		matches.push({ pid: row.pid, command: row.command.replace(/\s+/g, " ").trim().slice(0, 300) });
	}
	return matches;
}

/** True when `pid` exists and is not one of ours. Cheap liveness check for the port tier. */
function alive(pid: number): boolean {
	if (pid === process.pid) return false;
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "EPERM";
	}
}

/**
 * Find survivors for a job, cheap tier first. Never throws: a scan failure means "no answer", not a
 * failed job.
 *
 * Tier 1 — the command named a port: ask `netstat` who is listening on it. 54 ms, and it answers the
 * exact question ("is my server still up?"), so a hit is reported even though the pid's command line
 * may not mention the job at all (a `python.exe` wrapper around a script is normal).
 *
 * Tier 2 — no port, but the command could detach: fall back to the process table and match command
 * lines, 1.1 s. This is the path for `nohup` of something with no port, and for a job whose port was
 * passed through a variable we cannot resolve.
 *
 * `excludePids` is every pid a live job still owns. Without it, a `sleep 60` job's own shell would
 * be reported as a survivor of the `nohup … &` job next to it, and `jobs kill --force` would then
 * kill work the model is waiting for.
 */
export async function scanSurvivors(query: SurvivorQuery): Promise<ProcessSurvivor[]> {
	try {
		const ports = declaredPorts(query.command);
		if (ports.length > 0) {
			const hits: ProcessSurvivor[] = [];
			for (const port of ports) {
				for (const pid of await listenersOn(port)) {
					if (query.excludePids?.has(pid)) continue;
					if (!alive(pid)) continue;
					// No command line on purpose: see `listenersOn`. The port *is* the identity here.
					hits.push({ pid, command: `listening on :${port}`, port });
				}
			}
			// A port lookup that finds nothing is a real answer, not a reason to spend 1.1 s on the
			// process table: the thing this job would have held is not held.
			return hits;
		}
		const rows = await listProcesses();
		if (rows.length === 0) return [];
		return findSurvivors(query, rows);
	} catch {
		return [];
	}
}

/**
 * Kill survivors with `taskkill /F /T`, returning the ones that are still there afterwards.
 *
 * Same reasoning as `killTree`: `/T` catches whatever is still parented, and whatever is left is
 * reported rather than assumed dead. The kills run concurrently for the same reason `taskkill`
 * itself is asynchronous: a `kill --force` reaping five pids used to block the event loop for
 * 5 s, and a timeout burst made that worse because every timed-out job reaped its own set.
 */
export async function killSurvivors(survivors: readonly ProcessSurvivor[]): Promise<ProcessSurvivor[]> {
	await Promise.all(
		survivors.map(
			(survivor) =>
				new Promise<void>((resolve) => {
					// `stdio: ignore` keeps taskkill's OEM-coded output from being decoded; only the status
					// is used, and the localised text would be mojibake on any non-English Windows.
					const child = spawn("taskkill", ["/F", "/T", "/PID", String(survivor.pid)], {
						stdio: ["ignore", "ignore", "ignore"],
						windowsHide: true,
					});
					const timer = setTimeout(() => {
						try {
							child.kill("SIGKILL");
						} catch {
							// Already gone.
						}
						resolve();
					}, 10_000);
					timer.unref?.();
					child.once("error", () => {
						clearTimeout(timer);
						resolve();
					});
					child.once("close", () => {
						clearTimeout(timer);
						resolve();
					});
				}),
		),
	);
	const remaining = survivors.filter((survivor) => alive(survivor.pid));
	return remaining;
}

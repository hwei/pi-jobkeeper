/**
 * pi-jobkeeper — keep the turn moving.
 *
 * One idea: a shell command must never hold the turn open for longer than a few seconds. If it is
 * still running after the grace period it becomes a job with a pointer, and its completion reaches
 * the model as a steer at the next tool step.
 *
 * This replaces pi's `bash` tool definition but reuses pi's implementation, only swapping
 * `operations.exec`. Truncation, `full_output_path`, rendering, `shellPath` and
 * `shellCommandPrefix` all keep behaving exactly as pi documents them.
 */

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { createBashToolDefinition, createPowerShellToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { JobStore, describeDuration, type JobRecord } from "./jobstore.ts";
import {
	bashSpawner,
	createJobkeeperOperations,
	DEFAULT_GRACE_MS,
	DEFAULT_POWERSHELL_GRACE_MS,
	powershellSpawner,
	shellReadablePath,
} from "./operations.ts";
import { detectPureWait, pureWaitRefusal } from "./waitguard.ts";
import {
	applyTimeoutPolicy,
	policyIsConfigured,
	resolveTimeoutPolicy,
	timeoutGuideline,
} from "./timeout.ts";

export interface JobkeeperOverrides {
	/** Grace before a bash command becomes a job. Default 5 s. */
	graceMs?: number;
	/** Grace before a powershell command becomes a job. Default 10 s: its median is 2.0 s. */
	powershellGraceMs?: number;
	/** Where job state lives. Default `~/.pi/agent/jobkeeper`. */
	root?: string;
}

/** One result shape for the `jobs` tool, so both branches typecheck as one type. */
interface JobsResult {
	content: { type: "text"; text: string }[];
	details: { action: "list" | "log" | "kill"; id: string };
}

/** Modes that stay alive after a run. Print and JSON do not: the process ends with the prompt, so
 * a job could never report back and a wake could never be delivered. */
const isLive = (ctx: ExtensionContext) => ctx.mode === "tui" || ctx.mode === "rpc";

export default function jobkeeperExtension(pi: ExtensionAPI, overrides: JobkeeperOverrides = {}) {
	const graceMs = overrides.graceMs ?? DEFAULT_GRACE_MS;
	const powershellGraceMs = overrides.powershellGraceMs ?? DEFAULT_POWERSHELL_GRACE_MS;
	/** Read once at load; `getSettings()` is best effort and the values do not change mid-session. */
	const settingsSnapshot = (): Record<string, unknown> => {
		try {
			return pi.getSettings() as Record<string, unknown>;
		} catch {
			return {};
		}
	};
	const timeoutPolicy = resolveTimeoutPolicy(settingsSnapshot());
	let timeoutGuidelineShown = false;
	let store: JobStore | undefined;
	let sessionId = "session";
	let ctxRef: ExtensionContext | undefined;
	let shutDown = false;

	const log = (message: string) => {
		if (shutDown) return;
		try {
			pi.appendEntry("jobkeeper-log", { message, at: Date.now() });
		} catch {
			// Logging must never break a session.
		}
	};

	/** Build the store for the current session, once. */
	const ensureStore = (ctx: ExtensionContext): JobStore => {
		ctxRef = ctx;
		sessionId = ctx.sessionManager.getSessionId() || "session";
		store ??= new JobStore(
			{
				sessionId: () => sessionId,
				wake: (record, text) => deliver(record, text),
				log,
			},
			overrides.root,
		);
		return store;
	};

	/**
	 * Hand a finished job to the model.
	 *
	 * `steer` is the whole point: a `followUp` is drained only after the agent loop ends, so a job
	 * that finished mid-run was announced 148 s late and started an extra run afterwards (measured,
	 * session 01a1aecd). A steer is drained at the next tool step of the same run, and when the
	 * model has settled it starts a turn on its own.
	 */
	const deliver = (record: JobRecord, text: string) => {
		if (shutDown || !ctxRef) return;
		pi.sendMessage(
			{
				customType: "jobkeeper",
				content: text,
				display: true,
				details: { id: record.id, state: record.state, exitCode: record.exitCode },
			},
			{ triggerTurn: true, deliverAs: "steer" },
		);
	};

	/**
	 * Enforce the default and cap on every shell call, in **every** mode.
	 *
	 * This is registered outside the live-mode branch on purpose. In `pi -p` jobkeeper installs no
	 * tools at all (no delivery channel), so without this a hung command there would have no timeout
	 * whatsoever — a regression against the extension this replaces, which ran everywhere.
	 */
	pi.on("tool_call", (event) => {
		if (event.toolName !== "bash" && event.toolName !== "powershell") return;
		const input = event.input as { timeout?: unknown };
		input.timeout = applyTimeoutPolicy(input.timeout, timeoutPolicy);
	});

	pi.on("session_start", async (event, ctx) => {
		ctxRef = ctx;
		shutDown = false;

		// Print and JSON mode end with the run. Withhold the bash override instead of installing one
		// that could never report: an absent override needs no refusal, and it cannot trap a job in
		// a process that is about to exit.
		if (!isLive(ctx)) {
			log("jobkeeper idle in print/json mode: timeout guard only, no job tools");
			tellModelAboutTimeouts();
			return;
		}

		const s = ensureStore(ctx);
		s.reconcile();
		registerBash(s);
		registerPowerShell(s);
		registerJobsTool(s);
		tellModelAboutTimeouts();
	});

	/** Tell the model the default exists, so it knows to opt into a longer one when it needs to. */
	function tellModelAboutTimeouts(): void {
		// Registered once at load, not per session: a listener added inside `session_start` would be
		// added again on every reload and push duplicate guidelines into the prompt.
		if (timeoutGuidelineShown) return;
		timeoutGuidelineShown = true;
		if (!policyIsConfigured(settingsSnapshot())) return;
		const guideline = timeoutGuideline(timeoutPolicy);
		pi.on("before_agent_start", (event) => {
			const guidelines = event.systemPromptOptions.promptGuidelines;
			if (Array.isArray(guidelines) && !guidelines.some((g) => g.startsWith("Shell tools (bash, powershell) apply a timeout")))
				guidelines.push(guideline);
		});
	}

	/**
	 * Install the `bash` override.
	 *
	 * Reuses pi's own definition so truncation, `full_output_path`, rendering and the
	 * `shellCommandPrefix` all keep behaving exactly as pi documents them, and swaps only the
	 * executor underneath.
	 */
	function registerBash(s: JobStore): void {
		const settings = pi.getSettings() as { shellPath?: string };
		const operations = createJobkeeperOperations(
			{ store: s, graceMs, ...(settings.shellPath ? { shellPath: settings.shellPath } : {}) },
			bashSpawner(settings.shellPath),
		);
		const base = createBashToolDefinition(ctxRef?.cwd ?? process.cwd(), {
			operations,
			...(settings.shellPath ? { shellPath: settings.shellPath } : {}),
		});

		pi.registerTool({
			...base,
			name: "bash",
			label: "bash (jobkeeper)",
			description:
				base.description +
				` A command still running after ${Math.round(graceMs / 1000)} s returns a job id instead of blocking; ` +
				"you are told when it ends.",
			promptGuidelines: [
				...(base.promptGuidelines ?? []),
				`A command still running after ${Math.round(graceMs / 1000)} s returns a job id and keeps running. Its completion reaches you as a steer at your next tool step, or a new turn once you have ended yours.`,
				"Do not poll a job with tail, grep or sleep, and do not re-run it. If nothing else needs doing, end your turn.",
				"Never use `sleep` to wait for something. Start the work and let the wake come to you.",
			],
			async execute(toolCallId, params, signal, onUpdate, ctx) {
				ctxRef = ctx;
				// A wait for a job that is already running is refused rather than run: it would hold
				// every completion, the next step and user input behind it, and end nothing.
				const wait = detectPureWait(String(params.command ?? ""));
				if (wait) {
					const running = s.running();
					if (running.length > 0) {
						// `details` must stay `BashToolDetails`-shaped: pi renders a bash result through
						// the same component whatever the outcome, and an unrelated shape breaks it.
						return {
							content: [{ type: "text" as const, text: pureWaitRefusal(wait, running) }],
							details: undefined,
							isError: true,
						};
					}
				}
				return base.execute(toolCallId, params, signal, onUpdate, ctx);
			},
		});
	}

	/**
	 * Install the `powershell` override.
	 *
	 * Same grace race as bash, but the launch goes through `powershellSpawner` so the UTF-8
	 * preamble survives, and the grace is longer: measured over this machine's history, powershell
	 * has a 2.0 s median against bash's 0.4 s, and 31.8% of calls exceed 5 s. A 5 s grace would turn
	 * a third of them into jobs; 10 s covers about 78%.
	 */
	function registerPowerShell(s: JobStore): void {
		const operations = createJobkeeperOperations(
			{ store: s, graceMs: powershellGraceMs },
			powershellSpawner(),
		);
		const base = createPowerShellToolDefinition(ctxRef?.cwd ?? process.cwd(), { operations });

		pi.registerTool({
			...base,
			name: "powershell",
			label: "powershell (jobkeeper)",
			description:
				base.description +
				` A command still running after ${Math.round(powershellGraceMs / 1000)} s returns a job id instead of blocking; ` +
				"you are told when it ends.",
			promptGuidelines: [
				...(base.promptGuidelines ?? []),
				`A PowerShell command still running after ${Math.round(powershellGraceMs / 1000)} s returns a job id and keeps running. Its completion reaches you as a steer at your next tool step.`,
				"Do not poll a job with tail, grep or sleep, and do not re-run it. Use `jobs` to inspect or kill it.",
			],
			async execute(toolCallId, params, signal, onUpdate, ctx) {
				ctxRef = ctx;
				return base.execute(toolCallId, params, signal, onUpdate, ctx);
			},
		});
	}

	/**
	 * `jobs` — read-only state for a job the model already has a pointer to.
	 *
	 * This exists for the moment the pointer is not enough: `list` after a reload, `log` when the
	 * wake's last few lines are not the part that matters. It deliberately cannot start anything, so
	 * it never becomes an alternative way to run a command and never competes with `bash`.
	 */
	function registerJobsTool(s: JobStore): void {
		pi.registerTool({
			name: "jobs",
			label: "Jobs",
			description:
				"Background jobs started by bash or powershell in this session. " +
				"`list` shows them, `log` shows one job's tail, `kill` stops one that is still running. " +
				"It cannot start commands or wait for anything.",
			promptSnippet: "Inspect or kill background shell jobs",
			promptGuidelines: [
				"A job's completion reaches you by itself; call `jobs` only when you genuinely need more than the pointer gave you.",
				"`jobs list` twice in a row returns the same thing for a finished job. Nothing new to learn: end your turn instead.",
				"`jobs kill` is for a job that is wrong or no longer wanted. Killing one you are waiting for is not faster than the wake.",
			],
			parameters: Type.Object({
				action: Type.Union([Type.Literal("list"), Type.Literal("log"), Type.Literal("kill")], {
					description: '"list" every job, "log" the tail of one, "kill" a running one.',
				}),
				id: Type.Optional(Type.String({ description: 'Job id for "log" or "kill", e.g. "job-1".' })),
				lines: Type.Optional(Type.Number({ description: 'For "log": how many trailing lines. Default 40, max 200.' })),
			}),
			async execute(_toolCallId, params) {
				// Every branch returns one result shape; a tool's details type must be a single type.
				if (params.action === "list") {
					const result: JobsResult = {
						content: [{ type: "text", text: s.listText() }],
						details: { action: "list", id: "" },
					};
					return result;
				}

				const id = params.id?.trim();
				if (!id) throw new Error(`action "${params.action}" needs an \`id\`, e.g. "job-1".`);
				const record = s.get(id);
				if (!record) {
					const known = s.all().map((job) => job.id);
					throw new Error(`No job ${id}. Known: ${known.length ? known.join(", ") : "none"}.`);
				}

				if (params.action === "kill") {
					if (record.state !== "running") {
						const result: JobsResult = {
							content: [{ type: "text", text: `${id} is already ${record.state}; nothing to kill.` }],
							details: { action: "kill", id },
						};
						return result;
					}
					const outcome = await s.kill(id);
					// Say what was actually observed. "unverified" on Windows means nothing visible survived
					// but taskkill cannot see a child that re-parented past the shell.
					const result: JobsResult = {
						content: [
							{
								type: "text",
								text: `Killed ${id}: ${outcome.verdict}. ${outcome.detail}`,
							},
						],
						details: { action: "kill", id },
					};
					return result;
				}

				const lines = s.tail(id, Math.min(params.lines ?? 40, 200));
				const truncated = record.logTruncated ? " [log truncated at the size budget]" : "";
				// Same honesty rule as `jobs list`: a finished job whose end is unknown (an older sidecar
				// without `endedAt`) says so instead of reporting `after 0s`.
				const head =
					record.state === "running"
						? `${record.id} ${describeDuration(record)}${truncated}: ${lines.length} line(s) so far`
						: `${record.id} ${describeDuration(record)}${truncated}`;
				// "(no output)" on a running job reads as "this command produced nothing". Say which of
				// the two it is: nothing yet, or nothing at all.
				const body =
					lines.length > 0
						? lines.join("\n")
						: record.state === "running"
							? "(no output yet — the job is still running)"
							: "(no output)";
				const result: JobsResult = {
					content: [
						{
							type: "text",
							text: [head, `log: ${shellReadablePath(s.logPath(id))}`, body].join("\n"),
						},
					],
					details: { action: "log", id },
				};
				return result;
			},
		});
	}

	pi.on("session_shutdown", async () => {
		// A session shutdown must not leave a job writing to the repo. This is the one place where
		// killing is right: the process is going away, so nothing could ever report the outcome.
		const s = store;
		if (s) {
			await s.shutdown();
			s.clearFiles();
		}
		shutDown = true;
	});
}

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
import {
	JobStore,
	clampWakeText,
	describeDuration,
	describeSurvivors,
	RETENTION_DAYS,
	type JobRecord,
} from "./jobstore.ts";
import { JobStatusReporter } from "./status.ts";
import {
	bashSpawner,
	createJobkeeperOperations,
	DEFAULT_GRACE_MS,
	DEFAULT_POWERSHELL_GRACE_MS,
	powershellSpawner,
	runWithExecFlags,
	shellReadablePath,
} from "./operations.ts";
import { detectPureWait, pureWaitRefusal } from "./waitguard.ts";
import {
	applyTimeoutPolicyToCall,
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
	details: { action: "list" | "log" | "kill" | "wait"; id: string };
	/** `wait` only: end the run instead of inviting another assistant message. */
	terminate?: boolean;
}

/** Modes that stay alive after a run. Print and JSON do not: the process ends with the prompt, so
 * a job could never report back and a wake could never be delivered. */
const isLive = (ctx: ExtensionContext) => ctx.mode === "tui" || ctx.mode === "rpc";

export default function jobkeeperExtension(pi: ExtensionAPI, overrides: JobkeeperOverrides = {}) {
	const graceMs = overrides.graceMs ?? DEFAULT_GRACE_MS;
	const powershellGraceMs = overrides.powershellGraceMs ?? DEFAULT_POWERSHELL_GRACE_MS;
	let timeoutPolicy = resolveTimeoutPolicy();
	let timeoutGuidance: string | undefined;
	let store: JobStore | undefined;
	let sessionId = "session";
	let ctxRef: ExtensionContext | undefined;
	let shutDown = false;
	const status = new JobStatusReporter(
		process.stdout.isTTY && process.env.PI_PROGRAM_STATUS !== "0"
			? { write: (text) => process.stdout.write(text) }
			: undefined,
	);
	/** Job ids whose completion wake is in flight; paired with `message_start` in FIFO order. */
	const wakeIdsInFlight: string[][] = [];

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
				wake: (records, text) => deliver(records, text),
				log,
				onJobStarted: (record) => status.working(record),
			},
			overrides.root,
		);
		return store;
	};

	/**
	 * Hand one or more finished jobs to the model.
	 *
	 * `steer` is the whole point: a `followUp` is drained only after the agent loop ends, so a job
	 * that finished mid-run was announced 148 s late and started an extra run afterwards (measured,
	 * session <session-id>). A steer is drained at the next tool step of the same run, and when the
	 * model has settled it starts a turn on its own.
	 *
	 * Takes a batch because the store coalesces completions that land together; `details` names every
	 * job in it, so a reload can still resolve each pointer.
	 */
	const deliver = (records: readonly JobRecord[], text: string): boolean => {
		if (shutDown || !ctxRef) return false;
		// Keep a working child record until this message actually lands: the turn may be settled
		// while the completion is queued, and herdr-core would otherwise see only the root `done`.
		status.wakePending(records);
		const ids = records.map((record) => record.id);
		wakeIdsInFlight.push(ids);
		try {
			pi.sendMessage(
				{
					customType: "jobkeeper",
					// Last line of defence: no single injected message may blow the session context.
					content: clampWakeText(text),
					display: true,
					details: {
						ids: records.map((record) => record.id),
						states: records.map((record) => ({ id: record.id, state: record.state, exitCode: record.exitCode })),
					},
				},
				{ triggerTurn: true, deliverAs: "steer" },
			);
		} catch (error) {
			wakeIdsInFlight.pop();
			throw error;
		}
		return true;
	};

	/**
	 * Tell the store a queued wake has landed in the transcript.
	 *
	 * `sendMessage` returns as soon as pi queues the steer; the message itself is drained after the
	 * current assistant turn finishes its tool calls. The store cannot see that boundary, so it keeps
	 * counting the handoff until this fires. `message_start` fires for every message the agent emits,
	 * including the custom one this extension sends, and is registered once at load because a
	 * counter that is never cleared lies in the other direction: claiming a wake is coming when it
	 * arrived minutes ago.
	 */
	const onMessageStart = (event: { message: { role?: string; customType?: string } }) => {
		if (event.message?.role === "custom" && event.message.customType === "jobkeeper") {
			store?.markWakeLanded();
			const landed = wakeIdsInFlight.shift();
			if (landed) status.wakeLanded(landed);
		}
	};
	pi.on("message_start", onMessageStart);

	/**
	 * Enforce the default and cap on every shell call, in **every** mode.
	 *
	 * This is registered outside the live-mode branch on purpose. In `pi -p` jobkeeper installs no
	 * tools at all (no delivery channel), so without this a hung command there would have no timeout
	 * whatsoever — a regression against the extension this replaces, which ran everywhere.
	 */
	pi.on("tool_call", (event) => {
		if (event.toolName !== "bash" && event.toolName !== "powershell") return;
		const input = event.input as { timeout?: unknown; background?: unknown };
		// A `background` call has no deadline unless the model named one: injecting the 120 s default
		// would kill the `vite dev` the model just asked to keep running.
		input.timeout = applyTimeoutPolicyToCall(input.timeout, timeoutPolicy, { background: input.background === true });
	});

	pi.on("before_agent_start", (event) => {
		const guidelines = event.systemPromptOptions.promptGuidelines;
		if (
			timeoutGuidance &&
			Array.isArray(guidelines) &&
			!guidelines.some((line) => line.startsWith("Shell tools (bash, powershell) apply a timeout"))
		) {
			guidelines.push(timeoutGuidance);
		}
	});

	pi.on("session_start", async (_event, ctx) => {
		ctxRef = ctx;
		shutDown = false;
		// pi binds getSettings after the factory returns. Read it before branching on the mode,
		// since print and JSON use the same timeout guard as interactive sessions.
		const settings = pi.getSettings() as Record<string, unknown>;
		timeoutPolicy = resolveTimeoutPolicy(settings);
		timeoutGuidance = policyIsConfigured(settings) ? timeoutGuideline(timeoutPolicy) : undefined;

		// Print and JSON mode end with the run. Withhold the bash override instead of installing one
		// that could never report: an absent override needs no refusal, and it cannot trap a job in
		// a process that is about to exit.
		if (!isLive(ctx)) {
			log("jobkeeper idle in print/json mode: timeout guard only, no job tools");
			return;
		}

		// A reload can leave child records from the previous extension instance in herdr-core.
		status.resetNamespace();
		const s = ensureStore(ctx);
		s.reconcile();
		// Measured on this machine: 150 MB of logs over 52 sessions, never pruned. Runs after
		// `reconcile()` so the current session is already registered and cannot be a victim.
		const pruned = s.pruneOldSessions();
		if (pruned.sessions > 0) {
			log(
				`pruned ${pruned.sessions} session director${pruned.sessions === 1 ? "y" : "ies"} ` +
					`(${(pruned.bytes / (1024 * 1024)).toFixed(1)} MB) older than ${RETENTION_DAYS} days`,
			);
		}
		registerBash(s);
		registerPowerShell(s);
		registerJobsTool(s);
	});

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
				"you are told when it ends. Set `background: true` for a command you already know is long-lived " +
				"(a dev server, a CI build): it becomes a job immediately instead of waiting out the grace.",
			// `background` is an extension-only field. pi's base schema would reject it, so it is added
			// here rather than passed through, and `exec` reads it from the async context.
			//
			// The whole schema is spread and only `properties` is extended. Building a fresh
			// `Type.Object({...base.parameters.properties, …})` would drop `required`, and an
			// `allOf`/`Intersect` would be legal JSON Schema that not every provider accepts for
			// constrained sampling — a bash tool one provider rejects is a bash tool that is gone.
			parameters: {
				...base.parameters,
				properties: {
					...base.parameters.properties,
					background: Type.Optional(
						Type.Boolean({
							description:
								"Return a job id immediately instead of waiting out the grace. For dev servers and CI builds. " +
								"No default timeout is applied unless you pass one.",
						}),
					),
				},
			},
			promptGuidelines: [
				...(base.promptGuidelines ?? []),
				`A command still running after ${Math.round(graceMs / 1000)} s returns a job id and keeps running. Its completion reaches you as a steer at your next tool step, or a new turn once you have ended yours.`,
				// One guideline now, pointing at an action. The old pair of "do not poll" / "never sleep"
				// lines did not work: a 220-job session still produced 64 polling loops and 22 `sleep N;
				// tail …` commands while the prompt said both things. An instruction to *do* something
				// beats a prohibition when the model is about to invent a way to wait.
				"When you need to wait, call `jobs` with `action: \"wait\"`. It returns at once and ends the turn; the wake brings you back. Do not poll with tail/grep/sleep, and do not re-run the command.",
			],
			async execute(toolCallId, rawParams, signal, onUpdate, ctx) {
				ctxRef = ctx;
				const params = rawParams as typeof rawParams & { background?: boolean };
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
				const { background: _background, ...forwarded } = params;
				// The async context is the only way to get this flag to `exec`: the operations contract is
				// pi's, and tool calls in one message run in parallel, so a module variable would race.
				return runWithExecFlags({ background: params.background === true }, () =>
					base.execute(toolCallId, forwarded as typeof rawParams, signal, onUpdate, ctx),
				);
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
				"Do not poll with tail/grep/sleep, and do not re-run it. Use `jobs` to inspect, kill, or `wait`.",
			],
			async execute(toolCallId, params, signal, onUpdate, ctx) {
				ctxRef = ctx;
				return base.execute(toolCallId, params, signal, onUpdate, ctx);
			},
		});
	}

	/**
	 * `jobs` — state for a job the model already has a pointer to, plus the one non-action: `wait`.
	 *
	 * `list`/`log`/`kill` exist for the moment the pointer is not enough: after a reload, or when
	 * the wake's last few lines are not the part that matters. None of them starts anything, so this
	 * never becomes an alternative way to run a command and never competes with `bash`.
	 *
	 * `wait` is different, and it is the whole reason the tool grew a fourth action. Measured on a
	 * 220-job session: the model built 64 polling loops and 22 `sleep N; tail …` commands, and
	 * called `jobs` exactly once. The prompt already said "do not poll, end your turn" and it did
	 * not help, because ending a turn without calling a tool does not feel like waiting to a model.
	 * `wait` gives it a cheap, legal action whose entire effect is "I am stopping now".
	 */
	function registerJobsTool(s: JobStore): void {
		pi.registerTool({
			name: "jobs",
			label: "Jobs",
			description:
				"Background jobs started by bash or powershell in this session. " +
				"`list` shows them (running + the most recent finished), `log` reads one job's output for inspection, " +
				"`kill` stops one that is still running. `wait` ends your turn and lets the next job " +
				"completion wake you. It cannot start commands.",
			promptSnippet: "Inspect, kill, or wait on background shell jobs",
			promptGuidelines: [
				'If all you need is a job completion, call `jobs` with `action: "wait"` by itself. It ends the turn and the next completion wakes you.',
				"Use `jobs log` when you need specific output to decide what to do, such as checking readiness or diagnosing a stall.",
				"`jobs list` skips older finished jobs by default; `all: true` shows them. Calling `list` twice teaches nothing new.",
				"`jobs kill` is for a job that is wrong or no longer wanted. Killing one you are waiting for is not faster than the wake.",
				"`jobs kill` with `force: true` also kills what the command left behind (`nohup … &` servers).",
			],
			parameters: Type.Object({
				action: Type.Union(
					[Type.Literal("list"), Type.Literal("log"), Type.Literal("kill"), Type.Literal("wait")],
					{
						description:
							'"list" the jobs, "log" the tail of one, "kill" a running one, "wait" end this turn until a job finishes or the user speaks.',
					},
				),
				id: Type.Optional(Type.String({ description: 'Job id for "log" or "kill", e.g. "job-1".' })),
				lines: Type.Optional(
					Type.Number({ description: 'For "log": how many trailing lines. Default 40, max 200.' }),
				),
				force: Type.Optional(
					Type.Boolean({
						description:
							'For "kill": also kill the processes the command left behind. Default false (report them instead).',
					}),
				),
				all: Type.Optional(Type.Boolean({ description: 'For "list": show every job, not just the recent ones.' })),
				state: Type.Optional(
					Type.Union([Type.Literal("running"), Type.Literal("all")], {
						description: 'For "list": "running" shows only live jobs.',
					}),
				),
			}),
			async execute(_toolCallId, params) {
				// Every branch returns one result shape; a tool's details type must be a single type.
				if (params.action === "list") {
					const result: JobsResult = {
						content: [
							{
								type: "text",
								text: s.listText({ all: params.all, runningOnly: params.state === "running" }),
							},
						],
						details: { action: "list", id: "" },
					};
					return result;
				}

				if (params.action === "wait") {
					const running = s.running();
					// A completion inside the coalesce window, or one already handed to pi and still waiting
					// to be drained into this turn, is about to arrive on its own. Saying "nothing will wake
					// you" there would be a lie the model could act on — measured, 30 of 73 waits in
					// session <session-id> were followed by a wake within 3 ms.
					const pending = s.pendingWakeCount();
					const survivors = s.survivorJobs().map((job) => ({ id: job.id, count: job.survivors?.length ?? 0 }));
					const result: JobsResult = {
						content: [{ type: "text", text: waitText(running, pending, survivors) }],
						details: { action: "wait", id: "" },
						// `terminate` is only honest when something is actually going to wake the model.
						// Ending the turn with nothing in flight leaves the session idle with no reply —
						// session 01a27e88 stopped exactly this way after job-17 had timed out and left an
						// unmonitored survivor. With nothing to wait for, let the model see the result and
						// respond instead of silently cutting the turn off.
						terminate: waitTerminates(running.length, pending),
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
						// A finished job can still have left something behind, and the model asking is often
						// exactly that discovery: the port is busy and the record says "exited 0".
						const outcome = await s.reap(id, params.force === true);
						const result: JobsResult = {
							content: [
								{
									type: "text",
									text: `${id} is already ${record.state}; nothing to kill.${
										outcome ? ` ${outcome}` : ""
									}`,
								},
							],
							details: { action: "kill", id },
						};
						return result;
					}
					const outcome = await s.kill(id, "killed", params.force === true);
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
				const survivors = record.survivors?.length
					? `\nsurvivors: ${describeSurvivors(record.survivors)}`
					: "";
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
				const output = [head, `log: ${shellReadablePath(s.logPath(id))}${survivors}`];
				if (record.state === "running") {
					output.push('If you only need completion, call `jobs` with `action: "wait"` by itself. The next completion wakes you.');
				}
				output.push(body);
				const result: JobsResult = {
					content: [
						{
							type: "text",
							text: output.join("\n"),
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
		status.clearAll();
		shutDown = true;
	});
}

/**
 * `jobs wait` may only end the turn when a wake is guaranteed to bring the model back: a running
 * job, or a completion already on its way. With neither, `terminate: true` ends the run without a
 * reply and the session sits idle until the user speaks — the silent stop on session 01a27e88.
 */
export function waitTerminates(runningCount: number, pendingWakes: number): boolean {
	return runningCount > 0 || pendingWakes > 0;
}

/**
 * What `jobs wait` says.
 *
 * It has to do two jobs at once. It must be a *complete* answer so the model does not follow it
 * with another tool call (which would undo the point), and it must not imply it waited for
 * anything — nothing was awaited. Saying "nothing will wake you except the user" when nothing is
 * running is not pedantry: otherwise the model believes it is waiting and burns a turn discovering it is not.
 */
export function waitText(
	running: readonly { id: string; command: string }[],
	pendingWakes = 0,
	survivors: readonly { id: string; count: number }[] = [],
): string {
	if (running.length === 0) {
		if (pendingWakes > 0) {
			return [
				`${pendingWakes === 1 ? "One job has" : `${pendingWakes} jobs have`} already finished and its wake is on its way.`,
				"Do not sleep or poll. This turn ends here.",
			].join("\n");
		}
		const lines = ["No running jobs; nothing will wake you except the user."];
		if (survivors.length > 0) {
			const names = survivors.map((job) => `${job.id} (${job.count} survivor${job.count === 1 ? "" : "s"})`).join(", ");
			const kills = survivors.map((job) => `\`jobs kill ${job.id} force=true\``).join(", ");
			lines.push(
				`Still alive but untracked: ${names} — jobkeeper cannot report when they end.`,
				`Stop them with ${kills}, or check them yourself.`,
			);
		}
		lines.push("Do not sleep or poll. Reply, or end the turn.");
		return lines.join("\n");
	}
	const list = running
		.map((job) => `- ${job.id} (${job.command.replace(/\s+/g, " ").slice(0, 70)})`)
		.join("\n");
	return [
		`Waiting. ${running.length === 1 ? "1 job is" : `${running.length} jobs are`} running:`,
		list,
		"Wake on: any job finishing, or the user speaking.",
		"Nothing more is needed from you: do not call another tool, do not sleep, do not poll. This turn ends here.",
	].join("\n");
}

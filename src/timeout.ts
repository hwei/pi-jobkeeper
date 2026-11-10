/**
 * Default and maximum shell timeouts, absorbed from `shell-default-timeout.ts`.
 *
 * Why this lives here now: that extension is a `tool_call` handler that injects a `timeout` into
 * every bash and powershell call. jobkeeper both *honours* that timeout after the handoff (a tool
 * that said "at most 2 s" meant it) and needs it to apply in every mode — including `pi -p`, where
 * jobkeeper registers no tools at all, because the process ends with the prompt.
 *
 * Keeping the two separate meant a mode where neither covered the shell. Absorbing it here closes
 * that hole, and the config names are preserved so an existing settings.json keeps working.
 *
 * The two things this must keep, in the order they matter:
 *
 *   1. A default, so one hung command cannot block the agent until a human notices.
 *   2. A cap, so the model cannot opt out of (1) by writing `timeout: 999999`. Without the cap the
 *      default is advisory and a model that is confident and wrong can still wedge a session.
 */

/** Used when neither settings nor the environment name a default. */
export const FALLBACK_DEFAULT_SECONDS = 120;

export interface TimeoutPolicy {
	defaultSeconds: number;
	/** 0 means no cap. Never below `defaultSeconds`. */
	maxSeconds: number;
}

/** The first value that parses as a positive integer wins. */
function firstPositive(...values: unknown[]): number | undefined {
	for (const value of values) {
		if (value === undefined || value === null || value === "") continue;
		const n = Number(value);
		if (Number.isFinite(n) && n > 0) return Math.floor(n);
	}
	return undefined;
}

/**
 * Read the policy from the environment and settings.
 *
 * The `_BASH_` env names are kept as aliases so this stays a drop-in for the community extensions
 * (`code-yeongyu/pi-bash-timeout` and friends) as well as for the local file this replaces.
 */
export function resolveTimeoutPolicy(settings: Record<string, unknown> = {}): TimeoutPolicy {
	const env = process.env;
	const defaultSeconds =
		firstPositive(
			env.PI_SHELL_DEFAULT_TIMEOUT_SECONDS,
			env.PI_BASH_DEFAULT_TIMEOUT_SECONDS,
			env.PI_SHELL_DEFAULT_TIMEOUT,
			env.PI_BASH_DEFAULT_TIMEOUT,
			settings.shellDefaultTimeout,
			settings.bashDefaultTimeout,
		) ?? FALLBACK_DEFAULT_SECONDS;

	const configuredMax =
		firstPositive(
			env.PI_SHELL_MAX_TIMEOUT_SECONDS,
			env.PI_BASH_MAX_TIMEOUT_SECONDS,
			env.PI_SHELL_MAX_TIMEOUT,
			env.PI_BASH_MAX_TIMEOUT,
			settings.shellMaxTimeout,
			settings.bashMaxTimeout,
		) ?? 0;

	// A cap below the default would make the default itself unusable.
	const maxSeconds = configuredMax > 0 ? Math.max(configuredMax, defaultSeconds) : 0;
	return { defaultSeconds, maxSeconds };
}

/**
 * Apply the policy to one call's `timeout` input.
 *
 * Returns the value to write back. Callers mutate `event.input.timeout`, matching how pi's own
 * `tool_call` handlers adjust arguments.
 */
export function applyTimeoutPolicy(current: unknown, policy: TimeoutPolicy): number {
	const given = firstPositive(current);
	if (given === undefined) return policy.defaultSeconds;
	if (policy.maxSeconds > 0 && given > policy.maxSeconds) return policy.maxSeconds;
	return given;
}

/**
 * Apply the policy to a call that may be explicitly backgrounded.
 *
 * A `background: true` call is the model saying "this one is long-lived on purpose" — `vite dev`,
 * a Jenkins build, a resident server. Injecting the 120 s default there would kill exactly the
 * process the model asked to keep running, so an explicit `background` gets no default at all.
 * An explicit `timeout` is still honoured, because then the model did name a limit.
 *
 * This is the one hole in "the model cannot opt out of a default": it can, but only by saying so in
 * a separate field that is visible in the transcript, and only when it also got its own job id back.
 */
export function applyTimeoutPolicyToCall(
	current: unknown,
	policy: TimeoutPolicy,
	options: { background?: boolean } = {},
): number | undefined {
	if (options.background && firstPositive(current) === undefined) return undefined;
	return applyTimeoutPolicy(current, policy);
}

/** The line the model is told, so it knows the default exists and to opt into a longer one. */
export function timeoutGuideline(policy: TimeoutPolicy): string {
	const cap = policy.maxSeconds > 0 ? ` Timeouts above ${policy.maxSeconds}s are capped at ${policy.maxSeconds}s.` : "";
	return (
		"Shell tools (bash, powershell) apply a timeout even when you omit `timeout`: " +
		`default ${policy.defaultSeconds} seconds.${cap} Pass an explicit \`timeout\` in seconds for commands ` +
		"that legitimately need longer (for example `timeout: 1800`)."
	);
}

/** True when any setting or env var named a policy, so a startup note can mention it. */
export function policyIsConfigured(settings: Record<string, unknown> = {}): boolean {
	return (
		firstPositive(
			process.env.PI_SHELL_DEFAULT_TIMEOUT_SECONDS,
			process.env.PI_BASH_DEFAULT_TIMEOUT_SECONDS,
			process.env.PI_SHELL_DEFAULT_TIMEOUT,
			process.env.PI_BASH_DEFAULT_TIMEOUT,
			process.env.PI_SHELL_MAX_TIMEOUT_SECONDS,
			process.env.PI_BASH_MAX_TIMEOUT_SECONDS,
			process.env.PI_SHELL_MAX_TIMEOUT,
			process.env.PI_BASH_MAX_TIMEOUT,
			settings.shellDefaultTimeout,
			settings.bashDefaultTimeout,
			settings.shellMaxTimeout,
			settings.bashMaxTimeout,
		) !== undefined
	);
}

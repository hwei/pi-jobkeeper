/**
 * Refuse a pure wait.
 *
 * The incident this exists for (session 01a1be67, 04:09 UTC):
 *
 *     04:09:00  bash {"command": "sleep 100; echo waited"}
 *     04:09:42  the monitored suite exited 0   <- its completion cannot be delivered
 *     04:10:41  bash returned "waited"         <- 100 s later
 *     04:10:41  the suite's completion message finally lands
 *
 * A full 100 s in which every other job's completion, the model's own next step and anything the
 * user typed sat behind one tool call. The grace window in `operations.ts` already prevents the
 * blocking; this prevents the pointless job: `sleep 100` is not work, it is waiting, and while a
 * job is running it is waiting for a message that is going to arrive anyway.
 *
 * Read from raw text, before any lexer. `tokenize` gives up on `$( )`, subshells, braces and
 * here-docs, and the tokenized matcher gives up on any redirect or non-literal word — so every
 * guard added there is another way to write a blocking sleep that slips past it. A leading
 * `sleep N` cannot return before N seconds no matter what the rest of the line says, and that
 * needs no parsing at all.
 */

/** Sleeps at or below this are left alone: a short pause is sometimes a legitimate test. */
export const MIN_INTERCEPTED_SLEEP_SECONDS = 20;

/** Commands whose only effect is to prove the shell reached this line. */
const NOOP = new Set(["true", ":", "echo", "printf", "exit", "wait", "cat"]);

const UNIT_SECONDS: Record<string, number> = { "": 1, s: 1, m: 60, h: 3600, d: 86400 };

export interface PureWait {
	seconds: number;
	/** What follows the sleep, with no-ops removed. Empty means the sleep was the whole command. */
	remainder: string;
}

/**
 * Total seconds in the leading `sleep`s of `command`, when they only pass time.
 *
 * Returns undefined when the command does not start with a literal sleep, when the sleep is short
 * enough to be innocuous, or when real work follows it (then it is a legitimate timer, and the
 * grace window handles it like any other long command).
 */
export function detectPureWait(command: string): PureWait | undefined {
	const text = unwrap(command);
	let total = 0;
	let i = 0;
	let sawSleep = false;

	for (;;) {
		while (i < text.length && /\s/.test(text[i]!)) i++;
		const start = i;
		if (!text.startsWith("sleep", i)) break;
		// `sleep` must be a whole word: `sleepy` and `sleep.sh` are not it.
		const after = text[i + 5];
		if (after !== undefined && !/[\s;&|]/.test(after)) break;

		let seconds = 0;
		let j = i + 5;
		for (;;) {
			while (j < text.length && /\s/.test(text[j]!)) j++;
			const match = /^(\d+(?:\.\d+)?)([smhd]?)/.exec(text.slice(j));
			if (!match) break;
			const end = j + match[0].length;
			// `sleep 100abc` is not a duration.
			if (end < text.length && !/[\s;&|]/.test(text[end]!)) break;
			seconds += Number.parseFloat(match[1]!) * (UNIT_SECONDS[match[2]!] ?? 1);
			j = end;
		}
		// `sleep $X` and `sleep "$n"` say nothing about the duration.
		if (seconds === 0) {
			i = start;
			break;
		}
		sawSleep = true;
		total += seconds;
		i = j;
		// Only separators that run the next segment in sequence keep the scan going.
		while (i < text.length && /[ \t]/.test(text[i]!)) i++;
		if (text[i] === ";") {
			i++;
			continue;
		}
		if (text.startsWith("&&", i)) {
			i += 2;
			continue;
		}
		if (text[i] === "\n") {
			i++;
			continue;
		}
		break;
	}

	if (!sawSleep || total <= MIN_INTERCEPTED_SLEEP_SECONDS) return undefined;
	const remainder = text.slice(i).trim();
	return realWork(remainder).length === 0 ? { seconds: total, remainder } : undefined;
}

/**
 * Strip a `(...)` or `{ ... }` wrapper: `(sleep 100)` and `{ sleep 100; }` block exactly like the
 * bare form, and neither survives the lexer.
 */
function unwrap(command: string): string {
	const text = command.trim();
	const open = text[0];
	if (open === "(" || open === "{") {
		const close = open === "(" ? ")" : "}";
		const end = text.indexOf(close);
		if (end > 0) return `${text.slice(1, end)}${text.slice(end + 1)}`.trim().replace(/;\s*$/, "");
	}
	return text;
}

/**
 * The parts of a remainder that are real work: separators, redirects, redirect targets and no-ops
 * all removed. Empty means the sleep was the whole point of the command.
 */
function realWork(rest: string): string[] {
	return rest
		.split(/;|&&|\|\||\||\n/)
		.map((part) => part.trim())
		.map((part) => part.replace(/\d*>>?&?\s*\S+/g, " ").trim())
		.filter((part) => part.length > 0 && part !== "&")
		.filter((part) => !NOOP.has(part.split(/\s+/, 1)[0] ?? ""));
}

/**
 * What the model gets instead. A refusal has to answer the intent, not just forbid it: the model
 * is trying to wait for something, so it needs to know the message is already on its way.
 */
export function pureWaitRefusal(wait: PureWait, running: readonly { id: string; command: string }[]): string {
	const list = running.map((job) => `${job.id} (${job.command.replace(/\s+/g, " ").slice(0, 60)})`).join(", ");
	const which = running.length === 1 ? "a job is" : "jobs are";
	return [
		`Not run: \`sleep ${wait.seconds}\` is only a wait, and ${which} already running.`,
		`Running: ${list}.`,
		`Its completion reaches you by itself: a steer at your next tool step, or a new turn once you have ended this one.`,
		`A blocked tool call cannot make that arrive sooner; it holds that message, your own next step and anything the user types behind it.`,
		`If nothing else needs doing, end your turn. That is the handoff, and the job wakes you.`,
	].join("\n");
}

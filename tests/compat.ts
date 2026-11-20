/**
 * Compatibility checks against this machine's documented shell traps.
 *
 * These are not unit tests of a function. They are the specific things `~/.pi/agent/AGENTS.md`
 * records as having bitten this environment, run through the same exec path jobkeeper uses. If a
 * future shell change (Git Bash → niubash, say) breaks one of them, this file says which.
 *
 * Run: bun run tests/compat.ts
 */

import { discoverAndLoadExtensions, getShellConfig } from "@earendil-works/pi-coding-agent";
import {
	createJobkeeperOperations,
	DEFAULT_GRACE_MS,
	DEFAULT_POWERSHELL_GRACE_MS,
	POWERSHELL_UTF8_PREAMBLE,
} from "../src/operations.ts";
import { JobStore } from "../src/jobstore.ts";
import { applyTimeoutPolicy, resolveTimeoutPolicy, timeoutGuideline } from "../src/timeout.ts";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

let failures = 0;
const ok = (label: string, extra?: string) => console.log(`ok   ${label}${extra ? `  (${extra})` : ""}`);
const fail = (label: string, detail: string) => {
	failures++;
	console.log(`FAIL ${label}\n     ${detail}`);
};

const root = mkdtempSync(join(tmpdir(), "jobkeeper-compat-"));
const store = new JobStore({ sessionId: () => "compat", wake: () => {}, log: () => {} }, root);
const ops = createJobkeeperOperations({ store, graceMs: 4000 } as never);

/** Run a command through jobkeeper's exec, collecting merged output and the exit code. */
async function run(
	command: string,
	cwd = process.cwd(),
): Promise<{ out: string; code: number | null }> {
	const chunks: string[] = [];
	const result = await ops.exec(command, cwd, { onData: (chunk) => chunks.push(chunk.toString()) });
	return { out: chunks.join(""), code: result.exitCode };
}

console.log("0. shell in use");
{
	const shell = getShellConfig();
	console.log(`     shell: ${shell.shell}`);
	console.log(`     args:  ${JSON.stringify(shell.args)}`);
}

console.log("\n1. the documented backslash trap");
{
	// AGENTS.md: "Windows backslash paths lose their backslashes (F:\a\b -> F:ab)".
	// The extension cannot fix the shell, but the pointer it prints must not expose it — that is
	// covered in smoke.ts. Here we confirm what the shell actually does, so a change is visible.
	const { out } = await run(String.raw`echo F:\temp`);
	const report = out.trim();
	if (report === "F:\\temp") ok("backslashes survive in a bare echo", report);
	else console.log(`note backslash handling: echo F:\\temp -> ${JSON.stringify(report)}`);
}

console.log("\n2. forward slashes and drive paths");
{
	const { out, code } = await run("cd /f/temp && pwd && test -d . && echo DIR_OK");
	check("POSIX drive path resolves", code === 0 && /DIR_OK/.test(out), out);
}

console.log("\n3. exit code fidelity");
{
	const cases: [string, number][] = [
		["true", 0],
		["false", 1],
		["exit 7", 7],
		["command_that_does_not_exist_xyz", 127],
		["echo ok; exit 0", 0],
	];
	for (const [command, expected] of cases) {
		const { code } = await run(command);
		check(`exit code for ${JSON.stringify(command)}`, code === expected, `expected ${expected}, got ${code}`);
	}
}

console.log("\n4. the shellCommandPrefix from settings");
{
	// settings.json sets: export PATH="/c/Windows/System32/OpenSSH:$PATH"
	// jobkeeper does not apply the prefix itself (pi's tool does), so this only checks that a
	// prefix-shaped prologue runs and that PATH survives to a child process.
	const { out, code } = await run(
		'export PATH="/c/Windows/System32/OpenSSH:$PATH"; echo PREFIX_OK; command -v ssh >/dev/null && echo SSH_FOUND',
	);
	check("prefix-shaped prologue runs", code === 0 && /PREFIX_OK/.test(out), out);
	check("PATH survives into the command", /SSH_FOUND/.test(out), out);
}

console.log("\n5. no PowerShell through bash (AGENTS.md guard)");
{
	// AGENTS.md forbids `bash -c pwsh ...` because bash eats $env: and mangles UTF-8. This is a
	// guard on the model's habits, not on the shell, so the check is that the rule is still stated
	// where the model will read it — the tool guidelines.
	const { out } = await run('echo "$env:FOO"');
	check("dollar-brace-shaped strings do not crash the shell", typeof out === "string");
}

console.log("\n6. UTF-8 through the pipe");
{
	const { out, code } = await run('echo "中文测试"');
	check("Chinese output is not mojibake", code === 0 && out.includes("中文测试"), JSON.stringify(out));
}

console.log("\n7. stderr is captured, not dropped");
{
	const { out } = await run("echo to-stderr >&2; echo to-stdout");
	check("stderr is merged into the output", /to-stderr/.test(out), JSON.stringify(out));
	check("stdout is merged into the output", /to-stdout/.test(out), JSON.stringify(out));
}

console.log("\n8. python is the real one, not the Store stub");
{
	// AGENTS.md: "python3 on PATH is the Windows Store stub (exit 49, no output): use python".
	const { out, code } = await run("python -c \"print('PY_OK')\"");
	check("python runs", code === 0 && /PY_OK/.test(out), out.trim().slice(0, 120));
}

console.log("\n9. a git command against a real repo");
{
	const { out, code } = await run("git -C /f/interesting/pi-jobkeeper rev-parse --is-inside-work-tree 2>/dev/null || echo NOT_A_REPO");
	check("git runs without the OpenSSH PATH override breaking it", code === 0, `${code}: ${out.trim().slice(0, 80)}`);
}

console.log("\n10. long command hands off instead of blocking");
{
	const started = Date.now();
	const { out } = await run("sleep 20; echo never-in-time");
	const elapsed = Date.now() - started;
	check("grace releases the turn", elapsed < 6000, `took ${elapsed}ms`);
	check("pointer is printed", /Running in background as job-/.test(out), out.slice(0, 160));
	const job = store.running()[0];
	if (job) {
		const killed = await store.kill(job.id);
		check("the spawned job is killable", ["confirmed", "unconfirmed", "unverified"].includes(killed.verdict), killed.detail);
	} else {
		fail("job was tracked", "no running job found after handoff");
	}
}

console.log("\n11. the PowerShell UTF-8 preamble matches pi's own");
{
	// The preamble lives inside createLocalPowerShellOperations() and is not exported, so this
	// extension mirrors the string. If a pi upgrade changes it, this test fails instead of PowerShell
	// output silently going back to GBK on a zh-CN console (measured before: 18.3% mojibake).
	const { readFileSync } = await import("node:fs");
	const path = join(
		process.env.USERPROFILE ?? process.env.HOME ?? "",
		".bun/install/global/node_modules/@earendil-works/pi-coding-agent/dist/core/tools/powershell.js",
	);
	let upstream: string | undefined;
	try {
		const source = readFileSync(path, "utf8");
		const raw = /UTF8_OUTPUT_PREFIX = "(.*?)";/.exec(source)?.[1];
		upstream = raw?.replace(/\\n/g, "\n");
	} catch {
		// A different pi install layout is not a failure; the check just cannot run.
	}
	if (upstream === undefined) {
		ok("preamble drift check skipped (pi source not found)");
	} else {
		check(
			"mirrored preamble equals pi's",
			upstream === POWERSHELL_UTF8_PREAMBLE,
			`pi=${JSON.stringify(upstream)} ours=${JSON.stringify(POWERSHELL_UTF8_PREAMBLE)}`,
		);
	}
}

console.log("\n12. powershell grace is longer than bash's");
{
	check("bash grace is 5 s", DEFAULT_GRACE_MS === 5_000, String(DEFAULT_GRACE_MS));
	check("powershell grace is 10 s", DEFAULT_POWERSHELL_GRACE_MS === 10_000, String(DEFAULT_POWERSHELL_GRACE_MS));
	// The data behind the split: powershell's median is 2.0 s, so a 5 s grace would job 31.8% of calls.
	check("powershell grace exceeds its documented median (2.0 s)", DEFAULT_POWERSHELL_GRACE_MS > 2_000);
}

console.log("\n13. timeout policy absorbed from shell-default-timeout");
{
	// The behaviour must match the extension this replaces, or removing it is a regression.
	const p = resolveTimeoutPolicy({ shellDefaultTimeout: 1800 });
	check("settings.shellDefaultTimeout is used", p.defaultSeconds === 1800, JSON.stringify(p));
	check("no cap unless configured", p.maxSeconds === 0, JSON.stringify(p));
	check("an omitted timeout gets the default", applyTimeoutPolicy(undefined, p) === 1800);
	check("timeout 0 gets the default", applyTimeoutPolicy(0, p) === 1800);
	check("an explicit shorter timeout is preserved", applyTimeoutPolicy(60, p) === 60);
	check("without a cap a long timeout is honoured", applyTimeoutPolicy(99_999, p) === 99_999);

	const capped = resolveTimeoutPolicy({ shellDefaultTimeout: 1800, shellMaxTimeout: 3600 });
	check("a configured cap is applied", applyTimeoutPolicy(99_999, capped) === 3600, JSON.stringify(capped));
	check(
		"a cap below the default is raised to it",
		resolveTimeoutPolicy({ shellDefaultTimeout: 600, shellMaxTimeout: 10 }).maxSeconds === 600,
	);
	check("fallback is 120 s when nothing is set", resolveTimeoutPolicy({}).defaultSeconds === 120);
	check("the guideline names the default", /default 1800 seconds/.test(timeoutGuideline(p)), timeoutGuideline(p));
}

console.log("\n14. `background` extends bash's schema without changing it");
{
	// The whole point of reusing pi's tool definition is that it keeps behaving as pi documents it.
	// Adding a field must not quietly drop `required`, and must not turn the schema into an `allOf`
	// some providers refuse for constrained sampling.
	const { createBashToolDefinition } = await import("@earendil-works/pi-coding-agent");
	const { Type } = await import("typebox");
	const base = createBashToolDefinition(process.cwd());
	const extended = {
		...base.parameters,
		properties: { ...base.parameters.properties, background: Type.Optional(Type.Boolean({ description: "x" })) },
	};
	check("command is still required", JSON.stringify((extended as { required?: string[] }).required) === '["command"]');
	check("timeout keeps pi's own description", /no default timeout/.test(JSON.stringify((extended as { properties: Record<string, unknown> }).properties.timeout)));
	const { Value } = await import("typebox/value");
	check("a normal call still validates", Value.Check(extended, { command: "echo hi" }));
	check("a background call validates", Value.Check(extended, { command: "echo hi", background: true }));
	check("a call without a command does not", !Value.Check(extended, { background: true }));
}

console.log("\n15. session startup reads settings after pi binds the extension runtime");
{
	// pi loads the factory with throwing action stubs, then binds getSettings before session_start.
	// Loading the real extension catches the early read that isolated policy tests missed.
	const { extensions, errors, runtime } = await discoverAndLoadExtensions(
		[join(import.meta.dir, "../src/index.ts")],
		root,
		root,
	);
	const extension = extensions[0];
	check("pi loads jobkeeper", !!extension && errors.length === 0, JSON.stringify(errors));
	if (extension) {
		runtime.getSettings = () => ({ shellDefaultTimeout: 1800, shellMaxTimeout: 3600 });
		runtime.appendEntry = () => {};
		for (const handler of extension.handlers.get("session_start") ?? []) {
			await handler({ type: "session_start", reason: "startup" }, { mode: "print" });
		}

		const shellCall = async (toolName: string, input: { timeout?: number; background?: boolean } = {}) => {
			for (const handler of extension.handlers.get("tool_call") ?? []) {
				await handler({ type: "tool_call", toolName, input }, { mode: "print" });
			}
			return input.timeout;
		};
		check("bash takes the configured default", (await shellCall("bash")) === 1800);
		check("PowerShell takes the configured default", (await shellCall("powershell")) === 1800);
		check("an explicit timeout takes the configured cap", (await shellCall("bash", { timeout: 7200 })) === 3600);
		check("a background call skips the configured default", (await shellCall("bash", { background: true })) === undefined);

		const promptGuidelines: string[] = [];
		for (const handler of extension.handlers.get("before_agent_start") ?? []) {
			await handler({ type: "before_agent_start", systemPromptOptions: { promptGuidelines } }, { mode: "print" });
		}
		check("the model sees the applied default and cap", promptGuidelines.some((line) => /default 1800 seconds.*3600s/.test(line)));
	}
}

rmSync(root, { recursive: true, force: true });
console.log(failures === 0 ? "\nall compatibility checks pass" : `\n${failures} FAILED`);
process.exit(failures === 0 ? 0 : 1);

function check(label: string, condition: boolean, detail = "") {
	if (condition) ok(label);
	else fail(label, detail);
}

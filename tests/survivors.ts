/**
 * Windows orphan detection: the two-tier survivor scan.
 *
 * Run: bun run tests/survivors.ts
 *
 * This is a heuristic that can kill processes, so its failure modes are worse than the bugs it
 * fixes. The assertions here are mostly about what it must NOT claim:
 *
 *   - a heredoc payload containing `&amp;` is not a backgrounded command;
 *   - a process that predates the job is not its child;
 *   - the same script on a different port is a different server;
 *   - a pid owned by a live job is never claimed by another job.
 *
 * The one positive case is the exact shape from the measured session: `nohup serve_overlay.py
 * --port 8766 &` leaving the port held after the job exited 0.
 */

import {
	SURVIVOR_PROBE_MARKER,
	declaredPorts,
	distinctiveTokens,
	findSurvivors,
	mayHaveDetached,
	stripInertText,
} from "../src/survivors.ts";
import { check, done } from "./harness.ts";

// ---------------------------------------------------------------- 1. what counts as a backgrounded command

console.log("1. inert text is not a shell operator");
{
	// Measured on a 220-job session: 9 of 22 "may have detached" jobs were a Python heredoc whose
	// payload happened to contain XML (`&amp;`, `<displayList>`). No process was ever started by
	// those `&`s, and each one would have cost a 1.1 s process-table scan.
	const heredoc = `cd /f/C3 && python - <<'PY'\nimport io\nnew = '''<component mask="n48"><x>&amp;</x></component>'''\nPY`;
	check("a heredoc body is blanked", !stripInertText(heredoc).includes("&amp;"), JSON.stringify(stripInertText(heredoc)));
	check("an XML ampersand is not a background operator", !mayHaveDetached(heredoc), heredoc.slice(0, 60));
	check("a quoted ampersand is not one either", !mayHaveDetached("echo 'a & b'"), "echo 'a & b'");
	check("a double-quoted ampersand is not one either", !mayHaveDetached('echo "a & b"'), 'echo "a & b"');

	// The real shapes, which must still be recognised.
	check("nohup is a detach", mayHaveDetached("nohup ./worker > l 2>&1 & sleep 3"), "nohup …");
	check("a subshell background is a detach", mayHaveDetached("(nohup p > l 2>&1 &); sleep 3"), "( … & )");
	check("a plain build is not", !mayHaveDetached("npm run build"), "npm run build");
	check("&& is not a detach", !mayHaveDetached("a && b"), "a && b");
	// Redirects are the other classic false positive: `2>&1` and `&>` contain `&` but detach nothing.
	check("2>&1 is not a detach", !mayHaveDetached("echo hi 2>&1"), "echo hi 2>&1");
	check("&> is not a detach", !mayHaveDetached("echo hi &> /dev/null"), "echo hi &> /dev/null");

	// PowerShell's call operator starts a command; it does not detach one. Measured in job-6,
	// session 01a27861 (2026-12-15): `& powershell.exe ...` got the background hint and a false
	// survivor scan.
	check(
		"a leading PowerShell call operator is not a detach",
		!mayHaveDetached('& powershell.exe -NoProfile -Command "Get-CimInstance Win32_Process"'),
		"& powershell.exe …",
	);
	check(
		"a call operator after ; is not a detach",
		!mayHaveDetached('$sw=[Diagnostics.Stopwatch]::StartNew(); & powershell.exe -Command "$x=Get-CimInstance Win32_Process"'),
		"; & powershell.exe …",
	);
	check("a call operator after = is not a detach", !mayHaveDetached("$x = & powershell.exe -NoProfile -Command Get-Date"), "= & powershell.exe …");
}

console.log("\n2. the command's port is read off the command line");
{
	// Tier 1 of the scan: `netstat` answers "is :8766 held?" in 54 ms against 1094 ms for the
	// process table, so the port has to be extracted reliably for the fast path to be used at all.
	check("`--port 8766` is found", declaredPorts("serve.py --port 8766").includes(8766));
	check("`--port=8766` is found", declaredPorts("serve.py --port=8766").includes(8766));
	check("`PORT=3000` is found", declaredPorts("PORT=3000 nohup app.py &").includes(3000));
	check("a bind address is found", declaredPorts("nohup curl http://127.0.0.1:8080/x &").includes(8080));
	check("vite's -- --port is found", declaredPorts("(nohup npm run dev -- --port 5173 &)").includes(5173));
	// A bare four-digit number is not a port: it would turn a timestamp or a byte count into a
	// netstat lookup, and a `--port` passed through a variable is exactly the case tier 2 exists for.
	check("a bare number is not a port", declaredPorts("echo 8766").length === 0);
	check("a heredoc number is not a port", declaredPorts("python - <<'PY'\nport = 8766\nPY").length === 0);
	check("`--port $X` yields nothing", declaredPorts("serve.py --port $PORT").length === 0);
	check("an out-of-range number is rejected", declaredPorts("serve.py --port 99999").length === 0);
}

// ---------------------------------------------------------------- 3. token identity

console.log("\n3. survivor detection does not guess");
{
	// A quoted script path must still yield its identity token. The first version blanked quoted
	// strings for *every* purpose, which made `distinctiveTokens` return `[]` for
	// `nohup python "Tools/…/serve_overlay.py" &` and left tier 2 matching nothing at all.
	const quoted = 'nohup python "Tools/device_debug/serve_overlay.py" --patch x > l 2>&1 & sleep 3';
	const unquoted = "nohup python Tools/device_debug/serve_overlay.py --patch x > l 2>&1 & sleep 3";
	check("a quoted script path still yields its identity", distinctiveTokens(quoted).includes("serve_overlay.py"), JSON.stringify(distinctiveTokens(quoted)));
	check("quoted and unquoted spellings agree", JSON.stringify(distinctiveTokens(quoted)) === JSON.stringify(distinctiveTokens(unquoted)), `${JSON.stringify(distinctiveTokens(quoted))} vs ${JSON.stringify(distinctiveTokens(unquoted))}`);
	// ...while a quoted `&` still does not count as an operator. These two requirements pull in
	// opposite directions, which is why there are two strip functions.
	check("a quoted & is still not an operator", !mayHaveDetached('echo "a & b" && sleep 1'), 'echo "a & b" && sleep 1');
	check("a real & next to quoted args is", mayHaveDetached('nohup python "my script.py" --port 9000 > "out log.txt" 2>&1 & sleep 2'), "quoted args + real &");

	const server = "cd /f/C3/c3-client-tree4 && nohup python Tools/device_debug/serve_overlay.py --port 8766 > .tmp/verify/overlay.log 2>&1 & sleep 12";
	// A command that backgrounds something is worth scanning; a plain build is not.
	check("a backgrounded command can detach", mayHaveDetached(server), server);
	check("a plain command is not scanned", !mayHaveDetached("npm run build"), "npm run build");

	const tokens = distinctiveTokens(server);
	check("the script name survives as a token", tokens.includes("serve_overlay.py"), JSON.stringify(tokens));
	check("launchers and builtins do not", !tokens.some((t) => ["cd", "nohup", "python", "export", "sleep"].includes(t)), JSON.stringify(tokens));
	check("the port survives as a token", tokens.includes("8766"), JSON.stringify(tokens));
	// A bare repo path used to become a token (`/f/C3/c3-client-tree4`), which every job in the repo
	// matches. It must not: that is how one job's `kill force` takes a sibling's server.
	check("a bare repo path is not a token", !tokens.some((t) => t.includes("c3-client-tree4")), JSON.stringify(tokens));
	check("a flag name is not a token", !tokens.includes("--port"), JSON.stringify(tokens));

	// Two different servers in the same directory must not be confused. This is the false positive
	// that would make `jobs kill --force` kill a sibling the model is still using.
	const now = Date.now();
	const rows = [
		{ pid: 111, parentPid: 1, createdAt: now - 1_000, command: "python Tools/device_debug/serve_overlay.py --port 8766" },
		{ pid: 222, parentPid: 1, createdAt: now - 1_000, command: "python Tools/device_debug/serve_overlay.py --port 9001" },
		{ pid: 333, parentPid: 1, createdAt: now - 600_000, command: "python Tools/device_debug/serve_overlay.py --port 8766" },
	];
	const found = findSurvivors({ command: server, startedAt: now - 5_000 }, rows);
	check("the matching server is a survivor", found.some((p) => p.pid === 111), JSON.stringify(found));
	check("the same script on another port is not", !found.some((p) => p.pid === 222), JSON.stringify(found));
	check("a process that predates the job is not", !found.some((p) => p.pid === 333), JSON.stringify(found));

	// jobkeeper's own process-table probe runs a script sharing `Get-CimInstance Win32_Process`
	// with many jobs. It must never come back as a survivor of the job whose scan spawned it.
	const probeRows = [
		{
			pid: 444,
			parentPid: 1,
			createdAt: now - 500,
			command: `powershell.exe -NoProfile -NonInteractive -Command "# ${SURVIVOR_PROBE_MARKER}\nGet-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,CreationDate,CommandLine | ConvertTo-Json -Compress"`,
		},
	];
	const probeFound = findSurvivors(
		{ command: "$x=Get-CimInstance Win32_Process -Property ProcessId,Name,ExecutablePath; Write-Host $x", startedAt: now - 5_000 },
		probeRows,
	);
	check("jobkeeper's own process probe is not a survivor", probeFound.length === 0, JSON.stringify(probeFound));

	// A live job's own pid is never a survivor of another job.
	const excluded = findSurvivors(
		{ command: server, startedAt: Date.now() - 5_000, excludePids: new Set([111]) },
		rows,
	);
	check("a pid owned by a live job is excluded", !excluded.some((p) => p.pid === 111), JSON.stringify(excluded));
}

done("survivor");

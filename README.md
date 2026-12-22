# pi-jobkeeper

A shell command must never hold the turn open. If it is still running after a few seconds it
becomes a job with a pointer, and its completion reaches the model as a steer at the next tool step.

Built because every existing pi background-task extension gets one of these wrong on Windows:
either it never auto-backgrounds (so a 100 s `sleep` blocks), it fakes the exit code, or it kills
only the shell and leaves the grandchildren writing to the repo.

## What it changes

It **replaces pi's `bash` tool definition** but reuses pi's implementation, swapping only
`operations.exec`. That means truncation, `full_output_path`, rendering, `shellPath` and
`shellCommandPrefix` all keep behaving exactly as pi documents them.

> **Before changing behaviour here, read [`docs/evaluating.md`](docs/evaluating.md).** It defines the
> baseline, the metrics, and how to measure a session's transcript — `python tools/measure.py`. The
> claims in this README are measured, not asserted, and that document is how to check them.

```
                        pi's bash tool
                              │
                    operations.exec  ← replaced here
                              │
              ┌───────────────┴───────────────┐
        exits in ≤ grace                still running
              │                               │
     output + real exit code          job id + log path
     (identical to stock pi)          turn released
                                              │
                                    wake on exit (steer)
```

## Behaviour

| Situation | What happens |
|---|---|
| Command finishes within 5 s | Identical to pi's bash: output, real exit code, truncation |
| Still running after 5 s | Returns `Running in background as job-1 (…).`, process keeps going |
| Job exits | One wake, at the next tool step of the current run, or as a new turn if the model settled |
| Several jobs finish together | One coalesced wake (1.5 s window), not one per job |
| Job exceeds the call's `timeout` | Killed, and the wake names the timeout that fired and the way out |
| `sleep 100` while a job is running | Refused, with the reason and the handoff stated |
| Model wants to wait | `jobs` with `action: "wait"`: blocks cleanly as a tool call until a job finishes or a message arrives (returns at once if nothing is running) |
| Model forgets to call `wait` | `agent_before_settle` reminds it once per running-job set (never loops) |
| Model asks for job state | `jobs` tool: `list` (bounded), `log`, `kill`, `wait` |
| `bash { background: true }` | Handoff immediately, skipping the 5 s grace and the default timeout |
| `pi -p` / `--mode json` | **Not registered at all.** No bash override, no tools |
| Session shutdown | Running jobs are killed and reaped; logs are kept |
| `reload` | Job history is reloaded from the sidecars; a job that was running is re-registered as `aborted` and reported as unsupervised |
| Log exceeds 4 MB | The file stops at the budget with a truncation marker; the in-memory tail keeps the newest lines |

The wake never bundles the log. It is a pointer: id, state, log path, and the last few lines. A
model that needs the detail reads the file, or calls `jobs log`.

The log is the **whole** run: output produced during the grace window is buffered into it too, so
`Full output: <log>` in the pointer is not a promise the file only half keeps.

### The `jobs` tool

It cannot start commands, so it never becomes a second way to run a command and never competes with
`bash`. Four actions:

```
list                              job-1  running 8s   sleep 15; echo job-done
list state=running                only live jobs
list all                          every job, including old finished ones
log id=job-1 lines=40             job-1 exited 0 after 15s\nlog: /c/Users/…/job-1.log\n…tail…
kill id=job-1                     Killed job-1: unverified. …
kill id=job-1 force=true          …and kills the PIDs it left holding a port
wait [timeout=N]                  blocks until a job finishes, a message arrives, Esc cancels, or timeout elapses
```

`list` is bounded on purpose. Measured on a 220-job session, the model asked once and got 220 lines
back — about 8k tokens of finished work it could not act on. Running jobs are always shown; the
default limit (30) only ever applies to history, and the fold names the flag that reveals the rest.

`wait` is the one non-action, and it exists because the prompt alone did not work. That same
session produced 64 polling loops, 22 `sleep N; tail …` commands and exactly one `jobs` call, even
though the system prompt said "never use `sleep`". Ending a turn without calling a tool does not
feel like waiting to a model.

`wait` blocks cleanly as a normal tool call (never setting `terminate: true`), so orchestrators
such as Herdr, Paseo, and RPC hosts see Pi as `working` instead of mistaking a turn yield for task
completion. It returns as soon as the first of these happens:

- **A job finishes (or a coalesced burst flushes):** claimed directly as the tool result — no
  duplicate `custom_message` steer is sent.
- **An external message arrives** (`input` hook, plus a lightweight `hasPendingMessages()` fallback):
  returns immediately so the model handles the message first without killing any running jobs.
- **Esc / `AbortSignal` or optional `timeout`:** returns early without killing running jobs.
- **Nothing running and no pending wake:** returns immediately (`No running jobs; nothing will wake
  you except the user`) so it can never deadlock. If a wake is already in flight to pi, it returns
  immediately and lets that steer land right after.

If the model forgets to call `jobs wait` and tries to end a completed turn with jobs still running
(and no wake in flight), `agent_before_settle` injects a one-shot reminder (`jobkeeper-reminder`)
for that running-job set — never looping on intentional long-lived servers.

### The prompt points at the action, not at the prohibition

Once `wait` existed, the repeated "do not poll / never sleep / end your turn" lines were dead
weight: they described a state the model could not reach through a tool. Measured, five separate
places said it (both shell tools, the handoff pointer, the jobs tool, the sleep refusal) and the
session still slept 346 times. Prompt guidelines now name `jobs` with `action: "wait"` instead of
restating the ban.

One prohibition survives, and for a different reason: `do not re-run the command` in the handoff
pointer is about side effects, not about waiting. `jobs wait` cannot prevent a duplicate `adb push`.

The tail is the newest output: the live ring if the process has any, the file otherwise, so it still
answers after a reload — which is exactly when a model is most likely to ask. `reconcile()`
registers the sidecars it finds, so a `jobs log` after a reload resolves instead of throwing
`No job job-1`.

A finished job's `after Ns` is how long it ran, frozen when it ended. It does not grow with the
time since. A job recorded before that field existed reports `(duration unknown)` rather than
inventing `after 0s`.

### Wake coalescing and tail dedupe

Two jobs' completions used to be two messages, and each message is a tool-step boundary. Measured:
221 wakes for 220 jobs, with a build, its `adb push` and its screenshot routinely landing in the
same second. Completions now sit in a 1.5 s window and are delivered as one message:

```
3 jobs finished:
[job-7] exited 0 after 18s
[job-8] exited 0 after 41s
[job-9] exited 1 after 12s
command: … | … | …
log: /c/Users/…/job-9.log
last output:
  error TS2322: …
[job-7] log: /c/Users/…/job-7.log
[job-8] log: /c/Users/…/job-8.log
Look at job-9 before replying. Nothing else here needs a response.
```

A clean job in a batch gets its log path, not a tail. A failing one gets the detail.

A wake also no longer repeats output an earlier wake already showed. Those 51 repeated `ok` wakes
in the measured session came from 51 *different* jobs each running `tail -3` on the same file, so a
per-job cursor would not have caught them; the store remembers the lines it has printed. When
everything in the tail was already shown, the wake says `no new output` instead of printing it
again.

### Timeout attribution

`timed out after 121s and was killed` was read twice as "the command itself failed". The number
that mattered — that this was the injected 120 s default, not the command — was not in the message.
It is now:

```
[job-164] timed out after 121s (call timeout 120s; the rest was the kill) — pass a larger timeout or split the wait and was killed
```

The handoff pointer carries the same deadline, since it is otherwise invisible to the model:

```
Full output: /c/Users/…/job-164.log (killed by the call timeout at 120s if still running)
```

## Interaction with the local `tool_call` guards

`~/.pi/agent/extensions/` holds two guards that touch the shell, and both compose cleanly:

- **`no-bash-pwsh.ts`** blocks `bash -c pwsh …`. It runs as a `tool_call` handler (user extensions
  load before npm packages), so it refuses the call *before* this extension's exec is reached. That
  is the correct order: a PowerShell command should never enter a bash executor at all.
- **`shell-default-timeout.ts`** injects a `timeout` into every bash and powershell call. This
  extension honours that timeout **after** the handoff as well — measured before it was wired:
  `timeout: 2` with a 10 s sleep was still running at 4.2 s, so the handoff had silently turned
  "at most 2 s" into "forever". A job that exceeds it is killed and the wake says `timed out`.

## Why `steer` and not `followUp`

pi drains a `followUp` only after the whole agent loop ends. Measured on session `<session-id>`:
four jobs finished 90–148 s before their messages were delivered, and each one then started an
extra turn.

```
03:09:25  m6 exits 0        ← model not told
03:11:54  m6 message        ← 148 s later, after the run ended
```

A `steer` is drained at the next tool step of the same run. The grace window is what keeps that
channel open: a tool call that blocks for 100 s holds every queued steer behind it.

## Windows

- **Shell resolution** goes through `getShellConfig()`, so Git Bash, niubash or a `shellPath`
  setting are all honoured without this extension knowing what a shell is.
- **Process tree kill** uses `taskkill /F /T`. `process.kill(-pid)` is ESRCH on Windows because
  there are no process groups, and `process.kill(pid)` kills only the shell while grandchildren
  keep running.
- **Kill verdicts are honest.** `taskkill /T` walks recorded parent pids, so a child that
  re-parented past a shell that exited is invisible to it — and it still exits 0. That case
  reports `unverified` rather than claiming success.
- **Log paths are printed in a form the shell can read** (`/c/Users/…`, not `C:\Users\…`). Git Bash
  eats backslashes, and a model that pastes `C:\Users\…` into `cat` gets ENOENT.

## Install

From GitHub:

```sh
pi install git:github.com/hwei/pi-jobkeeper
# then /reload
```

From npm (once published):

```sh
pi install npm:@h00w/pi-jobkeeper
```

Or load it for one session from a checkout without touching settings:

```sh
pi -ne -e ./src/index.ts
```

## Configuration

| Setting | Default | Meaning |
|---|---|---|
| `graceMs` (override) | `5000` | How long a command may hold the turn |
| root | `~/.pi/agent/jobkeeper` | Job sidecars and logs |

Not `~/.pi/jobs`: the npm package `pi-jobs` uses that path for an unrelated marker-file protocol.

## Tests

The suite is split by subject, because each file fails for a different reason and a 118-check file
that takes 35 s tells you less than three that name their own area.

```sh
bun run tests/smoke.ts      # core: pure-wait detection, grace, exit codes, wake, reload, log budget
bun run tests/wait.ts       # `jobs wait`, wake coalescing, tail dedupe, timeout attribution, list bound
bun run tests/survivors.ts  # the Windows orphan heuristic (mostly: what it must NOT claim)
bun run tests/compat.ts     # this machine's documented shell traps
```

`smoke.ts` covers pure-wait detection in every spelling, the grace window releasing the turn, the
real exit code surviving, the log existing at handoff and containing the whole run, the printed path
being runnable, and the `jobs` tool's list/log paths plus the reload recovery path.

`wait.ts` pins the control-flow contract: blocking preemptible `jobs wait` (direct completion with
no double wake, coalescing, `input` and `hasPendingMessages()` preemption, `AbortSignal` and
`timeout` without killing jobs, idle/in-flight fast paths), honest survivor reporting, and the
once-per-job-set `agent_before_settle` reminder. `jobs wait` must never set `terminate: true`.

`survivors.ts` is a heuristic that can kill processes, so most of it asserts the negatives: a
heredoc XML payload containing `&amp;` is not a backgrounded command, a quoted `&` is not one, a
process that predates the job is not its child, the same script on a different port is a different
server, and a pid owned by a live job is never claimed by another job.

`compat.ts` runs the specific traps `~/.pi/agent/AGENTS.md` records — backslash loss, the POSIX
drive-path form, exit-code fidelity, a `shellCommandPrefix`-shaped prologue, UTF-8 through the pipe,
stderr capture, the real `python`, and a long command handing off — through the same `exec` path the
extension uses. Measured on this machine (Git Bash):

```
shell: C:\Program Files\Git\bin\bash.exe
echo F:\temp  ->  "F:temp"        <- the documented trap, still real
```

That line is why the pointer prints `/c/Users/…` rather than `C:\Users\…`.

## Measuring whether it works

Tests prove the parts; they do not prove the model changed its habits. That is measured from a real
session's transcript:

```sh
python tools/measure.py                 # newest session in this project
python tools/measure.py --all           # every session here, as a trend
python tools/measure.py --json          # machine-readable
python tools/measure.py --calibrate <baseline.jsonl>   # exit 1 if the tool drifted
```

It prints sleep counts, polling loops, `jobs` action usage, wake/job ratio, timeouts and job
durations, then compares them against the 2026-11-10 baseline with `DOWN`/`UP`/`same` per row.

**Calibrate first.** Running it against the baseline session must print `calibrated` and exit 0; that
is the tool's own regression test, and a `DRIFT` result makes every later comparison meaningless.

**See [`docs/evaluating.md`](docs/evaluating.md) for what each column means, what "better" looks
like, and the warning signs.** It also records two places where the hand-written numbers in
`docs/improv-2026-11-10.md` disagree with the script (tool-call counts, loop counts) and why the
script's are the ones to use.

## Windows: survivors after a kill

`taskkill /F /T` walks recorded parent pids, so a child that re-parented past the shell is
invisible to it — and it still exits 0. That is why `killTree` returns `unverified` rather than
claiming success. But `unverified` was only honest, not actionable. Measured on a 220-job session:
`job-54` timed out holding `:8766`, and the model then spent a manual `Get-NetTCPConnection` +
`Stop-Process` hunt per verification round, five PIDs deep. Four more jobs of the shape
`(nohup python serve_overlay.py … &)` exited 0 and left the server behind too.

So a command that can detach is scanned after it finishes. The wake carries one line with the action
in it, not a pid dump:

```
[job-54] exited 0 after 5s
log: /c/Users/…/job-54.log
⚠ :8766 still held by 61776 — `jobs kill job-54 force=true`
Look at job-54 before replying.
```

`jobs log` still shows the full pid and command line for a reader who needs to judge *what* it is.

### Two tiers, because the cheap one is usually enough

Orphans in practice hold a **port** — that is what makes them painful. And the two ways to find them
differ 20x in cost, measured on this machine:

| lookup | measured |
|---|---|
| `netstat -ano -p TCP` | **54 ms** |
| `Get-CimInstance Win32_Process \| ConvertTo-Json` | **1094 ms** |

So a command that names a port (`--port 8766`, `--port=8766`, `PORT=3000`, `127.0.0.1:8080`) gets a
`netstat` lookup for that port only, and a hit is answered with the pid. A lookup that finds nothing
is a real answer: the thing this job would have held is not held, so the process table is not
consulted at all. Only a detachable command with no declared port falls back to the full table — the
`nohup`-with-no-port case, or a port passed through a variable that cannot be resolved.

Measured on the 220-job session: 22 candidates by the detach test, 13 of which declare a port, so
most take the 54 ms path. Before `stripInertText`, 9 of those 22 were Python heredocs containing
`&amp;` — 1.1 s each, to look for a process that never existed.

The scan is conservative: **two** distinctive command tokens must match (launchers, builtins, flag
names and bare repo paths do not count), a process older than the job is never claimed, and PIDs
owned by a live job are excluded. A false positive would kill a sibling server; a false negative is
what already happened.

The real fix is a Job Object (`JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE` + `TerminateJobObject`), which
needs a native addon or an install-time helper. That is still open.

## Limits

- A job adopted after a reload has no `ChildProcess`, so it cannot be signalled and its exit code is
  unknown. It says so instead of guessing.
- Survivor detection is a command-line heuristic, not a job object. It will miss a child whose
  command line shares fewer than two tokens with the job's, and `kill force` trusts it.
- `background: true` is the one way a call has no default timeout. It is a separate field, visible
  in the transcript, and the model only gets it after its own job id comes back.
- No TUI panel. `jobs` state is on disk and in the wake.
- No stall detection. A legitimately quiet 60 s compile is not an error, and reporting it costs a
  full run each time.

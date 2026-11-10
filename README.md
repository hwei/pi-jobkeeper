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
| Job exceeds the call's `timeout` | Killed, and the wake says it timed out |
| `sleep 100` while a job is running | Refused, with the reason and the handoff stated |
| Model asks for job state | `jobs` tool: `list` every job, `log` the tail of one, `kill` a running one |
| `pi -p` / `--mode json` | **Not registered at all.** No bash override, no tools |
| Session shutdown | Running jobs are killed; logs are kept |
| `reload` | Job history is reloaded from the sidecars; a job that was running is re-registered as `aborted` and reported as unsupervised |
| Log exceeds 4 MB | The file stops at the budget with a truncation marker; the in-memory tail keeps the newest lines |

The wake never bundles the log. It is a pointer: id, state, log path, and the last few lines. A
model that needs the detail reads the file, or calls `jobs log`.

The log is the **whole** run: output produced during the grace window is buffered into it too, so
`Full output: <log>` in the pointer is not a promise the file only half keeps.

### The `jobs` tool

It cannot start commands or wait for anything, so it never becomes a second way to run a command
and never competes with `bash`. Three actions:

```
list                              job-1  running 8s   sleep 15; echo job-done
log id=job-1 lines=40             job-1 exited 0 after 15s\nlog: /c/Users/…/job-1.log\n…tail…
kill id=job-1                     Killed job-1: unverified. …
```

The tail is the newest output: the live ring if the process has any, the file otherwise, so it still
answers after a reload — which is exactly when a model is most likely to ask. `reconcile()`
registers the sidecars it finds, so a `jobs log` after a reload resolves instead of throwing
`No job job-1`.

A finished job's `after Ns` is how long it ran, frozen when it ended. It does not grow with the
time since. A job recorded before that field existed reports `(duration unknown)` rather than
inventing `after 0s`.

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

pi drains a `followUp` only after the whole agent loop ends. Measured on session `01a1aecd`:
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

```sh
pi install F:\interesting\pi-jobkeeper
# then /reload
```

Or load it for one session without touching settings:

```sh
pi -ne -e F:/interesting/pi-jobkeeper/src/index.ts
```

## Configuration

| Setting | Default | Meaning |
|---|---|---|
| `graceMs` (override) | `5000` | How long a command may hold the turn |
| root | `~/.pi/agent/jobkeeper` | Job sidecars and logs |

Not `~/.pi/jobs`: the npm package `pi-jobs` uses that path for an unrelated marker-file protocol.

## Tests

```sh
bun run tests/smoke.ts     # 39 checks: detection, grace, exit codes, wake, jobs tool
bun run tests/compat.ts    # this machine's documented shell traps
```

`smoke.ts` covers pure-wait detection in every spelling, the grace window releasing the turn, the
real exit code surviving, the log existing at handoff, the printed path being runnable, and the
`jobs` tool's list/log paths.

`compat.ts` runs the specific traps `~/.pi/agent/AGENTS.md` records — backslash loss, the POSIX
drive-path form, exit-code fidelity, a `shellCommandPrefix`-shaped prologue, UTF-8 through the pipe,
stderr capture, the real `python`, and a long command handing off — through the same `exec` path the
extension uses. Measured on this machine (Git Bash):

```
shell: C:\Program Files\Git\bin\bash.exe
echo F:\temp  ->  "F:temp"        <- the documented trap, still real
```

That line is why the pointer prints `/c/Users/…` rather than `C:\Users\…`.

## Limits

- A job adopted after a reload has no `ChildProcess`, so it cannot be signalled and its exit code is
  unknown. It says so instead of guessing.
- No TUI panel. `jobs` state is on disk and in the wake.
- No stall detection. A legitimately quiet 60 s compile is not an error, and reporting it costs a
  full run each time.

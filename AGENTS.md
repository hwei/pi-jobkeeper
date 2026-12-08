# Working in pi-jobkeeper

A pi extension: a shell command that outlives a 5 s grace becomes a background job, and its
completion reaches the model as a steer. Everything is measured, so **read
[`docs/evaluating.md`](docs/evaluating.md) before claiming a behaviour change works.**

## Before you change behaviour

1. Read `docs/evaluating.md`. It defines the baseline (session `01a1c432-…`, 220 jobs), what each
   metric means, and what "better" looks like.
2. Calibrate the measuring tool:
   ```sh
   python tools/measure.py --calibrate "C:/Users/willhuang/.pi/agent/sessions/--F--C3-c3-client-tree4--/2026-11-10T06-43-01-651Z_01a1c432-1f92-7540-8a51-c1b810b1257e.jsonl"
   ```
   It must print `calibrated` and exit 0. `DRIFT` means the script no longer reproduces the
   baseline and no later comparison means anything. Fix that first.
3. Make the change, run the tests, then measure a **real** session. A session that deliberately
   exercises the new feature measures the test, not the workflow.

## The one measurement that matters

`slpCmd` (job commands containing a `sleep`) and `loop` (polling loops). The baseline is
180/220 = 82% and 65. The point of `jobs wait` is that a model which wants to wait gets an action to
call instead of inventing `for i in $(seq 1 30); do sleep 4; done`.

`wait` staying 0 across sessions means the feature is not reaching the model — check `/reload` and
the bash `promptGuidelines` before touching anything else.

## Tests

```sh
bunx tsc --noEmit -p tsconfig.json   # src only; tests are run by bun directly
bun run tests/smoke.ts               # core: detection, grace, exit codes, wake, reload, log budget
bun run tests/wait.ts                # `jobs wait`, coalescing, tail dedupe, timeout attribution
bun run tests/survivors.ts           # the Windows orphan heuristic (mostly the negatives)
bun run tests/compat.ts              # this machine's documented shell traps
```

All four must pass. `tests/harness.ts` holds the shared `check`/`done` helpers.

## Environment traps that already bit this repo

- **`bash` heredocs are unreliable here.** `cat > f.py <<'PY'` got eaten by the tool layer twice
  during development. Write files with the `write` tool, not a heredoc.
- **`/tmp/x` means `<drive>:\tmp\x` to native tools.** `python /tmp/script.py` fails where
  `bun run /tmp/script.ts` works, because bun resolves the MSYS path and Python 3.9 does not. Use
  `$TEMP`-derived absolute paths for Python.
- **A zh-CN console is GBK.** Anything printed by a Python tool must re-encode stdout
  (`sys.stdout.reconfigure(encoding="utf-8", errors="replace")`) or non-ASCII becomes mojibake in
  the transcript.
- **`process.kill(pid, 0)` works as a liveness probe on Windows** (verified: returns EPERM/ESRCH
  correctly). `taskkill /F /T` still cannot see a re-parented child, which is the whole reason
  `src/survivors.ts` exists.
- **Never run PowerShell through bash** — blocked by `~/.pi/agent/extensions/no-bash-pwsh.ts`, and
  the guard is right: bash eats `$env:` and the UTF-8 preamble before pwsh sees them.
- **pi 1.8.0 moved the bash command out of argv on Windows** (breaking change, 2026-12-03,
  [pi#12340]). `getShellConfig()` returns `commandTransport: "env"` for Git Bash and expects the
  command in `PI_BASH_COMMAND`; appending it to `args` instead runs the wrapper with no payload and
  every call fails with `bash: line 1: PI_BASH_COMMAND: pi: the command was not passed in
  PI_BASH_COMMAND` (exit 127). `src/operations.ts` `bashSpawner` therefore handles `"env"`
  alongside `"stdin"`; the stale 1.5.0 types under `node_modules` (only `"argv" | "stdin"`) hid it
  for a day, so `tests/compat.ts` now runs against the host's pi through a junction and fails 12
  checks if this regresses. Any new spawn site must ask `commandTransport`, never assume argv.

## Where things live

| file | what it holds |
|---|---|
| `src/index.ts` | tool registration: bash/powershell overrides, the `jobs` tool, wake delivery |
| `src/operations.ts` | the grace race, spawners, the handoff pointer |
| `src/jobstore.ts` | job records, logs, wake coalescing and text, list/log/kill/reap |
| `src/survivors.ts` | two-tier orphan scan (netstat port lookup, then process table) |
| `src/kill.ts` | process-tree kill and its honest verdicts |
| `src/timeout.ts` | the absorbed shell default/cap policy |
| `src/waitguard.ts` | detection and refusal of `sleep 100`-style pure waits |
| `docs/evaluating.md` | the baseline, the metrics, how to read a measurement |
| `docs/improv-2026-11-10.md` | the original proposal; some counts differ from the script (see above) |

## Commit style

Commit messages state the measured fact behind a change and the failure it prevents, not just what
the diff does. Look at `git log -3` for the shape.

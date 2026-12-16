# Evaluating jobkeeper

How to tell whether this extension is actually keeping the turn moving, from a real session's
transcript rather than from an impression. Written for the next agent that starts work here:
**read this before claiming an improvement.**

```sh
python tools/measure.py                 # newest session in this project
python tools/measure.py --all           # every session here, as a trend
python tools/measure.py <session.jsonl> # one transcript (e.g. the baseline on another disk)
python tools/measure.py --json          # machine-readable, for diffing two runs
python tools/measure.py --calibrate <baseline.jsonl>   # exit 1 if the tool has drifted
```

The script exits 0 in normal use. It is an observation tool, not a gate — a single session with one
long build moves every average, and treating it as a pass/fail check would train you to game it.
The one exception is `--calibrate`, which exits 1 when the measuring code no longer reproduces the
recorded baseline.

## 1. What the numbers mean

```
session               jobs jCalls wait  wake  slpCmd  slpN  loop slpTail  t/o   p50s   p90s
2026-11-10T06-43-01    220      1    0   220     180   346    65      25    5 18.378 62.175
```

| column | meaning | why it matters |
|---|---|---|
| `jobs` | background jobs recorded in the sidecars | the denominator for everything below |
| `jCalls` | `jobs` tool calls | the direct measure of whether `wait` reaches the model |
| `wait` | of those, `action: "wait"` | if this is 0, the feature is not being used **at all** |
| `badWait` | waits that answered "nothing will wake you" and were followed by a wake at the same tool step | **should be 0.** 59 of 223 post-ship waits were this; fixed 2026-11-17 (see §6) |
| `wake` | jobkeeper steers delivered | compare with `jobs`: a ratio well under 1 in a *concurrent* session means coalescing fired. Exactly 1.0 in a session that waits job-by-job is correct, not a bug — see §4 |
| `slpCmd` | job commands containing a `sleep` | **the headline number.** A sleep that became a job is a sleep that held the turn |
| `slpN` | `sleep` occurrences in those commands | one command can sleep several times |
| `loop` | of those, `for`/`while` polling loops | the model inventing its own wait. Should go to ~0 |
| `slpTail` | `sleep N; tail …` commands | the "wait and then look" pattern `jobs wait` replaces |
| `t/o` | jobs killed by their call `timeout` | a timeout at the 120 s default means a long build without `background: true` |
| `p50s` / `p90s` | job duration | p50 18 s means most commands become jobs; that is expected, not a bug |

## 2. The baseline

Measured by running this script against the session recorded in
`docs/improv-2026-11-10.md` (session `01a1c432-1f92-7540-8a51-c1b810b1257e`, 83 MB, 220 jobs):

```
jobs        220        215 exited, 5 timeout
bash calls  755        read 163, powershell 11, jobs 1
sleep       180/220 job commands, 346 occurrences, 5352 s (1.49 h)
loops       65         `for i in … sleep …`
sleep+read  25         `sleep N; tail …`
duration    p50 18.4 s, p90 62.2 s, max 122.2 s, 103.4 min total
wakes       220        exactly one per job — no coalescing
```

`BASELINE` at the top of `tools/measure.py` holds these values, and the comparison block prints
`DOWN` / `UP` / `same` against each one.

**Before trusting any new number, run `--calibrate` against the baseline session:**

```sh
python tools/measure.py --calibrate \
  "C:/Users/willhuang/.pi/agent/sessions/--F--C3-c3-client-tree4--/2026-11-10T06-43-01-651Z_01a1c432-1f92-7540-8a51-c1b810b1257e.jsonl"
```

It must print `calibrated: the tool reproduces the recorded baseline.` and exit 0. If it prints
`DRIFT`, the regexes or the sidecars changed and no later comparison means anything — fix that
first. This is the script's own regression test, and it is why the `BASELINE` block records the
script's output rather than the proposal's hand count.

Sidecar directories are pruned after 14 days (`RETENTION_DAYS` in `src/jobstore.ts`), so the
baseline's own `~/.pi/agent/jobkeeper/<session-id>/` directory no longer exists. When no sidecars
are found, `measure.py` reconstructs job records from the transcript's handoff pointers
(`Running in background as job-N`) and jobkeeper wakes, and says so in its output. Commands come
exactly from the `toolCall` arguments; durations are approximated from message timestamps instead
of the sidecar's `startedAt`/`endedAt`. The calibration above still passes this way.

### Two places the hand-written proposal disagrees with the script

Both are recorded because the proposal's numbers are the ones people quote from:

- **Tool calls.** The proposal says `bash 1497`, `1689` total. Counting `toolCall` content blocks in
  the transcript gives `bash 755`, `943` total. 1497 is close to double 755, so the hand count
  probably added the tool *results* to the calls. Blocks are authoritative: one assistant block per
  call. Every result has a matching call in this transcript (755 = 755), which confirms the block
  count rather than contradicting it.
- **Loops and sleep-then-read.** The proposal says 64 and 22; the script says 65 and 25. The regex
  is slightly broader — it counts `while [ … ]` and one `sleep 5; grep …`. The hand count is not
  wrong so much as narrower. Either number is fine as long as the comparison uses the same method,
  which is why `BASELINE` stores the script's output.

## 3. What "better" looks like

The mechanism, not just the metric: a model that wants to wait now has an action to call
(`jobs` with `action: "wait"`) instead of inventing a polling loop, because ending a turn without a
tool call does not feel like waiting.

| signal | baseline | what to expect |
|---|---|---|
| `wait` | 0 (feature did not exist) | **> 0.** If it stays 0, the feature is dead weight — check `/reload` and the bash guidelines first |
| `loop` | 65 | near 0 |
| `slpTail` | 25 | near 0 |
| `slpCmd` | 180/220 = 82% | well under 82%. Some sleeps are legitimate (`adb shell input …; sleep 2`) and should stay |
| `badWait` | 0 (feature did not exist) | **must be 0.** A non-zero value means `wait` is contradicting a wake that is already in flight |
| `wake/job` | 1.0 | **< 1** in a session that keeps several jobs in flight. Exactly 1.0 in a session that waits on one job at a time is correct: measured on `01a1e84b`, 64% of jobs ended while nothing else was running, so there was nothing to coalesce |
| `t/o` | 5 | 0 or near it, once long builds use `background: true` |
| `jobs` total calls | 1 | many more, and mostly `wait` / `log`, not `list` |
| `survivor jobs` | 0 (feature did not exist) | > 0 in any session that runs a resident server, with `jobs kill … force=true` in the transcript |

`slpCmd` will not reach 0 and should not: `sleep 3` between an `adb tap` and a `screencap` is part
of the test, not a wait. What should disappear is sleep as *the* waiting mechanism — the polling
loop and the `sleep N; tail` pair.

## 4. Warning signs and what they mean

| observation | likely cause |
|---|---|
| `wait` stays 0 across sessions | extension not reloaded, or the bash `promptGuidelines` do not name it. Check `jobs` actions: all `log`/`list` means the model is using the tool but not that action |
| `wait` > 0 but the model keeps talking after it | `terminate: true` is advisory in pi: it only ends the run when **every** finalized result in the batch is terminating. A `jobs wait` issued in parallel with another tool call in the same assistant message will not end the turn |
| `wake/job` exactly 1.0 over a long session | first check the job timelines: if most jobs ended with no other job running, or consecutive `endedAt`s are never within the 1.5 s window, 1.0 is the correct answer and coalescing had nothing to merge. Measured on `01a1e84b`: 0 pairs of jobs ended within 1.5 s of each other, because the workflow waits on each job before starting the next |
| `badWait` > 0 | a `jobs wait` answered "No running jobs" while a completion was already queued but not yet drained into the transcript. The counter is `pendingWakeCount()` in `src/jobstore.ts`; if this regresses, `markWakeLanded()` is probably not being called from the `message_start` handler |
| `t/o` still 5-ish | `background: true` is not being used, or a long build is not passing it |
| `survivor jobs` 0 but the transcript shows manual `Get-NetTCPConnection` / `Stop-Process` | tier 1 did not match: the port was probably passed as `$VAR` rather than a literal, so it fell to tier 2 and missed |
| `jobs store: (none found)` | jobkeeper did not run in that session, or the session id does not match the sidecar directory. Not a bug in the extension |

## 5. How to run a comparison

1. `/reload` (or start a fresh session) so the new code is loaded. A transcript from before the
   reload measures the old behaviour — the `2026-11-10T10-03-06` session in this repo is exactly
   that: 47 `jobs` calls, all `log`, zero `wait`, because it predates the action.
2. Do a normal session of real work. The point is not to exercise `wait` deliberately; a session
   that only tests `wait` measures the test, not the workflow.
3. `python tools/measure.py` and read the `DOWN`/`UP` block.
4. For a trend rather than one sample, `python tools/measure.py --all` — the table is one row per
   session, oldest first.

A single session is a sample, not a result. The baseline was chosen precisely because it was an
unusually bad one (a 103-minute session of screenshot verification), so a normal short session will
look better on every column for reasons that have nothing to do with this change. Compare sessions
of similar shape, or look at the ratios (`slpCmd/jobs`, `wake/jobs`) rather than the totals.

## 6. Reproducing the baseline by hand

If the script ever disagrees with itself, these are the two primitives it is built on:

```python
import json
# Tool calls: one `toolCall` content block per call, inside an assistant message entry.
tool_calls = []
for line in open(transcript, encoding="utf-8"):
    entry = json.loads(line)
    if entry.get("type") != "message":
        continue
    message = entry.get("message") or {}
    if message.get("role") == "assistant":
        tool_calls += [b for b in message.get("content") or [] if b.get("type") == "toolCall"]

# Wakes: a `custom_message` entry whose customType is "jobkeeper".
wakes = sum(
    1
    for line in open(transcript, encoding="utf-8")
    if json.loads(line).get("customType") == "jobkeeper"
)
```

Job records live at `~/.pi/agent/jobkeeper/<session-uuid>/job-N.json`, with a `command`, `state`,
`startedAt`, `endedAt`, and `survivors` when the orphan scan found something. The session UUID is in
the transcript filename: `2026-11-10T06-43-01-651Z_01a1c432-….jsonl`.

## 7. What a measurement found on 2026-11-17, and what it changed

Measured over 11 sessions / 382 jobs since `jobs wait` shipped, plus a deep read of session
`01a1e84b` (drift-foundry, 76 jobs, 73 waits):

```
wait        223   the action is in the workflow, not just in the prompt
slpCmd      43/382 = 11%         (baseline 82%)
loop        1                    (baseline 65)
slpTail     3                    (baseline 25)
badWait     59 / 223 = 26%       <- the one metric that was not yet a column
t/o         21
survivors   7
```

Four things were fixed, each with the failure it prevents:

| change | measured failure it prevents |
|---|---|
| `pendingWakeCount()` counts handed-off wakes; `markWakeLanded()` clears them from `message_start` | `wait` said "nothing will wake you except the user" and a wake arrived 3 ms later — 59 of 223 waits |
| `taskkill` and `killSurvivors` are async instead of `spawnSync` | 11 concurrent jobs timed out and reported `after 171s` when the limit was 120 s: 50.7 s of serial `taskkill`, 4.5 s of frozen event loop per burst |
| `handoffText` suggests `background: true` when the command detached a process | 1 of 69,124 shell calls ever used `background: true`, while 13 of 46 timed-out jobs had a `nohup … &` server reaped by the 120 s default |
| `pruneOldSessions()` deletes session dirs untouched for 14 days, never the current one | 150 MB of logs over 52 sessions, 148 MB of it one pre-budget crash-loop log |

`wake/job = 1.0` was **not** a defect. The workflow waits on one job before starting the next, so
there was nothing to coalesce: in `01a1e84b`, 0 pairs of jobs ended within the 1.5 s window. Judge
coalescing by whether concurrent jobs exist, not by the ratio alone.

One limit worth knowing when reading the survivor numbers: the scan works from the *command text*.
A listener started inside a file the command invokes (`node -e "…listen(18791)"` inside a TS
script) is invisible to it, so a wake with no `⚠` line is not proof the port is free.

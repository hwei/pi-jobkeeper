#!/usr/bin/env python
"""Measure whether jobkeeper is actually keeping the turn moving.

Usage
    python tools/measure.py                     # newest session in this project
    python tools/measure.py --all               # every session in this project
    python tools/measure.py <session.jsonl>     # one transcript
    python tools/measure.py --json              # machine-readable, for diffing runs

Why this exists
    The proposal in docs/improv-2026-11-10.md was written from one session's numbers. Those are the
    baseline this script reproduces, so "did the change work" is a measurement rather than an
    impression. See docs/evaluating.md for how to read the output.

    Baseline session (83 MB transcript, 220 jobs, 215 exited / 5 timeout):
        bash 1497   read 164   powershell 13   jobs 1
        job commands containing `sleep`   180 / 220
        `sleep` occurrences in job commands   346   (1.49 h of sleeping)
        `for i in ... sleep` polling loops   64
        `sleep N; tail ...` commands   22
        job duration   p50 18.4 s   p90 64.8 s   max 122.2 s

    After `jobs wait`, wake coalescing and the orphan scan, "better" looks like:
        - `jobs` calls up sharply, `sleep` down. A model that wants to wait now has an action to
          call instead of inventing a polling loop.
        - fewer jobs for the same amount of work: fewer `sleep 25; tail` wrappers.
        - one wake per burst instead of one per job (wake/job ratio below 1 means coalescing works).
        - timeouts hitting the 120 s default mean `background: true` is not being used for builds.

    Read it as a trend across sessions. One session with a long build moves every average.

Exit code is always 0: this is an observation tool, not a gate.
"""

import argparse
import datetime
import glob
import json
import os
import re
import sys
from collections import Counter

# A sleep in the command text. `sleepy` and `sleep.sh` are not it.
SLEEP_RE = re.compile(r"(?:^|[\s;&|(])sleep\s+(\d+(?:\.\d+)?)([smhd]?)\b")
UNIT_SECONDS = {"": 1, "s": 1, "m": 60, "h": 3600, "d": 86400}
# A polling loop: `for i in $(seq ...)` or `while ...; do ... done`.
# `\bfor\s+\w+\s+in\b` matches `for i in 1 2 3`, `for i in $(seq 1 30)`, `for f in *.log`.
LOOP_RE = re.compile(r"\bfor\s+\w+\s+in\b|\bwhile\s+\[|\bwhile\s+true\b")
# `sleep N; tail ...` — waiting and then reading, which is exactly what `jobs wait` replaces.
# The leading `(?:^|[;&|]\s*)` means the sleep is a separate command, not part of a longer one.
SLEEP_TAIL_RE = re.compile(r"(?:^|[;&|]\s*)sleep\s+\d+(?:\.\d+)?[smhd]?\s*[;&|]\s*[^;&|]*\b(tail|cat|grep|head)\b")
UUID_RE = re.compile(r"_([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$")

#
# The baseline, measured by running this script against the session in
# docs/improv-2026-11-10.md: 01a1c432-1f92-7540-8a51-c1b810b1257e.
#
# These are *this script's* numbers, not the ones written by hand in that proposal. The two differ
# in two columns, and the reasons are worth knowing before either is trusted:
#
#   - tool calls: the proposal lists bash 1497 / 1689 total; counting `toolCall` content blocks in
#     the transcript gives bash 755 / 943 total. The proposal's number is very close to double the
#     block count, so it probably counted calls and results together. Blocks are the authority:
#     one assistant block per call.
#   - polling loops / sleep-then-read: 64/22 in the proposal, 65/25 here. This regex is slightly
#     broader (it counts `while [ … ]` and a `sleep; grep` that the hand count missed).
#
# Everything else reproduces exactly: 220 jobs, 180 with a sleep, 346 sleeps, 1 `jobs` call,
# 5 timeouts, p50 18.4 s, 103.4 min of job time.
#
BASELINE = {
    "label": "baseline 2026-11-10",
    "bash_calls": 755,
    "tool_calls_total": 943,
    "jobs": 220,
    "jobs_calls": 1,
    "wakes": 220,
    "job_sleep_commands": 180,
    "job_sleep_occurrences": 346,
    "job_loops": 65,
    "job_sleep_then_read": 25,
    "timeouts": 5,
    "duration_p50": 18.4,
    "duration_p90": 62.2,
    "wake_per_job": 1.0,
}


def project_sessions_dir(cwd=None):
    """pi names a project's session directory after its cwd, with separators turned into '-'.

    `F:/interesting/pi-jobkeeper` becomes `--F--interesting-pi-jobkeeper--`: every `:` and every
    path separator becomes `-`, and the whole thing is wrapped in `--`.
    """
    base = os.path.join(os.path.expanduser("~"), ".pi", "agent", "sessions")
    if cwd is None:
        cwd = os.getcwd()
    normalised = re.sub(r"[:/\\]", "-", os.path.abspath(cwd))
    candidate = os.path.join(base, "--" + normalised + "--")
    return candidate if os.path.isdir(candidate) else None


def jobkeeper_dir(session_file):
    """jobkeeper stores sidecars under <root>/<session-id>/; root is ~/.pi/agent/jobkeeper."""
    match = UUID_RE.search(os.path.basename(session_file))
    if not match:
        return None
    path = os.path.join(os.path.expanduser("~"), ".pi", "agent", "jobkeeper", match.group(1))
    return path if os.path.isdir(path) else None


def percentile(values, p):
    if not values:
        return None
    ordered = sorted(values)
    index = min(len(ordered) - 1, int(round((p / 100.0) * (len(ordered) - 1))))
    return ordered[index]


def timestamp_ms(value):
    """Milliseconds since epoch from an ISO timestamp or numeric value, or None."""
    if isinstance(value, (int, float)):
        return int(value)
    if not value:
        return None
    try:
        text = str(value).strip()
        if text.endswith("Z"):
            text = text[:-1] + "+00:00"
        return int(datetime.datetime.fromisoformat(text).timestamp() * 1000)
    except (ValueError, TypeError, OSError):
        return None


def sleeps_in(command):
    """(occurrences, total seconds) for sleeps in a command."""
    total = 0.0
    count = 0
    for match in SLEEP_RE.finditer(command or ""):
        count += 1
        total += float(match.group(1)) * UNIT_SECONDS.get(match.group(2), 1)
    return count, total


def read_transcript(path):
    tool_calls = Counter()
    bash_commands = []
    powershell_commands = []
    jobs_actions = Counter()
    wakes = 0
    tool_errors = 0
    tool_results = 0
    # Ordered stream, so "wait said nothing is coming, then a wake arrived" can be detected. A
    # per-column count cannot see order, and order is the whole bug: the wait result and the wake are
    # milliseconds apart.
    events = []
    call_action = {}
    call_commands = {}
    jobs_by_id = {}
    reconstructed_jobs = []

    with open(path, "r", encoding="utf-8", errors="replace") as handle:
        for line in handle:
            line = line.strip()
            if not line:
                continue
            try:
                entry = json.loads(line)
            except ValueError:
                continue

            kind = entry.get("type")
            if kind == "custom_message":
                # A wake is a custom_message with customType "jobkeeper".
                if entry.get("customType") == "jobkeeper":
                    wakes += 1
                    events.append(("wake", None))
                    # Rebuild the job record when the sidecar has been pruned (RETENTION_DAYS = 14).
                    details = entry.get("details") or {}
                    states = details.get("states") if isinstance(details.get("states"), list) else None
                    if states is None and details.get("id"):
                        states = [details]
                    if states is None:
                        match = re.search(r"\[(job-\d+)\]\s+(exited|timed out|killed)", entry.get("content") or "")
                        if match:
                            states = [{
                                "id": match.group(1),
                                "state": "timeout" if match.group(2) == "timed out" else match.group(2),
                            }]
                    ended_at = timestamp_ms(entry.get("timestamp"))
                    for state in states or []:
                        record = jobs_by_id.get(state.get("id"))
                        if record is None:
                            continue
                        record["state"] = state.get("state") or record.get("state")
                        if "exitCode" in state:
                            record["exitCode"] = state.get("exitCode")
                        if ended_at is not None:
                            record["endedAt"] = ended_at
                continue
            if kind != "message":
                continue

            message = entry.get("message") or {}
            role = message.get("role")
            if role == "assistant":
                for block in message.get("content") or []:
                    if block.get("type") != "toolCall":
                        continue
                    name = block.get("name") or "?"
                    tool_calls[name] += 1
                    args = block.get("arguments") or {}
                    if name == "jobs":
                        call_action[block.get("id")] = args.get("action") or "?"
                    if name == "bash":
                        bash_commands.append(args.get("command") or "")
                    elif name == "powershell":
                        powershell_commands.append(args.get("command") or "")
                    elif name == "jobs":
                        jobs_actions[args.get("action") or "?"] += 1
                    if name in ("bash", "powershell") and args.get("command"):
                        call_commands[block.get("id")] = args.get("command")
                events.append(("assistant", None))
            elif role == "toolResult":
                tool_results += 1
                if message.get("isError"):
                    tool_errors += 1
                tool_name = message.get("toolName")
                text = "".join(
                    block.get("text", "") for block in message.get("content") or [] if block.get("type") == "text"
                )
                if tool_name in ("bash", "powershell"):
                    command = call_commands.get(message.get("toolCallId"))
                    handoff = re.search(r"Running in background as (job-\d+)", text)
                    if handoff and command is not None and handoff.group(1) not in jobs_by_id:
                        started = timestamp_ms(entry.get("timestamp"))
                        duration = message.get("durationMs")
                        if started is not None and isinstance(duration, (int, float)):
                            started -= int(duration)
                        record = {
                            "id": handoff.group(1),
                            "command": command,
                            "state": "running",
                            "exitCode": None,
                            "startedAt": started,
                            "endedAt": None,
                        }
                        jobs_by_id[record["id"]] = record
                        reconstructed_jobs.append(record)
                if tool_name != "jobs":
                    continue
                events.append(("jobsResult", (call_action.get(message.get("toolCallId")), text)))

    return {
        "tool_calls": tool_calls,
        "bash_commands": bash_commands,
        "powershell_commands": powershell_commands,
        "jobs_actions": jobs_actions,
        "wakes": wakes,
        "tool_results": tool_results,
        "tool_errors": tool_errors,
        "events": events,
        "reconstructed_jobs": reconstructed_jobs,
    }


def misleading_waits(events):
    """Count `jobs wait` calls that denied a wake which then arrived at the same tool step.

    Session 01a1e84b, 07:04:44: the wait result said "No running jobs; nothing will wake you except
    the user" and the jobkeeper steer landed 3 ms later, in the same batch of tool results. The
    cause was a completion already handed to pi but not yet drained into the transcript, which the
    store counted as neither running nor pending.

    A wake arriving *after* the model's next assistant message is not the same thing: by then the
    model has already acted on the wait text. Only a wake before the next assistant message counts.
    """
    denied = 0
    for index, (kind, payload) in enumerate(events):
        if kind != "jobsResult":
            continue
        action, text = payload
        if action != "wait":
            continue
        if not text.startswith(("No running jobs", "0 jobs")):
            continue
        for later_kind, _ in events[index + 1 :]:
            if later_kind == "wake":
                denied += 1
                break
            if later_kind == "assistant":
                break
    return denied



def read_jobs(path):
    """Sidecar records: one job-*.json per background job."""
    records = []
    for record_path in glob.glob(os.path.join(path, "job-*.json")):
        try:
            with open(record_path, "r", encoding="utf-8") as handle:
                records.append(json.load(handle))
        except (ValueError, OSError):
            continue
    return records


def summarize(transcript_path, label):
    transcript = read_transcript(transcript_path)
    store = jobkeeper_dir(transcript_path)
    records = read_jobs(store) if store else []
    jobs_source = "sidecars"
    if not records:
        records = transcript.get("reconstructed_jobs") or []
        if records:
            # Sidecars are pruned after RETENTION_DAYS (14). The transcript still has every handoff
            # pointer and every wake, which is enough to keep calibration and old-session trends
            # working; commands are exact because they come from the toolCall arguments.
            jobs_source = "transcript"

    # Sleep stats over the commands that actually became jobs. This is the baseline's definition
    # ("180/220 jobs contain sleep"), and it is the number that matters: a sleep that became a job
    # is a sleep that held the turn.
    job_sleep_commands = 0
    job_sleep_occurrences = 0
    job_sleep_seconds = 0.0
    job_loops = 0
    job_sleep_then_read = 0
    for record in records:
        command = record.get("command") or ""
        count, seconds = sleeps_in(command)
        if count:
            job_sleep_commands += 1
            job_sleep_occurrences += count
            job_sleep_seconds += seconds
            if LOOP_RE.search(command):
                job_loops += 1
            if SLEEP_TAIL_RE.search(command):
                job_sleep_then_read += 1

    # The same over every bash call, so a session with no sidecars still says something.
    call_sleep_commands = 0
    call_sleep_occurrences = 0
    for command in transcript["bash_commands"]:
        count, _ = sleeps_in(command)
        if count:
            call_sleep_commands += 1
            call_sleep_occurrences += count

    durations = []
    states = Counter()
    for record in records:
        states[record.get("state", "?")] += 1
        started = record.get("startedAt")
        ended = record.get("endedAt")
        if isinstance(started, (int, float)) and isinstance(ended, (int, float)):
            durations.append(max(0.0, (ended - started) / 1000.0))

    return {
        "label": label,
        "transcript": transcript_path,
        "store": store,
        "jobs_source": jobs_source,
        "bash_calls": len(transcript["bash_commands"]),
        "powershell_calls": len(transcript["powershell_commands"]),
        "read_calls": transcript["tool_calls"].get("read", 0),
        "jobs_calls": transcript["tool_calls"].get("jobs", 0),
        "jobs_actions": dict(transcript["jobs_actions"]),
        "tool_calls_total": sum(transcript["tool_calls"].values()),
        "tool_calls_by_name": dict(transcript["tool_calls"].most_common(12)),
        "tool_errors": transcript["tool_errors"],
        "tool_results": transcript["tool_results"],
        "wakes": transcript["wakes"],
        "job_sleep_commands": job_sleep_commands,
        "job_sleep_occurrences": job_sleep_occurrences,
        "job_sleep_seconds": round(job_sleep_seconds, 1),
        "job_loops": job_loops,
        "job_sleep_then_read": job_sleep_then_read,
        "call_sleep_commands": call_sleep_commands,
        "call_sleep_occurrences": call_sleep_occurrences,
        "jobs": len(records),
        "jobs_states": dict(states),
        "timeouts": states.get("timeout", 0),
        "misleading_waits": misleading_waits(transcript["events"]),
        "survivor_jobs": sum(1 for record in records if record.get("survivors")),
        "duration_p50": percentile(durations, 50),
        "duration_p90": percentile(durations, 90),
        "duration_max": max(durations) if durations else None,
        "duration_total_min": round(sum(durations) / 60.0, 1) if durations else None,
        "wake_per_job": round(transcript["wakes"] / len(records), 2) if records else None,
    }


def fmt(value, suffix=""):
    if value is None:
        return "n/a"
    if isinstance(value, float):
        return f"{value:g}{suffix}"
    return f"{value}{suffix}"


def print_table(rows):
    header = (
        f"{'session':<20} {'jobs':>5} {'jCalls':>6} {'wait':>4} {'badWait':>7} {'wake':>5} "
        f"{'slpCmd':>7} {'slpN':>5} {'loop':>5} {'slpTail':>7} {'t/o':>4} {'p50s':>6} {'p90s':>6}"
    )
    print(header)
    print("-" * len(header))
    for row in rows:
        waits = row["jobs_actions"].get("wait", 0)
        print(
            f"{row['label']:<20} {fmt(row['jobs']):>5} {fmt(row['jobs_calls']):>6} {fmt(waits):>4} "
            f"{fmt(row['misleading_waits']):>7} "
            f"{fmt(row['wakes']):>5} {fmt(row['job_sleep_commands']):>7} "
            f"{fmt(row['job_sleep_occurrences']):>5} {fmt(row['job_loops']):>5} "
            f"{fmt(row['job_sleep_then_read']):>7} {fmt(row['timeouts']):>4} "
            f"{fmt(row['duration_p50']):>6} {fmt(row['duration_p90']):>6}"
        )
    print()
    print("  jobs    = background jobs recorded (sidecars)")
    print("  jCalls  = `jobs` tool calls      wait = of those, action=wait")
    print("  badWait = waits that said nothing would wake the model, followed by a wake at the same step")
    print("  wake    = jobkeeper steers delivered")
    print("  slpCmd  = job commands containing a sleep   slpN = sleep occurrences in them")
    print("  loop    = of those, for/while polling loops   slpTail = `sleep N; tail ...`")
    print("  t/o     = jobs killed by their call timeout   p50s/p90s = job duration")


def print_detail(row):
    print()
    print(f"--- {row['label']}")
    print(f"    transcript: {row['transcript']}")
    if row.get("jobs_source") == "transcript":
        print(f"    jobs store: {row['store'] or '(absent)'} — sidecars pruned/missing; reconstructed {row['jobs']} job(s) from transcript")
    else:
        print(f"    jobs store: {row['store'] or '(none found — jobkeeper may not have run)'}")
    print(f"    tool calls: {row['tool_calls_total']}  " + "  ".join(f"{k}={v}" for k, v in row["tool_calls_by_name"].items()))
    print(f"    bash {row['bash_calls']}  powershell {row['powershell_calls']}  read {row['read_calls']}  jobs {row['jobs_calls']}")
    print(f"    jobs actions: {row['jobs_actions'] or 'none'}")
    print(f"    job states: {row['jobs_states'] or 'none'}")
    print(f"    wakes: {row['wakes']}   wake/job: {fmt(row['wake_per_job'])}")
    print(
        f"    waits that denied a coming wake: {row['misleading_waits']}"
        f" / {row['jobs_actions'].get('wait', 0)} wait(s)"
    )
    print(f"    sleep in jobs: {row['job_sleep_commands']}/{row['jobs']} commands, "
          f"{row['job_sleep_occurrences']} occurrences, {fmt(row['job_sleep_seconds'], 's')} total")
    print(f"    sleep in all bash calls: {row['call_sleep_commands']}/{row['bash_calls']}, "
          f"{row['call_sleep_occurrences']} occurrences")
    print(f"    job duration: total {fmt(row['duration_total_min'], ' min')}, "
          f"max {fmt(row['duration_max'], 's')}")
    print(f"    survivor jobs: {row['survivor_jobs']}")
    print(f"    tool errors: {row['tool_errors']} / {row['tool_results']}")


def compare_to_baseline(row):
    """The baseline is the only thing a reader needs to hold, so compare against it explicitly."""
    print()
    print("--- against the 2026-11-10 baseline (see BASELINE at the top of tools/measure.py)")
    print(
        f"    baseline: {BASELINE['jobs']} jobs, {BASELINE['job_sleep_commands']}/{BASELINE['jobs']} job commands with sleep, "
        f"{BASELINE['job_sleep_occurrences']} sleeps, {BASELINE['job_loops']} loops, "
        f"{BASELINE['job_sleep_then_read']} sleep-then-read, {BASELINE['jobs_calls']} jobs call"
    )

    if row["jobs"] == 0:
        print("    No sidecars found, so per-job numbers cannot be compared. Is jobkeeper loaded?")
        return

    def pct(value, total):
        return f"{value / total:.0%}" if total else "n/a"

    def line(name, value, baseline, suffix=""):
        # Show the direction, so a reader does not have to subtract in their head.
        if isinstance(value, (int, float)) and isinstance(baseline, (int, float)) and baseline:
            change = (value - baseline) / baseline
            arrow = "same" if abs(change) < 0.05 else ("DOWN" if change < 0 else "UP")
            print(f"    {name:<22} {fmt(value, suffix):>8}   baseline {fmt(baseline, suffix):>8}   {arrow}")
        else:
            print(f"    {name:<22} {fmt(value, suffix):>8}   baseline {fmt(baseline, suffix):>8}")

    print(
        f"    {'sleep in jobs':<22} {row['job_sleep_commands']:>4}/{row['jobs']:<3}"
        f" = {pct(row['job_sleep_commands'], row['jobs']):>4}   baseline {pct(BASELINE['job_sleep_commands'], BASELINE['jobs'])}"
    )
    line("sleeps", row["job_sleep_occurrences"], BASELINE["job_sleep_occurrences"])
    line("polling loops", row["job_loops"], BASELINE["job_loops"])
    line("sleep-then-read", row["job_sleep_then_read"], BASELINE["job_sleep_then_read"])
    line("jobs calls", row["jobs_calls"], BASELINE["jobs_calls"])
    line("timeouts", row["timeouts"], BASELINE["timeouts"])
    line("wake/job", row["wake_per_job"], BASELINE["wake_per_job"])
    line("p50 duration s", row["duration_p50"], BASELINE["duration_p50"])

    print()
    if row["jobs_calls"] == 0:
        print("    NOTE: no `jobs` call at all. `wait` never reached the model. Check that the")
        print("          extension is loaded (`/reload`) and that the bash promptGuidelines name it.")
    elif row["jobs_actions"].get("wait", 0) == 0:
        print("    NOTE: `jobs` was called but never with action=wait. Either the guideline wording")
        print("          needs to be stronger, or this transcript predates the feature.")
    else:
        print(f"    `wait` was used {row['jobs_actions']['wait']} time(s): the action is reaching the model.")


def calibration_report(row):
    """Compare a row against BASELINE and say whether the measuring tool still agrees with itself.

    Called with the baseline session's transcript. Every comparable column must match, or the script
    has drifted and comparisons taken with it afterwards are meaningless.
    """
    checks = [
        ("jobs", row["jobs"], BASELINE["jobs"]),
        ("job commands with sleep", row["job_sleep_commands"], BASELINE["job_sleep_commands"]),
        ("sleep occurrences", row["job_sleep_occurrences"], BASELINE["job_sleep_occurrences"]),
        ("polling loops", row["job_loops"], BASELINE["job_loops"]),
        ("sleep-then-read", row["job_sleep_then_read"], BASELINE["job_sleep_then_read"]),
        ("jobs calls", row["jobs_calls"], BASELINE["jobs_calls"]),
        ("wakes", row["wakes"], BASELINE["wakes"]),
        ("timeouts", row["timeouts"], BASELINE["timeouts"]),
    ]
    print("--- calibration (this transcript should reproduce BASELINE exactly)")
    if row.get("jobs_source") == "transcript":
        print("    note: sidecars pruned/missing; job records reconstructed from transcript handoffs/wakes")
    drifted = 0
    for name, actual, expected in checks:
        agrees = actual == expected
        if not agrees:
            drifted += 1
        print(f"    {name:<26} {fmt(actual):>8}   expected {fmt(expected):>8}   {' ok' if agrees else ' DRIFT'}")
    if drifted:
        print(f"\n    {drifted} column(s) drifted. Do not trust comparisons until this is fixed.")
        print("    Most likely causes: a regex change in tools/measure.py, or the sidecars under")
        print("    ~/.pi/agent/jobkeeper/ were rewritten.")
        return 1
    print("\n    calibrated: the tool reproduces the recorded baseline.")
    return 0


def main():
    # A zh-CN Windows console is GBK, and the arrows/percent signs below are not all representable.
    # Re-encode stdout as UTF-8 with replacement rather than crashing on a comparison report.
    try:
        sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    except (AttributeError, ValueError):
        pass

    parser = argparse.ArgumentParser(
        description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter
    )
    parser.add_argument("transcript", nargs="?", help="session .jsonl; default: newest in this project")
    parser.add_argument("--all", action="store_true", help="every session in this project")
    parser.add_argument("--json", action="store_true", help="machine-readable output")
    parser.add_argument(
        "--calibrate",
        action="store_true",
        help="check this transcript reproduces BASELINE; exits 1 if the measuring tool has drifted",
    )
    parser.add_argument("--project", help="project cwd whose sessions to read; default: cwd")
    args = parser.parse_args()

    if args.transcript:
        if args.all:
            paths = sorted(glob.glob(os.path.join(os.path.dirname(args.transcript), "*.jsonl")), key=os.path.getmtime)
        else:
            paths = [args.transcript]
    else:
        directory = project_sessions_dir(args.project)
        if not directory:
            print(f"No session directory for {args.project or os.getcwd()}.", file=sys.stderr)
            print("Pass a transcript path explicitly.", file=sys.stderr)
            return 1
        paths = sorted(glob.glob(os.path.join(directory, "*.jsonl")), key=os.path.getmtime)
        if not args.all:
            paths = paths[-1:]

    if not paths:
        print("No transcripts found.", file=sys.stderr)
        return 1

    rows = []
    for path in paths:
        label = os.path.basename(path).split("_")[0][:19]
        rows.append(summarize(path, label))

    if args.json:
        print(json.dumps(rows, indent=2, default=str))
        return 0

    if args.calibrate:
        return calibration_report(rows[-1])

    print_table(rows)
    for row in rows:
        print_detail(row)
    compare_to_baseline(rows[-1])
    return 0


if __name__ == "__main__":
    sys.exit(main())

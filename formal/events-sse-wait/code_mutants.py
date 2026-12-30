#!/usr/bin/env python3
"""Require an events_sse_wait_model replay mismatch for each isolated mutation."""

import argparse
import os
from pathlib import Path
import shutil
import signal
import subprocess
from tempfile import TemporaryDirectory

ROOT = Path(__file__).resolve().parents[2]
EVENTS = Path("crates/postbox-server/src/events.rs")
TEST = "events_sse_wait_model"
SUITE = "formal/events-sse-wait"

# Line numbers distinguish the same guard in different lock regions. Review on drift.
MUTANTS = (
    ("blank", 74, "trimmed.is_empty()", "false"),
    ("multiple", 77, "chosen.is_some()", "false"),
    ("reroute", 110, "&& !matches!", "&& matches!"),
    ("artifact", 118, "aid == artifact_id", "aid != artifact_id"),
    ("ask", 123, "aid == ask_id", "aid != ask_id"),
    ("peer", 127, "to == peer", "to != peer"),
    ("wake", 136, "DeliveryKind::Wake", "DeliveryKind::Digest"),
    ("recorded-owner", 200, "owner == caller_principal_id", "false"),
    ("private-kind", 416, "PeerMessage { .. } | ", ""),
    ("replies-only", 471, "if self.replies_only", "if false"),
    ("cancel", 733, "(_, WaitSubscriptionEvent::Cancel) => WaitSubscriptionState::Closed,", "(state, WaitSubscriptionEvent::Cancel) => state,"),
    ("stale", 749, "seq > cursor", "seq >= cursor"),
    ("timeout-phase", 751, "::Waiting", "::Replaying"),
    ("gap", 787, "saturating_add(1)", "saturating_add(0)"),
    ("inclusive", 813, "ev.seq <= cursor", "ev.seq < cursor"),
    ("count-cap", 826, "<= self.capacity", "<= self.capacity + 1"),
    ("byte-cap", 826, "bytes <= MAX_REPLAY_BYTES", "true"),
    ("early-eviction", 826, "bytes <= MAX_REPLAY_BYTES", "bytes < MAX_REPLAY_BYTES"),
    ("oversize", 831, "u64::from(bytes > MAX_REPLAY_BYTES)", "0"),
    ("leak-slot", 1022, "saturating_sub(1)", "saturating_sub(0)"),
    ("leak-principal", 1027, "-= 1", "-= 0"),
    ("drop-both", 1047, "<= 1", "<= 2"),
    ("leak-watcher", 1048, "map.remove", "map.get"),
    ("skip-live", 1380, "ev.seq <= self.last_seq", "ev.seq <= self.last_seq + 1"),
    ("lag-recovery", 1433, "usize::MAX", "0"),
    ("ignore-lag", 1434, "inner.missed_after_with_storage(self.last_seq, is_wal)", "0u64"),
    ("per-cap", 1855, "current_for_principal >=", "current_for_principal >"),
    ("global-cap", 1855, "state.total >=", "state.total >"),
    ("prune-active", 1879, "entry.count > 0", "entry.count > 1"),
    ("owner-space", 1942, "< MAX_ASK_WATCHER_GRACE", "<= MAX_ASK_WATCHER_GRACE"),
    ("admit-without-owner", 1945, "return Err(SubscribeError::AskWatcherCapacityExceeded);", "return Ok(());"),
    # Either check alone removes expired grace. Disable both for the same deadline.
    ("stale-grace", 1873, "*until > now", "true", (1899, "until > now", "true")),
    ("retain-grace", 2021, "grace.remove", "grace.get"),
    ("reuse-last", 2245, "next_seq == u64::MAX", "false"),
    ("skip-seq", 2346, "saturating_add(1)", "saturating_add(2)"),
    ("broadcast", 2358, "let _ = self.tx.send_with_owners(Arc::clone(&sequenced), owners);", "drop(owners);"),
    ("overwrite", 1975, "entry.count.saturating_add(1)", "1"),
    ("watcher-cap", 1958, ">= max_watchers", "> max_watchers"),
    ("equal-reset", 2426, "cursor > head", "cursor >= head"),
    ("initial-head", 2429, "else { cursor }", "else { head }"),
    ("header", 2678, ".or(query_since)", ".and(None).or(query_since)"),
    ("no-grace", 3218, "sub.arm_ask_watcher_grace();", ""),
    ("timeout-zero", 3220, "sub.last_seq()", "0"),
    ("wait-reset", 3351, "if cursor_reset", "if false"),
    ("wait-gap", 3354, "missed > 0", "false"),
    ("stream-cursor", 3428, "journal_sub.last_seq()", "state.event_journal.head_seq()"),
    ("sse-id", 3590, "ev.seq.to_string()", "(ev.seq + 1).to_string()"),
    ("sse-gap", 3598, ": missed,", ": 0,"),
    ("sse-reset", 3613, "head_seq.to_string()", "(head_seq + 1).to_string()"),
    ("owner-reply", 437, "return asker_owner == principal_id;", "return false;"),
    ("live-cursor", 1383, "self.last_seq = ev.seq;", ""),
    ("short-sse", 3424, "usize::MAX", "1"),
    ("release-live-sse", 3454, "let _slot_guard = slot_guard;", "drop(slot_guard);"),
)


def snapshot(work):
    # Only tracked build inputs and the new test data belong in this copy. Never link sources.
    files = subprocess.check_output(
        ["git", "ls-files", "-z", "--", "Cargo.toml", "Cargo.lock", "THIRD_PARTY_NOTICES.md",
         "crates/*/Cargo.toml", "crates/*/src/**", "web"], cwd=ROOT,
    ).decode().split("\0")
    files.extend([f"crates/postbox-server/tests/{TEST}.rs", f"{SUITE}/fv.json",
                  f"{SUITE}/traces.itf.jsonl.gz"])
    for name in filter(None, files):
        src = ROOT / name
        if src.is_symlink() or not src.is_file() or not src.resolve().is_relative_to(ROOT):
            raise RuntimeError(f"expected a regular source file: {name}")
        (work / name).parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(src, work / name)


def cargo(work, env):
    cmd = ["cargo", "test", "--offline", "--locked", "-p", "postbox-server",
           "--test", TEST, "--", "--exact", "replay_quint"]
    with subprocess.Popen(cmd, cwd=work, env=env, text=True, start_new_session=True,
                          stdout=subprocess.PIPE, stderr=subprocess.STDOUT) as proc:
        try:
            output, _ = proc.communicate(timeout=600)
        except BaseException:
            try:
                os.killpg(proc.pid, signal.SIGKILL)
            except ProcessLookupError:
                proc.wait()
            proc.communicate()
            raise
        return proc.returncode, output


def control(work, env):
    rc, log = cargo(work, env)
    if rc != 0 or "test replay_quint ... ok" not in log:
        raise RuntimeError(f"control failed:\n{log[-4000:]}")
    print("PASS control", flush=True)


def mutate(work, env, original, change):
    name, line, before, after, *extra = change
    lines = original.splitlines(keepends=True)
    for line, before, after in [(line, before, after), *extra]:
        if line > len(lines) or lines[line - 1].count(before) != 1 or before == after:
            raise RuntimeError(f"{name}: review changed source at {EVENTS}:{line}")
        lines[line - 1] = lines[line - 1].replace(before, after)
    source = work / EVENTS
    try:
        source.write_text("".join(lines))
        rc, log = cargo(work, env)
    finally:
        source.write_text(original)
    if rc == 0:
        print(f"SURVIVED {name}", flush=True)
        return False
    # A compiler error, a stall or a panic inside production Rust is not a mismatch.
    if (rc != 101 or "test replay_quint ... FAILED" not in log
            or "test result: FAILED" not in log or f"tests/{TEST}.rs:" not in log
            or "MISMATCH:" not in log):
        print(f"ERROR {name}: {log[-3000:]}", flush=True)
        return False
    evidence = next(line for line in log.splitlines() if "MISMATCH:" in line)
    print(f"caught {name}: {evidence}", flush=True)
    return True


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--only", action="append", choices=[m[0] for m in MUTANTS])
    args = parser.parse_args()
    changes = [m for m in MUTANTS if not args.only or m[0] in args.only]
    parent = Path(os.environ.get("CARGO_TARGET_DIR", Path.home() / ".cache" / "postbox-mutants")).resolve()
    if parent.is_relative_to(ROOT):
        parser.error("Set CARGO_TARGET_DIR outside the checkout.")
    parent.mkdir(parents=True, exist_ok=True)
    with TemporaryDirectory(dir=parent, prefix="events-sse-wait-") as tmp:
        work = Path(tmp)
        snapshot(work)
        env = dict(os.environ, CARGO_TARGET_DIR=str(work / "target"), CARGO_BUILD_JOBS="4",
                   CARGO_INCREMENTAL="0", CARGO_PROFILE_TEST_DEBUG="0", CARGO_PROFILE_DEV_DEBUG="0",
                   CARGO_TERM_COLOR="never")
        original = (work / EVENTS).read_text()
        control(work, env)
        failed = [m[0] for m in changes if not mutate(work, env, original, m)]
        control(work, env)
    if failed:
        raise SystemExit(f"missing replay mismatches: {', '.join(failed)}")
    print(f"caught {len(changes)}/{len(changes)} Rust mutations; both controls passed")


def interrupted(signum, _frame):
    raise SystemExit(128 + signum)


if __name__ == "__main__":
    signal.signal(signal.SIGTERM, interrupted)
    main()

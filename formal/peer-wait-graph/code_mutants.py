#!/usr/bin/env python3
"""Run each Postbox mutation in an isolated copy. Require a replay or race-test failure."""

import os
from pathlib import Path
import shutil
import signal
import subprocess
from tempfile import TemporaryDirectory

ROOT = Path(__file__).resolve().parents[2]
SERVER = Path("crates/postbox-server/src")
LIVE = SERVER / "liveness.rs"
PEERS = SERVER / "federation/peers.rs"
STATE = SERVER / "federation/state.rs"
RELAY = SERVER / "federation/relay.rs"
TYPES = SERVER / "federation/types.rs"
EVENTS = SERVER / "events.rs"
TEST = "peer_wait_graph_model"

# Pin both the line and the fragment. Identical removal calls occur in
# different lock regions. Moving a call requires a fresh review at drift.
# Format: (name, path, [(line, old, new), ...])
REPLAY_MUTANTS = (
    ("skip-self", LIVE, ((179, "from == to", "false"),)),
    ("skip-hop", LIVE, ((208, "visited.insert(next.clone())", "false && visited.insert(next.clone())"),)),
    ("collapse-parallel", LIVE, ((230, "+= 1", "= 1"),)),
    ("drop-both", LIVE, ((241, "*count <= 1", "*count <= 2"),)),
    ("leak-reply-edge", LIVE, ((584, "inner.wait_graph.remove_edge(ask_id);", ""),)),
    ("leak-cancel-edge", LIVE, ((647, "inner.wait_graph.remove_edge(ask_id);", ""),)),
    ("leak-route-edge", LIVE, ((713, "inner.wait_graph.remove_edge(&ask_id);", ""),)),
    ("leak-sweep-edge", LIVE, ((795, "inner.wait_graph.remove_edge(&ask_id);", ""),)),
    ("pending-duplicate", LIVE, ((362, "inner.asks.contains_key(&ask_id)", "false && inner.asks.contains_key(&ask_id)"),)),
    (
        "allow-terminal-reuse",
        LIVE,
        ((362, "inner.asks.contains_key(&ask_id)", "inner.asks.get(&ask_id).is_some_and(|r| matches!(r.lifecycle, AskLifecycle::Pending { .. }))"),),
    ),
    ("no-history-limit", LIVE, ((310, "> MAX_TERMINAL_ASK_HISTORY", "> MAX_TERMINAL_ASK_HISTORY + 1"),)),
    ("wrong-victim", LIVE, ((311, "pop_front", "pop_back"),)),
    ("wrong-reply", LIVE, ((129, "{ reply, at }", "{ reply: reply.to_uppercase(), at }"),)),
    ("retry-terminal", LIVE, ((135, "Err(AskLifecycleError::AlreadyTerminal)", "Ok(AskLifecycle::Replied { reply: String::new(), at: 0 })"),)),
    ("round-down", LIVE, ((341, "clamped.div_ceil(1000)", "(clamped / 1000)"),)),
    ("default-timeout", LIVE, ((334, "DEFAULT_ASK_TIMEOUT_MS", "1"),)),
    ("uncapped-timeout", LIVE, ((335, ".clamp(1, MAX_ASK_TIMEOUT_MS)", ".max(1)"),)),
    ("late-deadline", LIVE, ((752, ">=", ">"),)),
    ("ignore-stale", LIVE, ((767, "=> Some((", "=> false.then_some(("),)),
    ("ignore-offline", LIVE, ((761, "=> Some((", "=> false.then_some(("),)),
    ("skip-notification", LIVE, ((808, "let _ = tx.send(AskResolution::Failed(reason));", "drop((tx, reason));"),)),
    ("skip-reply-wake", LIVE, ((589, "let _ = sender.send(AskResolution::Replied { from, text });", "drop((sender, from, text));"),)),
    ("prune-early", PEERS, ((92, "PEER_PRUNE_AFTER_SECS", "PEER_OFFLINE_AFTER_SECS"),)),
    ("keep-removed-route-asks", PEERS, ((1614, "removed_db || removed", "false && (removed_db || removed)"),)),
    ("lose-remote", STATE, ((248, "==", "!="),)),
    ("foreign-reply", RELAY, ((1074, "enforce_ask_target(state, principal, &input.correlation_id)?;", ""),)),
    ("stuck-forward", RELAY, ((1152, "RetryForward", "BeginForward"),)),
    ("skip-presence-precheck", RELAY, ((754, "let Some(reason) = target_unavailable", "let Some(reason) = Option::<AskFailureReason>::None"),)),
    ("skip-return-reservation", RELAY, ((752, "inner.pending_remote_replies.contains_key(&correlation_id)", "false"),)),
    ("overwrite-immediate-failure", LIVE, ((470, "inner.asks.contains_key(&ask_id)", "false"),)),
    ("late-stale", TYPES, ((277, ">=", ">"),)),
    ("non-sticky-disconnect", TYPES, ((272, "PeerStatus::Offline", "PeerStatus::Online"),)),
    ("drop-reply-event", EVENTS, ((1232, "Some(event)", "None"),)),
    ("drop-failure-event", LIVE, ((939, "self.event_journal.publish(", "let _ = ("),)),
)

# F5 lock-ordering and internal writer mutations caught by multi-threaded unit race tests.
RACE_MUTANTS = (
    (
        "release-before-refusal",
        RELAY,
        (
            (1134, "let mut inner = lock_inner(state)?;", "lock_inner(state)?.pending_remote_replies.remove(&input.correlation_id);"),
            (1145, "inner.pending_remote_replies.remove(&input.correlation_id);", ""),
        ),
    ),
    (
        "release-before-replied",
        RELAY,
        (
            (1163, "let mut inner = lock_inner(state)?;", "lock_inner(state)?.pending_remote_replies.remove(&input.correlation_id);"),
            (1173, "inner.pending_remote_replies.remove(&input.correlation_id);", ""),
        ),
    ),
    ("overwrite-remote-replied", LIVE, ((414, "inner.asks.contains_key(ask_id)", "false"),)),
)


def snapshot(dst):
    # Copy only the Cargo inputs and embedded assets, never a target tree,
    # a local configuration, a hard link or the original git directory.
    paths = subprocess.check_output(
        ["git", "ls-files", "-z", "--", "Cargo.toml", "Cargo.lock", "THIRD_PARTY_NOTICES.md",
         "crates/*/Cargo.toml", "crates/*/src/**", "web"], cwd=ROOT,
    ).decode().split("\0")
    paths.extend([f"crates/postbox-server/tests/{TEST}.rs", "formal/peer-wait-graph/fv.json",
                  "formal/peer-wait-graph/traces.itf.jsonl.gz"])
    for name in filter(None, paths):
        if (ROOT / name).is_symlink():
            raise RuntimeError(f"expected a regular source file: {name}")
        (dst / name).parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(ROOT / name, dst / name)


def cargo(work, env, *args):
    command = ["cargo", "test", "--locked", "--offline", "-p", "postbox-server", *args]
    # Stop rustc and the test binary too, before the scratch directory closes.
    with subprocess.Popen(command, cwd=work, env=env, text=True,
                          start_new_session=True, stdout=subprocess.PIPE,
                          stderr=subprocess.STDOUT) as proc:
        try:
            output, _ = proc.communicate(timeout=600)
        except BaseException:
            try:
                os.killpg(proc.pid, signal.SIGKILL)
            except ProcessLookupError:
                proc.wait()
            proc.communicate()
            raise
        return subprocess.CompletedProcess(proc.args, proc.returncode, output)


def run_replay(work, env, name=None):
    result = cargo(work, env, "--test", TEST)
    log = result.stdout
    if name is None:
        if result.returncode or "test replay_quint ... ok" not in log:
            raise RuntimeError(f"replay baseline failed:\n{log[-4000:]}")
        return
    if result.returncode == 0:
        raise RuntimeError(f"survived: {name}")
    # A compiler error, timeout, unrelated failure or process crash is not a kill.
    if (result.returncode != 101 or "test replay_quint ... FAILED" not in log
            or "test result: FAILED" not in log or f"tests/{TEST}.rs:" not in log):
        raise RuntimeError(f"{name}: expected a replay assertion failure:\n{log[-4000:]}")
    print(f"caught {name} (replay)", flush=True)


def run_race(work, env, name=None):
    result = cargo(work, env, "--lib", "federation::relay::race_tests")
    log = result.stdout
    if name is None:
        if result.returncode or "test result: ok. 5 passed" not in log:
            raise RuntimeError(f"race baseline failed:\n{log[-4000:]}")
        return
    if result.returncode == 0:
        raise RuntimeError(f"survived: {name}")
    if (result.returncode != 101 or "test result: FAILED" not in log
            or "src/federation/relay.rs:" not in log):
        raise RuntimeError(f"{name}: expected a race_tests assertion failure:\n{log[-4000:]}")
    print(f"caught {name} (race)", flush=True)


def mutate(work, env, runner, name, path, edits):
    source = work / path
    original = source.read_text()
    lines = original.splitlines(keepends=True)
    for line, old, new in edits:
        if line > len(lines) or lines[line - 1].count(old) != 1:
            raise RuntimeError(f"{name}: review changed source at {path}:{line}")
        lines[line - 1] = lines[line - 1].replace(old, new)
    try:
        source.write_text("".join(lines))
        runner(work, env, name)
    finally:
        source.write_text(original)


def main():
    parent = os.environ.get("CARGO_TARGET_DIR")
    if parent:
        Path(parent).mkdir(parents=True, exist_ok=True)
    with TemporaryDirectory(dir=parent, prefix="postbox-mutants-") as temp:
        work = Path(temp).resolve()
        snapshot(work)
        env = dict(os.environ, CARGO_TARGET_DIR=str(work / "target"), CARGO_BUILD_JOBS="4",
                   CARGO_PROFILE_TEST_DEBUG="0", CARGO_PROFILE_DEV_DEBUG="0", CARGO_TERM_COLOR="never")
        run_replay(work, env)
        run_race(work, env)
        for name, path, edits in REPLAY_MUTANTS:
            mutate(work, env, run_replay, name, path, edits)
        for name, path, edits in RACE_MUTANTS:
            mutate(work, env, run_race, name, path, edits)
        run_replay(work, env)
        run_race(work, env)
    total = len(REPLAY_MUTANTS) + len(RACE_MUTANTS)
    print(f"caught {total}/{total} Rust mutations ({len(REPLAY_MUTANTS)} replay, {len(RACE_MUTANTS)} race); all controls passed")


def interrupted(signum, _frame):
    raise SystemExit(128 + signum)


if __name__ == "__main__":
    signal.signal(signal.SIGTERM, interrupted)
    main()

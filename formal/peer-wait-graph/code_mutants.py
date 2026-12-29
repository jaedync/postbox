#!/usr/bin/env python3
"""Run each Postbox mutation in an isolated copy. Require a replay failure."""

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
MUTANTS = (
    ("skip-self", LIVE, 179, "from == to", "false"),
    ("skip-hop", LIVE, 208, "visited.insert(next.clone())", "false && visited.insert(next.clone())"),
    ("collapse-parallel", LIVE, 230, "+= 1", "= 1"),
    ("drop-both", LIVE, 241, "*count <= 1", "*count <= 2"),
    ("leak-reply-edge", LIVE, 556, "inner.wait_graph.remove_edge(ask_id);", ""),
    ("leak-cancel-edge", LIVE, 619, "inner.wait_graph.remove_edge(ask_id);", ""),
    ("leak-sweep-edge", LIVE, 697, "inner.wait_graph.remove_edge(&ask_id);", ""),
    ("pending-duplicate", LIVE, 363, "&& matches!", "&& false && matches!"),
    ("no-history-limit", LIVE, 310, "> MAX_TERMINAL_ASK_HISTORY", "> MAX_TERMINAL_ASK_HISTORY + 1"),
    ("wrong-victim", LIVE, 311, "pop_front", "pop_back"),
    ("wrong-reply", LIVE, 129, "{ reply, at }", "{ reply: reply.to_uppercase(), at }"),
    ("retry-terminal", LIVE, 135, "Err(AskLifecycleError::AlreadyTerminal)", "Ok(AskLifecycle::Replied { reply: String::new(), at: 0 })"),
    ("round-down", LIVE, 341, "clamped.div_ceil(1000)", "(clamped / 1000)"),
    ("default-timeout", LIVE, 334, "DEFAULT_ASK_TIMEOUT_MS", "1"),
    ("late-deadline", LIVE, 654, ">=", ">"),
    ("ignore-stale", LIVE, 669, "=> Some((", "=> false.then_some(("),
    ("ignore-offline", LIVE, 663, "=> Some((", "=> false.then_some(("),
    ("skip-notification", LIVE, 710, "let _ = tx.send(AskResolution::Failed(reason));", "drop((tx, reason));"),
    ("skip-reply-wake", LIVE, 561, "let _ = sender.send(AskResolution::Replied { from, text });", "drop((sender, from, text));"),
    ("prune-early", PEERS, 91, "PEER_PRUNE_AFTER_SECS", "PEER_OFFLINE_AFTER_SECS"),
    ("lose-remote", STATE, 248, "==", "!="),
    ("foreign-reply", RELAY, 998, "enforce_ask_target(state, principal, &input.correlation_id)?;", ""),
    ("stuck-forward", RELAY, 1070, "RetryForward", "BeginForward"),
    ("late-stale", TYPES, 277, ">=", ">"),
    ("drop-reply-event", EVENTS, 1232, "Some(event)", "None"),
    ("drop-failure-event", LIVE, 833, "self.event_journal.publish(", "let _ = ("),
    ("uncapped-timeout", LIVE, 335, ".clamp(1, MAX_ASK_TIMEOUT_MS)", ".max(1)"),
    ("non-sticky-disconnect", TYPES, 272, "PeerStatus::Offline", "PeerStatus::Online"),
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
    command = ["cargo", "test", "--locked", "--offline", "-p", "postbox-server", "--test", TEST]
    # Stop rustc and the test binary too, before the scratch directory closes.
    with subprocess.Popen([*command, *args], cwd=work, env=env, text=True,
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


def run(work, env, name=None):
    result = cargo(work, env)
    log = result.stdout
    if name is None:
        if result.returncode or "test replay_quint ... ok" not in log:
            raise RuntimeError(f"baseline failed:\n{log[-4000:]}")
        return
    if result.returncode == 0:
        raise RuntimeError(f"survived: {name}")
    # A compiler error, timeout, unrelated failure or process crash is not a kill.
    if (result.returncode != 101 or "test replay_quint ... FAILED" not in log
            or "test result: FAILED" not in log or f"tests/{TEST}.rs:" not in log):
        raise RuntimeError(f"{name}: expected a replay assertion failure:\n{log[-4000:]}")
    print(f"caught {name}", flush=True)


def mutate(work, env, name, path, line, old, new):
    source = work / path
    original = source.read_text()
    lines = original.splitlines(keepends=True)
    if line > len(lines) or lines[line - 1].count(old) != 1:
        raise RuntimeError(f"{name}: review changed source at {path}:{line}")
    lines[line - 1] = lines[line - 1].replace(old, new)
    try:
        source.write_text("".join(lines))
        run(work, env, name)
    finally:
        source.write_text(original)


# Probe F4 in the actual offline HTTP path, just after the engine lock drops.
REVERSE = """
    let reverse = state.liveness.register_ask(
        "reverse".into(), liveness_to.clone(), liveness_from.clone(), at, 300_000,
    );
    assert!(matches!(reverse, Err(RegisterAskError::CycleDetected { cycle })
        if cycle == ["b@node", "a", "b@node"]));
    eprintln!("reverse wait saw the unverified edge");
"""


# Schedule a second worker's public register_ask call after the route lock
# drops and before the terminal writer takes the engine lock. Neither the
# writer nor the test oracle changes. These are probes, not mutant kills.
INTERPOSE = """
    let mut rx = state.liveness.register_ask(
        input.correlation_id.clone(), "a".into(), "b@node".into(), at, 300_000,
    ).unwrap();
"""
CHECK_CLOSED = """
    assert_eq!(rx.try_recv(), Err(tokio::sync::oneshot::error::TryRecvError::Closed));
    assert!(state.liveness.sweep(at + 300, &[]).is_empty());
    eprintln!("dropped sender; deadline sweep returned no events");
"""


def check_schedules(work, env):
    source = work / RELAY
    original = source.read_text()
    lines = original.splitlines(keepends=True)
    if "state.check_target_liveness" not in lines[744]:
        raise RuntimeError(f"review target admission at {RELAY}:745")
    lines[744] = REVERSE + lines[744]
    for start, end in [(1059, 1063), (1081, 1083)]:
        if lines[start - 2].strip() != ".remove(&input.correlation_id);":
            raise RuntimeError(f"review the route release at {RELAY}:{start - 1}")
        lines[start - 1] = INTERPOSE + lines[start - 1]
        lines[end - 1] += CHECK_CLOSED
    try:
        source.write_text("".join(lines))
        admission = cargo(work, env, "unavailable_target_admission_at_sync", "--", "--nocapture")
        if admission.returncode or "reverse wait saw the unverified edge" not in admission.stdout:
            raise RuntimeError(f"unexpected admission schedule:\n{admission.stdout[-4000:]}")
        print("reproduced F4: a concurrent reverse wait saw the offline edge", flush=True)
        result = cargo(work, env, "remote_completion_")
        log = result.stdout
        if (result.returncode != 101 or log.count("unmatched wait after remote completion") != 2
                or log.count("dropped sender; deadline sweep returned no events") != 2
                or log.count("left: 1\n right: 0") != 2):
            raise RuntimeError(f"unexpected return schedules:\n{log[-4000:]}")
        print("reproduced both F5 schedules: closed receiver and one orphan edge", flush=True)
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
        run(work, env)
        check_schedules(work, env)
        for mutation in MUTANTS:
            mutate(work, env, *mutation)
        run(work, env)
    print(f"caught {len(MUTANTS)}/{len(MUTANTS)} Rust mutations; both controls passed")


def interrupted(signum, _frame):
    raise SystemExit(128 + signum)


if __name__ == "__main__":
    signal.signal(signal.SIGTERM, interrupted)
    main()

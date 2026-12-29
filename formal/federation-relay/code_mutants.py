#!/usr/bin/env python3
"""Require a federation_relay_model replay mismatch for each isolated mutation."""

import argparse
import os
from pathlib import Path
import shutil
import signal
import subprocess
from tempfile import TemporaryDirectory

ROOT = Path(__file__).resolve().parents[2]
SERVER = Path("crates/postbox-server/src")
FED = SERVER / "federation"
TEST = "federation_relay_model"
SUITE = "formal/federation-relay"

# Match one occurrence at the cited line. Review each changed location on drift.
MUTANTS = (
    ("accept-error", FED / "relay.rs", 464, "resp.status >= 400", "resp.status > 500"),
    ("forget-expiry", FED / "forward.rs", 543, "|| state.liveness.has_ended(&correlation_id)", "|| false"),
    ("skip-reservation", FED / "relay.rs", 1321, "route.phase = next;", "let _ = next;"),
    ("busy-as-missing", FED / "relay.rs", 1192, "CONFLICT", "NOT_FOUND"),
    ("missing-as-gone", FED / "relay.rs", 1201, "BAD_GATEWAY", "NOT_FOUND"),
    ("discard-pin", FED / "relay.rs", 1308, "match reply_endpoint", "match reply_endpoint.filter(|_| false)"),
    ("abort-stuck", FED / "relay.rs", 1268, "if self.completed", "if true"),
    ("refuse-401", FED / "relay.rs", 468, "401", "418"),
    ("refuse-403", FED / "relay.rs", 468, "403", "418"),
    ("refuse-408", FED / "relay.rs", 468, "408", "418"),
    ("refuse-429", FED / "relay.rs", 468, "429", "418"),
    ("refuse-server", FED / "relay.rs", 468, "< 500", "<= 500"),
    ("retry-refusal", FED / "relay.rs", 1131, "if err.refused", "if false"),
    ("skip-success", FED / "relay.rs", 1166, "&input.correlation_id,", "\"other\","),
    ("expire-flight", FED / "state.rs", 229, "route.phase == RemoteReplyPhase::Pending", "true"),
    ("reuse-id", FED / "relay.rs", 752, "if inner.pending_remote_replies.contains_key(&correlation_id)", "if false"),
    ("forget-route", FED / "forward.rs", 552, "if inner.pending_remote_replies.contains_key(&correlation_id)", "if false"),
    ("forget-send", FED / "forward.rs", 291, "Some(&correlation_id)", "None"),
    ("omit-receipt", FED / "relay.rs", 530, "ActivityKind::Send", "ActivityKind::Ask"),
    ("drain-ended", FED / "peers.rs", 386, "|| open(&m.correlation_id)", "|| true"),
    ("late-cursor", FED / "relay.rs", 927, "event_seq,", "event_seq: state.event_journal.head_seq(),"),
    ("head-reset", SERVER / "lib.rs", 208, "Ok(seq) => seq", "Ok(_) => 0"),
    ("overwrite-terminal", SERVER / "liveness.rs", 570, "return None;", "rec.lifecycle = AskLifecycle::Replied { reply: text, at }; return None;"),
    ("late-status", FED / "relay.rs", 1220, "NOT_FOUND", "CONFLICT"),
    ("late-deadline", SERVER / "liveness.rs", 752, "now >=", "now >"),
    ("leave-wait", FED / "relay.rs", 870, "&correlation_id,", "\"other\","),
    ("timeout-status", FED / "relay.rs", 998, "GATEWAY_TIMEOUT", "BAD_GATEWAY"),
    ("cycle-status", FED / "relay.rs", 807, "CONFLICT", "BAD_REQUEST"),
    ("offline-status", FED / "relay.rs", 1000, "SERVICE_UNAVAILABLE", "NOT_FOUND"),
    ("orphan-wait", FED / "peers.rs", 1751, "&address,", "\"other\","),
    ("stale-finish", FED / "relay.rs", 1173, "inner.pending_remote_replies.remove(&input.correlation_id);", "if let Some(route) = inner.pending_remote_replies.remove(&input.correlation_id) { inner.peers.remove(&route.reply_to_peer); }"),
    ("wrong-send-id", FED / "relay.rs", 511, "correlation_id.clone()", "\"other\".into()"),
    ("wrong-ask-id", FED / "relay.rs", 834, "correlation_id.clone()", "\"other\".into()"),
    ("wrong-reply-id", FED / "relay.rs", 1117, "input.correlation_id.clone()", "\"other\".into()"),
    ("early-cursor", FED / "relay.rs", 691, "state.event_journal.head_seq()", "0"),
    ("no-clamp", FED / "relay.rs", 688, "clamp_ask_timeout_ms(Some(input.timeout_ms))", "input.timeout_ms"),
    ("wrong-pending", FED / "relay.rs", 966, "ACCEPTED", "OK"),
    ("server-stuck", FED / "relay.rs", 1154, "route.phase = next;", 'if !err.response.1.ends_with("HTTP 500") { route.phase = next; }'),
    ("retry-stuck", FED / "relay.rs", 1154, "route.phase = next;", "let _ = next;"),
    ("lost-refusal", FED / "relay.rs", 1137, "AskFailureReason::Cancelled", "AskFailureReason::Timeout"),
    ("clear-other", FED / "relay.rs", 1173, "&input.correlation_id", "\"other\""),
    ("false-forward", FED / "relay.rs", 541, "\"forwarded\"", "\"delivered\""),
    ("wrong-ask-timeout", FED / "relay.rs", 930, "timeout_ms,", "timeout_ms: 1,"),
    ("return-unavailable", FED / "relay.rs", 1186, "\"forwarded\"", "\"delivered\""),
    ("wrong-local", FED / "relay.rs", 1103, "\"delivered\"", "\"forwarded\""),
    ("wrong-reply", FED / "relay.rs", 1028, "reply: text,", "reply: text.to_uppercase(),"),
    ("wrong-target", FED / "relay.rs", 849, "&from", "&canonical_to"),
    ("wrong-duplicate", FED / "relay.rs", 787, "CONFLICT", "BAD_REQUEST"),
    ("leave-refused-route", FED / "relay.rs", 1145, "&input.correlation_id", "\"other\""),
    ("wrong-send-endpoint", FED / "relay.rs", 521, "&envelope,", "&ForwardEnvelope::PeerReply { correlation_id: correlation_id.clone(), from: from.clone(), text: input.text.clone() },"),
)


def snapshot(work):
    # Only tracked build inputs and the new test data belong in this copy. Never link sources.
    files = subprocess.check_output(
        ["git", "ls-files", "-z", "--", "Cargo.toml", "Cargo.lock", "THIRD_PARTY_NOTICES.md",
         "crates/*/Cargo.toml", "crates/*/src/**", "web"], cwd=ROOT,
    ).decode().split("\0")
    files.extend([f"crates/postbox-server/tests/{TEST}.rs", f"{SUITE}/fv.json",
                  f"{SUITE}/traces.itf.jsonl.gz", f"{SUITE}/wire.rs", f"{SUITE}/live_expiry.rs",
                  f"{SUITE}/witness.rs", f"{SUITE}/observations.rs"])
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


def mutate(work, env, change):
    name, path, line, before, after = change
    source = work / path
    original = source.read_text()
    lines = original.splitlines(keepends=True)
    if line > len(lines) or lines[line - 1].count(before) != 1 or before == after:
        raise RuntimeError(f"{name}: review changed source at {path}:{line}")
    lines[line - 1] = lines[line - 1].replace(before, after)
    try:
        source.write_text("".join(lines))
        rc, log = cargo(work, env)
    finally:
        source.write_text(original)
    if source.read_bytes() != (ROOT / path).read_bytes():
        raise RuntimeError(f"{name}: {path} differs after restore")
    if rc == 0:
        print(f"SURVIVED {name}", flush=True)
        return False
    # A compiler error, a stall or a panic inside production Rust is not a mismatch.
    if (rc != 101 or "test replay_quint ... FAILED" not in log
            or "test result: FAILED" not in log
            or not any(f"/{name}.rs:" in log for name in (TEST, "wire", "observations"))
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
    with TemporaryDirectory(dir=parent, prefix="fed-relay-") as tmp:
        work = Path(tmp)
        snapshot(work)
        env = dict(os.environ, CARGO_TARGET_DIR=str(work / "target"), CARGO_BUILD_JOBS=os.getenv("CARGO_BUILD_JOBS", "3"),
                   CARGO_INCREMENTAL="1", CARGO_PROFILE_TEST_DEBUG="0", CARGO_PROFILE_DEV_DEBUG="0",
                   CARGO_TERM_COLOR="never")
        control(work, env)
        failed = [m[0] for m in changes if not mutate(work, env, m)]
        control(work, env)
    if failed:
        raise SystemExit(f"missing replay mismatches: {', '.join(failed)}")
    print(f"caught {len(changes)}/{len(changes)} Rust mutations; both controls passed")


def interrupted(signum, _frame):
    raise SystemExit(128 + signum)


if __name__ == "__main__":
    signal.signal(signal.SIGTERM, interrupted)
    main()

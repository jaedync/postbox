#!/usr/bin/env python3
"""Check the at-sync Rust replay against one isolated source change at a time."""

import os
from pathlib import Path
import shutil
import signal
import subprocess
from tempfile import TemporaryDirectory

ROOT = Path(__file__).resolve().parents[2]
TEST = "delivery_approval_scopes_model"
RECORD = "formal/delivery-and-approval-scopes"
D = Path("crates/postbox-store/src/delivery.rs")
P = Path("crates/postbox-store/src/artifacts/publish.rs")
T = D.with_name("trash.rs")
Q = D.with_name("questions.rs")
A = Path("crates/postbox-server/src/artifacts_api.rs")

# Pin the line and the fragment. The partial mutant needs both completeness
# checks removed. The unbound mutant changes the command and its receipt.
MUTANTS = (
    ("oldest", (D, 17, "created_at DESC, rowid DESC", "created_at ASC, rowid ASC")),
    ("include-trash", (D, 17, "AND trashed_at IS NULL ", "")),
    ("wrong-version", (D, 699, " AND d.server_rev = a.server_rev", "")),
    ("borrow-row", (D, 699, "AND d.artifact_id = a.id ", "")),
    ("skip-sync", (D, 654, "rec.artifact_id == artifact_id", "false")),
    ("old-edit", (D, 654, "rec.artifact_id == artifact_id", "true"),
     (D, 656, "&rec", "&DeliveryRecord { artifact_id: artifact_id.into(), ..rec }")),
    ("keep-trash", (T, 469, "trashed_at = NULL", "trashed_at = trashed_at")),
    ("keep-thread", (T, 275, "trashed_at = ?1", "trashed_at = NULL")),
    ("keep-form", (T, 416, "trashed_at = ?1", "trashed_at = NULL")),
    ("keep-thread-hidden", (T, 323, "trashed_at = NULL", "trashed_at = trashed_at")),
    ("reset-floor", (D, 66, "COALESCE(MAX(id), 0)", "0 * COALESCE(MAX(id), 0)")),
    ("old-stamp", (D, 69, "approved_artifact_id = NULL", "approved_artifact_id = approval_scopes.approved_artifact_id")),
    ("allow-older", (D, 801, "if self.latest_live_form_id", "if false && self.latest_live_form_id")),
    ("floor-edge", (D, 816, "id <= ?4", "id < ?4")),
    ("unbound", (A, 928, "rev_bound && ", ""),
     (A, 942, " if rev_bound", "")),
    ("missing-confirm", (D, 430, "all_true = false", "()")),
    ("partial", (D, 421, "all_true = false;", ""),
     (A, 873, "!stored.unanswered.is_empty()", "false")),
    ("no-decline", (A, 943, "GateDecision::Declined", "GateDecision::Answered")),
    ("skip-withdrawal", (A, 962, "consent != FormConsent::Approved", "false")),
    ("revision-keeps-approval", (P, 596, "clear_thread_approval_on_tx(&tx, self.cfg, tid, principal, now)?;", "let _ = tid;")),
    ("other-artifact", (A, 964, "== Some((stored.artifact_id.clone(), stored.artifact_rev))", ".is_some_and(|(_, rev)| rev == stored.artifact_rev)")),
    ("wrong-conflict", (A, 65, "StatusCode::CONFLICT", "StatusCode::NOT_FOUND")),
    ("wrong-target", (D, 175, "*id == rec.artifact_id", "true")),
    ("ignore-version", (D, 179, " && *server_rev == rec.server_rev", "")),
    ("ignore-form", (D, 179, "*artifact_id == rec.artifact_id && ", "")),
    ("accept-waiting", (D, 973, "current.stage == DeliveryStage::WaitingHuman", "false")),
    ("no-live-answer", (D, 963, "matches!(target, DeliveryTarget::Answer { .. })", "false")),
    ("stale-mark", (D, 247, "target.matches(&rec) && ", "")),
    ("skip-direct", (D, 264, "DeliveryStage::Sent | ", "")),
    ("replace-pickup", (D, 264, "DeliveryStage::Sent | ", "DeliveryStage::PickedUp | DeliveryStage::Sent | ")),
    ("lose-delivery", (D, 251, "Some(handle)", "None")),
    ("lose-pickup", (D, 269, "Some(handle)", "None")),
    ("ignore-thread-trash", (D, 953, " AND trashed_at IS NULL", "")),
    ("approve-legacy", (D, 583, "pending = false;", "pending = false; cand.record.approval.approved_by = Some(\"human\".into());")),
    ("late-request", (D, 573, "!asked_after_answer && ", "")),
    ("declined-legacy", (D, 573, " && !form_has_rejected_confirm(&payload, &answers)", "")),
    ("malformed-legacy", (D, 575, "false", "true")),
    ("miss-reply", (D, 606, ">= ?2", "> ?2")),
    ("repeat-backfill", (D, 485, "AND NOT EXISTS (SELECT 1 FROM form_deliveries fd WHERE fd.thread_id = t.id)", "AND 1 = 1")),
    ("one-slot", (D, 698, "form_delivery_receipts", "form_deliveries")),
    ("forget-pickup", (D, 695, "d.picked_up_by_handle,", "CASE WHEN d.artifact_id = (SELECT artifact_id FROM form_deliveries WHERE thread_id = ?1) THEN d.picked_up_by_handle END,")),
    ("discard-hidden", (A, 884, "consent != FormConsent::Approved", "false")),
    ("words-over-form", (Q, 111, " || delivery::form_waits(tx, thread_id)?", "")),
    ("words-grant", (Q, 117, "Command::HumanAnswer", "Command::HumanApprove")),
    ("words-keep-gate", (Q, 111, "!current.approval.pending", "true")),
    ("trust-tie", (D, 546, "at >= ?2", "at > ?2")),
)


def snapshot(work):
    # Copy Cargo inputs and embedded assets, never the checkout, target or local settings.
    names = subprocess.check_output(
        ["git", "ls-files", "-z", "--", "Cargo.toml", "Cargo.lock", "THIRD_PARTY_NOTICES.md",
         "crates/*/Cargo.toml", "crates/*/src/**", "web"], cwd=ROOT,
    ).decode().split("\0")
    names.extend([f"crates/postbox-server/tests/{TEST}.rs", f"{RECORD}/fv.json",
                  f"{RECORD}/traces.itf.jsonl.gz"])
    for name in filter(None, names):
        source = ROOT / name
        if source.is_symlink() or not source.is_file():
            raise RuntimeError(f"expected a regular input file: {name}")
        dest = work / name
        dest.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(source, dest)


def replay(work, env, name=None):
    command = ["cargo", "test", "--locked", "--offline", "-p", "postbox-server",
               "--test", TEST, "--", "--exact", "replay_quint", "--nocapture"]
    with subprocess.Popen(command, cwd=work, env=env, text=True, start_new_session=True,
                          stdout=subprocess.PIPE, stderr=subprocess.STDOUT) as proc:
        try:
            log, _ = proc.communicate(timeout=600)
        except BaseException:
            try:
                os.killpg(proc.pid, signal.SIGKILL)
            except ProcessLookupError:
                proc.wait()
            proc.communicate()
            raise
    if name is None:
        if proc.returncode or "test replay_quint ... ok" not in log or "test result: ok. 1 passed" not in log:
            raise RuntimeError(f"control failed:\n{log[-4000:]}")
        print("control passed", flush=True)
        return
    if proc.returncode == 0:
        raise RuntimeError(f"survived: {name}")
    # A compiler error, panic elsewhere or a process crash cannot count as a mismatch.
    required = ("test replay_quint ... FAILED", "test result: FAILED", f"tests/{TEST}.rs:", "MISMATCH trace ")
    if proc.returncode != 101 or any(marker not in log for marker in required):
        raise RuntimeError(f"{name}: expected a replay assertion failure:\n{log[-4000:]}")
    reason = next(line for line in log.splitlines() if "MISMATCH trace " in line)
    print(f"caught {name}: {reason.strip()[:150]}", flush=True)


def mutate(work, env, name, *edits):
    original = {path: (work / path).read_text() for path, *_ in edits}
    updated = {path: source.splitlines(keepends=True) for path, source in original.items()}
    for path, line, old, new in edits:
        lines = updated[path]
        if not 1 <= line <= len(lines) or lines[line - 1].count(old) != 1 or old == new:
            raise RuntimeError(f"{name}: review changed source at {path}:{line}")
        lines[line - 1] = lines[line - 1].replace(old, new)
    try:
        for path, lines in updated.items():
            (work / path).write_text("".join(lines))
        replay(work, env, name)
    finally:
        for path, source in original.items():
            (work / path).write_text(source)


def main():
    parent = Path(os.environ.get("CARGO_TARGET_DIR", Path.home() / ".cache/postbox-mutants")).resolve()
    if parent.is_relative_to(ROOT):
        raise RuntimeError("set CARGO_TARGET_DIR to a directory outside the checkout")
    parent.mkdir(parents=True, exist_ok=True)
    with TemporaryDirectory(dir=parent, prefix="delivery-mutants-") as temp:
        work = Path(temp)
        snapshot(work)
        env = dict(os.environ, CARGO_TARGET_DIR=str(work / "target"), CARGO_BUILD_JOBS="4",
                   CARGO_INCREMENTAL="0", CARGO_PROFILE_DEV_DEBUG="0", CARGO_PROFILE_TEST_DEBUG="0",
                   CARGO_TERM_COLOR="never")
        replay(work, env)
        for mutant in MUTANTS:
            mutate(work, env, *mutant)
        replay(work, env)
    print(f"caught {len(MUTANTS)}/{len(MUTANTS)} Rust mutations; both controls passed")


def interrupted(signum, _frame):
    raise SystemExit(128 + signum)


if __name__ == "__main__":
    signal.signal(signal.SIGTERM, interrupted)
    main()

#!/usr/bin/env bash
# Run live-socket SIGKILL crash-recovery durability checks and Wave 9 security
# exploit-replay probes against an isolated local postbox hub binary and temp DB.

set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$REPO_ROOT"

OFFLINE_FLAG=()
for arg in "$@"; do
  case "$arg" in
    --offline)
      OFFLINE_FLAG=(--offline)
      ;;
    -h|--help)
      cat <<'EOF'
Usage: scripts/verify-chaos-sigkill.sh [--offline]

Environment:
  CARGO_TARGET_DIR       Shared Rust target directory (defaults to ../.shared-target in worktrees)
  POSTBOX_BIN            Path to compiled postbox binary (built via cargo if missing)
  POSTBOX_CHAOS_WRITES   Minimum acknowledged writes before SIGKILL (default: 160)
EOF
      exit 0
      ;;
    *)
      printf 'verify-chaos-sigkill error: unknown option: %s\n' "$arg" >&2
      exit 2
      ;;
  esac
done

if [[ "${CARGO_OFFLINE:-0}" == "1" ]]; then
  OFFLINE_FLAG=(--offline)
fi

if ! command -v cargo >/dev/null 2>&1 && [[ -x "${HOME}/.cargo/bin/cargo" ]]; then
  export PATH="${HOME}/.cargo/bin:${PATH}"
fi
command -v python3 >/dev/null 2>&1 || { echo "verify-chaos-sigkill error: python3 is required" >&2; exit 1; }

if [[ -n "${CARGO_TARGET_DIR:-}" ]]; then
  TARGET_DIR="${CARGO_TARGET_DIR}"
else
  PARENT_DIR="$(dirname "$REPO_ROOT")"
  if [[ "$PARENT_DIR" == *.worktrees ]]; then
    TARGET_DIR="${PARENT_DIR}/.shared-target"
  else
    TARGET_DIR="${REPO_ROOT}/target"
  fi
fi
export CARGO_TARGET_DIR="$TARGET_DIR"
POSTBOX_BIN="${POSTBOX_BIN:-${TARGET_DIR}/debug/postbox}"

if [[ ! -x "$POSTBOX_BIN" ]]; then
  command -v cargo >/dev/null 2>&1 || { echo "verify-chaos-sigkill error: cargo is required to build postbox" >&2; exit 1; }
  cargo build ${OFFLINE_FLAG[@]+"${OFFLINE_FLAG[@]}"} --bin postbox
fi
[[ -x "$POSTBOX_BIN" ]] || { echo "verify-chaos-sigkill error: postbox binary not found at ${POSTBOX_BIN}" >&2; exit 1; }

WORK_DIR="$(mktemp -d "${TMPDIR:-/tmp}/postbox-chaos-XXXXXX")"
cleanup() {
  rm -rf "$WORK_DIR"
}
trap cleanup EXIT INT TERM

python3 - "$POSTBOX_BIN" "$WORK_DIR" <<'PY'
from __future__ import annotations

import concurrent.futures
import contextlib
import http.client
import json
import os
import secrets
import signal
import socket
import sqlite3
import subprocess
import sys
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path
from typing import Any

POSTBOX_BIN = Path(sys.argv[1])
WORK_DIR = Path(sys.argv[2])
TARGET_KILL_WRITES = int(os.environ.get("POSTBOX_CHAOS_WRITES", "160"))

_NO_PROXY_OPENER = urllib.request.build_opener(urllib.request.ProxyHandler({}))
_TRANSIENT_HTTP_ERRORS = (OSError, urllib.error.URLError, http.client.HTTPException)


def pick_free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        return int(s.getsockname()[1])


def http_request(
    method: str,
    url: str,
    *,
    headers: dict[str, str] | None = None,
    body: bytes | None = None,
    timeout: float = 10.0,
) -> tuple[int, dict[str, str], bytes]:
    req = urllib.request.Request(url, data=body, headers=headers or {}, method=method)
    try:
        with _NO_PROXY_OPENER.open(req, timeout=timeout) as resp:
            return resp.status, dict(resp.headers.items()), resp.read()
    except urllib.error.HTTPError as err:
        return err.code, dict(err.headers.items()), err.read()


def http_json(
    method: str,
    url: str,
    payload: Any = None,
    *,
    headers: dict[str, str] | None = None,
    timeout: float = 10.0,
) -> tuple[int, Any]:
    hdrs = dict(headers or {})
    raw = None
    if payload is not None:
        raw = json.dumps(payload).encode("utf-8")
        hdrs.setdefault("Content-Type", "application/json")
    status, _rh, data = http_request(method, url, headers=hdrs, body=raw, timeout=timeout)
    if not data:
        return status, None
    try:
        return status, json.loads(data.decode("utf-8"))
    except ValueError:
        return status, data.decode("utf-8", errors="replace")


def pids_in_pgid(pgid: int) -> list[int]:
    proc_root = Path("/proc")
    if proc_root.is_dir():
        alive: list[int] = []
        for entry in proc_root.iterdir():
            if not entry.name.isdigit():
                continue
            try:
                stat_txt = (entry / "stat").read_text(encoding="utf-8")
                rparen = stat_txt.rfind(")")
                if rparen == -1:
                    continue
                fields = stat_txt[rparen + 2 :].split()
                if int(fields[2]) == pgid and fields[0] != "Z":
                    alive.append(int(entry.name))
            except (OSError, ValueError, IndexError):
                continue
        return alive
    try:
        os.killpg(pgid, 0)
        return [pgid]
    except ProcessLookupError:
        return []
    except PermissionError:
        return [pgid]


def wait_pgid_dead(pgid: int, timeout_s: float = 5.0) -> list[int]:
    deadline = time.monotonic() + timeout_s
    rem = pids_in_pgid(pgid)
    while rem and time.monotonic() < deadline:
        time.sleep(0.02)
        rem = pids_in_pgid(pgid)
    return rem


def wait_http_ready(
    url: str,
    proc: subprocess.Popen[bytes],
    log_path: Path | None = None,
    timeout_s: float = 30.0,
) -> None:
    deadline = time.monotonic() + timeout_s
    last_err = ""
    while time.monotonic() < deadline:
        if proc.poll() is not None:
            log_tail = ""
            if log_path is not None and log_path.is_file():
                log_tail = log_path.read_text(encoding="utf-8", errors="replace")[-1000:]
            raise RuntimeError(f"postbox exited early with code {proc.returncode}; log={log_tail!r}")
        try:
            st, _, body = http_request("GET", url, timeout=1.0)
            if st == 200:
                return
            last_err = f"status={st} body={body[:200]!r}"
        except _TRANSIENT_HTTP_ERRORS as err:
            last_err = repr(err)
            time.sleep(0.02)
            continue
        time.sleep(0.02)
    log_tail = ""
    if log_path is not None and log_path.is_file():
        log_tail = log_path.read_text(encoding="utf-8", errors="replace")[-1000:]
    raise RuntimeError(f"timed out waiting for readiness at {url}; last_err={last_err}; log={log_tail!r}")


def sqlite_check(db_path: Path) -> dict[str, Any]:
    """Run integrity_check and inspect persisted journal_mode after postbox has recovered and closed."""
    conn = sqlite3.connect(str(db_path), timeout=10.0)
    try:
        ic = [r[0] for r in conn.execute("PRAGMA integrity_check").fetchall()]
        jm = conn.execute("PRAGMA journal_mode").fetchone()[0]
        return {
            "integrity_check": ic[0] if len(ic) == 1 else ic,
            "journal_mode": jm,
        }
    finally:
        conn.close()


class ProcessGuard:
    def __init__(self, log_dir: Path) -> None:
        self.log_dir = log_dir
        self.log_dir.mkdir(parents=True, exist_ok=True)
        self.procs: list[tuple[str, subprocess.Popen[bytes], int, Any]] = []

    def spawn(self, label: str, argv: list[str], env: dict[str, str]) -> subprocess.Popen[bytes]:
        log_f = open(self.log_dir / f"{label}.log", "ab")
        try:
            proc = subprocess.Popen(
                argv,
                stdin=subprocess.DEVNULL,
                stdout=log_f,
                stderr=subprocess.STDOUT,
                env=env,
                start_new_session=True,
            )
        except OSError:
            log_f.close()
            raise
        pgid = proc.pid
        self.procs.append((label, proc, pgid, log_f))
        return proc

    def sigkill(self, proc: subprocess.Popen[bytes]) -> None:
        with contextlib.suppress(ProcessLookupError):
            os.kill(proc.pid, signal.SIGKILL)
        try:
            proc.wait(timeout=5.0)
        except subprocess.TimeoutExpired:
            with contextlib.suppress(ProcessLookupError):
                os.killpg(proc.pid, signal.SIGKILL)
            proc.wait(timeout=5.0)

    def sigterm(self, proc: subprocess.Popen[bytes], timeout_s: float = 8.0) -> int | None:
        try:
            os.kill(proc.pid, signal.SIGTERM)
        except ProcessLookupError:
            return proc.poll()
        try:
            return proc.wait(timeout=timeout_s)
        except subprocess.TimeoutExpired:
            self.sigkill(proc)
            return proc.poll()

    def cleanup_all(self) -> int:
        lingering = 0
        for _label, proc, pgid, log_f in reversed(self.procs):
            if proc.poll() is None:
                with contextlib.suppress(ProcessLookupError):
                    os.killpg(pgid, signal.SIGTERM)
                try:
                    proc.wait(timeout=4.0)
                except subprocess.TimeoutExpired:
                    with contextlib.suppress(ProcessLookupError):
                        os.killpg(pgid, signal.SIGKILL)
                    with contextlib.suppress(subprocess.TimeoutExpired):
                        proc.wait(timeout=3.0)
            rem = wait_pgid_dead(pgid, timeout_s=2.0)
            if rem:
                with contextlib.suppress(ProcessLookupError):
                    os.killpg(pgid, signal.SIGKILL)
                rem = wait_pgid_dead(pgid, timeout_s=2.0)
            lingering += len(rem)
            with contextlib.suppress(OSError):
                log_f.close()
        self.procs.clear()
        return lingering


def clean_env(extra: dict[str, str] | None = None) -> dict[str, str]:
    env = {
        k: v
        for k, v in os.environ.items()
        if not k.startswith("POSTBOX_")
        and k not in ("http_proxy", "https_proxy", "HTTP_PROXY", "HTTPS_PROXY", "all_proxy", "ALL_PROXY")
    }
    env["NO_PROXY"] = "127.0.0.1,localhost,::1"
    env["no_proxy"] = "127.0.0.1,localhost,::1"
    if extra:
        env.update(extra)
    return env


def spawn_postbox(
    guard: ProcessGuard,
    label: str,
    port: int,
    data_dir: Path,
    admin_password: str | None,
) -> subprocess.Popen[bytes]:
    extra = {"RUST_LOG": "warn"}
    if admin_password is not None:
        extra["POSTBOX_ADMIN_PASSWORD"] = admin_password
    proc = guard.spawn(
        label,
        [
            str(POSTBOX_BIN),
            "serve",
            "--mode",
            "hub",
            "--addr",
            f"127.0.0.1:{port}",
            "--data-dir",
            str(data_dir),
        ],
        env=clean_env(extra),
    )
    wait_http_ready(f"http://127.0.0.1:{port}/healthz", proc, log_path=guard.log_dir / f"{label}.log")
    return proc


def open_sse_status(port: int, path_with_query: str) -> tuple[int, str]:
    conn = http.client.HTTPConnection("127.0.0.1", port, timeout=3.0)
    try:
        conn.request("GET", path_with_query, headers={"Accept": "text/event-stream"})
        resp = conn.getresponse()
        return resp.status, resp.getheader("Content-Type", "")
    finally:
        conn.close()


def main() -> int:
    # Ensure SIGTERM raises SystemExit so finally: guard.cleanup_all() reaps detached postbox children.
    signal.signal(signal.SIGTERM, lambda _signum, _frame: sys.exit(143))

    data_dir = WORK_DIR / "data"
    data_dir.mkdir(parents=True, exist_ok=True)
    guard = ProcessGuard(WORK_DIR / "logs")
    port = pick_free_port()
    base = f"http://127.0.0.1:{port}"
    summary: dict[str, Any] = {"exploits": {}, "chaos": {}}

    try:
        # Phase A: PB-BV02 default password fail-closed in Hub mode without POSTBOX_ADMIN_PASSWORD.
        proc_a = spawn_postbox(guard, "phase-a", port, data_dir, admin_password=None)
        st_bv02, _ = http_json("POST", f"{base}/api/auth/login", {"password": "postbox"})
        assert st_bv02 in (403, 503), f"PB-BV02 expected 403/503, got {st_bv02}"
        summary["exploits"]["PB-BV02"] = {"status": st_bv02, "pass": True}
        guard.sigterm(proc_a)

        # Phase B: Wave 9 exploit replay with ephemeral password.
        admin_pw = "verify-" + secrets.token_hex(16)
        proc_b = spawn_postbox(guard, "phase-b", port, data_dir, admin_password=admin_pw)

        st_login, login_body = http_json("POST", f"{base}/api/auth/login", {"password": admin_pw})
        assert st_login == 200 and isinstance(login_body, dict) and login_body.get("token"), (
            f"human login failed: {st_login}"
        )
        human_hdr = {"Authorization": f"Bearer {login_body['token']}"}

        def mint_token(scope: str, label: str, principal_id: str) -> tuple[str, str]:
            s, b = http_json(
                "POST",
                f"{base}/api/tokens",
                {"scope": scope, "label": label, "principal_id": principal_id},
                headers=human_hdr,
            )
            assert s in (200, 201) and isinstance(b, dict), f"mint_token({label}) failed: {s}"
            tok_id = b.get("id") or (b.get("record") or {}).get("id")
            return str(tok_id), str(b["token"])

        _a1_id, a1_tok = mint_token("agent", "verify-agent1", "agent1")
        _a2_id, a2_tok = mint_token("agent", "verify-agent2", "agent2")
        rev_id, rev_tok = mint_token("agent", "verify-revoked", "agent-revoked")
        a1_hdr = {"Authorization": f"Bearer {a1_tok}"}
        a2_hdr = {"Authorization": f"Bearer {a2_tok}"}
        rev_hdr = {"Authorization": f"Bearer {rev_tok}"}

        for hdr, name in ((a1_hdr, "agent1"), (a2_hdr, "agent2"), (human_hdr, "vaultpeer")):
            s_reg, _ = http_json(
                "POST", f"{base}/api/peers/register", {"name": name, "machine": "localbox"}, headers=hdr
            )
            assert s_reg in (200, 201), f"peer register {name} failed: {s_reg}"

        # PB-B01: Agent token calling POST /api/federation/forward -> 403.
        st_b01_spoof, _ = http_json(
            "POST",
            f"{base}/api/federation/forward",
            {
                "kind": "peer_send",
                "correlation_id": "corr-b01-spoof-from",
                "from": "vaultpeer@localbox",
                "to": "agent2@localbox",
                "text": "spoofed sender attempt",
            },
            headers=a1_hdr,
        )
        st_b01_reply, _ = http_json(
            "POST",
            f"{base}/api/federation/forward",
            {
                "kind": "peer_reply",
                "correlation_id": "corr-b01-remote-reply",
                "from": "remote@otherhost",
                "text": "spoofed remote peer reply",
            },
            headers=a1_hdr,
        )
        assert st_b01_spoof == 403 and st_b01_reply == 403, (
            f"PB-B01 expected 403/403, got {st_b01_spoof}/{st_b01_reply}"
        )
        summary["exploits"]["PB-B01"] = {
            "spoof_from": st_b01_spoof,
            "remote_reply": st_b01_reply,
            "pass": True,
        }

        # PB-B02 & PB-BV01: private peer send isolation.
        secret_marker = f"PRIVATE-MARKER-{secrets.token_hex(8)}"
        secret_corr = f"corr-private-{secrets.token_hex(8)}"
        st_send, _ = http_json(
            "POST",
            f"{base}/api/peers/send",
            {
                "from": "agent1@localbox",
                "to": "vaultpeer@localbox",
                "text": secret_marker,
                "correlation_id": secret_corr,
            },
            headers=a1_hdr,
        )
        assert st_send == 200, f"private peer send failed: {st_send}"
        st_h_rep, h_rep = http_json("GET", f"{base}/api/events/replay?since=0", headers=human_hdr)
        st_h_act, h_act = http_json("GET", f"{base}/api/activity", headers=human_hdr)
        assert st_h_rep == 200 and st_h_act == 200
        assert secret_corr in json.dumps(h_rep) or secret_corr in json.dumps(h_act), (
            "human did not observe private event"
        )

        st_a2_rep, a2_rep = http_json("GET", f"{base}/api/events/replay?since=0", headers=a2_hdr)
        st_a2_act, a2_act = http_json("GET", f"{base}/api/activity", headers=a2_hdr)
        assert st_a2_rep == 200 and st_a2_act == 200
        a2_combined = json.dumps(a2_rep) + json.dumps(a2_act)
        assert secret_marker not in a2_combined and secret_corr not in a2_combined, (
            "PB-B02/PB-BV01 leak: agent2 observed foreign private peer traffic"
        )
        summary["exploits"]["PB-B02_PB-BV01"] = {"leaks": 0, "pass": True}

        # PB-B04: revoked token event ticket fails closed.
        st_t1, t1_body = http_json("POST", f"{base}/api/events/ticket", headers=rev_hdr)
        st_t2, t2_body = http_json("POST", f"{base}/api/events/ticket", headers=rev_hdr)
        assert st_t1 == 200 and st_t2 == 200
        sse_before, sse_ct = open_sse_status(
            port, f"/api/events?ticket={urllib.parse.quote(str(t1_body['ticket']))}"
        )
        st_rev, _ = http_json("DELETE", f"{base}/api/tokens/{rev_id}", headers=human_hdr)
        sse_after, _ = open_sse_status(
            port, f"/api/events?ticket={urllib.parse.quote(str(t2_body['ticket']))}"
        )
        assert sse_before == 200 and "text/event-stream" in sse_ct, f"unexpected pre-revoke SSE: {sse_before} {sse_ct}"
        assert st_rev == 200 and sse_after in (401, 403), f"PB-B04 expected 401/403 after revoke, got {sse_after}"
        summary["exploits"]["PB-B04"] = {"before": sse_before, "after": sse_after, "pass": True}

        # PB-B05: malformed FTS5 query returns 400 (never 500).
        st_b05, _ = http_json(
            "GET", f"{base}/api/artifacts?q={urllib.parse.quote('\"unterminated')}", headers=human_hdr
        )
        assert st_b05 == 400, f"PB-B05 expected 400, got {st_b05}"
        summary["exploits"]["PB-B05"] = {"status": st_b05, "pass": True}

        # Phase C: Concurrent 8-worker write/answer/read storm + deterministic SIGKILL + recovery.
        form_ids: list[str] = []
        for fi in range(2):
            st_f, f_body = http_json(
                "POST",
                f"{base}/api/artifacts",
                {
                    "title": f"Chaos Form {fi}",
                    "kind": "form",
                    "private": True,
                    "payload": {"fields": [{"id": "q1", "type": "text", "label": "Choice"}]},
                },
                headers=human_hdr,
            )
            assert st_f in (200, 201) and isinstance(f_body, dict)
            art_obj = f_body.get("artifact") if isinstance(f_body.get("artifact"), dict) else f_body
            form_ids.append(str(art_obj["id"]))

        cond = threading.Condition()
        acked_artifacts: list[str] = []
        acked_answers: list[tuple[str, int]] = []
        read_ok = 0
        stop_event = threading.Event()
        killed_event = threading.Event()

        def storm_ready_for_kill() -> bool:
            return (
                len(acked_artifacts) > 0
                and len(acked_answers) > 0
                and (len(acked_artifacts) + len(acked_answers)) >= TARGET_KILL_WRITES
            )

        def record_write(artifact_id: str | None = None, answer_pair: tuple[str, int] | None = None) -> None:
            with cond:
                if artifact_id is not None:
                    acked_artifacts.append(artifact_id)
                if answer_pair is not None:
                    acked_answers.append(answer_pair)
                if storm_ready_for_kill():
                    cond.notify_all()

        def publisher_worker(wid: int) -> None:
            for idx in range(1, 80):
                if stop_event.is_set():
                    return
                try:
                    st_p, pb = http_json(
                        "POST",
                        f"{base}/api/artifacts",
                        {
                            "title": f"chaos-art-w{wid}-{idx}",
                            "kind": "markdown",
                            "body": f"Durable payload w{wid} #{idx}.",
                            "private": True,
                        },
                        headers=human_hdr,
                        timeout=5.0,
                    )
                    if st_p in (200, 201) and isinstance(pb, dict):
                        art_p = pb.get("artifact") if isinstance(pb.get("artifact"), dict) else pb
                        if art_p.get("id"):
                            record_write(artifact_id=str(art_p["id"]))
                except _TRANSIENT_HTTP_ERRORS:
                    if killed_event.is_set() or stop_event.is_set():
                        return

        def answerer_worker(wid: int) -> None:
            fid = form_ids[wid % len(form_ids)]
            for idx in range(1, 80):
                if stop_event.is_set():
                    return
                try:
                    st_g, gb = http_json("GET", f"{base}/api/artifacts/{fid}", headers=human_hdr, timeout=5.0)
                    if st_g != 200 or not isinstance(gb, dict):
                        continue
                    art_g = gb.get("artifact") if isinstance(gb.get("artifact"), dict) else gb
                    st_a, ab = http_json(
                        "POST",
                        f"{base}/api/artifacts/{fid}/answers",
                        {
                            "expected_rev": int(art_g.get("server_rev", 0)),
                            "expected_artifact_rev": int(art_g.get("current_rev", 1)),
                            "answers": {"q1": f"ans-w{wid}-{idx}"},
                        },
                        headers=human_hdr,
                        timeout=5.0,
                    )
                    if st_a in (200, 201) and isinstance(ab, dict):
                        ans_id = (ab.get("answer") or {}).get("id") or ab.get("id")
                        if ans_id is not None:
                            record_write(answer_pair=(fid, int(ans_id)))
                except _TRANSIENT_HTTP_ERRORS:
                    if killed_event.is_set() or stop_event.is_set():
                        return

        def reader_worker() -> None:
            nonlocal read_ok
            for _ in range(120):
                if stop_event.is_set():
                    return
                try:
                    st_r, _ = http_json("GET", f"{base}/api/artifacts?limit=20", headers=human_hdr, timeout=5.0)
                    if st_r == 200:
                        with cond:
                            read_ok += 1
                except _TRANSIENT_HTTP_ERRORS:
                    if killed_event.is_set() or stop_event.is_set():
                        return

        def killer_worker() -> None:
            with cond:
                cond.wait_for(storm_ready_for_kill, timeout=30.0)
            # Signal workers before SIGKILL so mid-response HTTPExceptions exit cleanly without spinning.
            stop_event.set()
            killed_event.set()
            guard.sigkill(proc_b)

        with concurrent.futures.ThreadPoolExecutor(max_workers=9) as ex:
            futs = [ex.submit(publisher_worker, w) for w in range(4)]
            futs += [ex.submit(answerer_worker, w) for w in range(2)]
            futs += [ex.submit(reader_worker) for _ in range(2)]
            futs.append(ex.submit(killer_worker))
            for fut in futs:
                fut.result()

        assert killed_event.is_set(), "SIGKILL did not fire during chaos storm"
        assert len(acked_artifacts) > 0 and len(acked_answers) > 0, (
            f"expected both artifacts and answers before SIGKILL, got {len(acked_artifacts)}/{len(acked_answers)}"
        )

        # Stat the uncheckpointed WAL without opening SQLite, so postbox itself performs WAL recovery on restart.
        db_candidates = list(data_dir.glob("*.db"))
        assert db_candidates, f"no SQLite DB found in {data_dir}"
        db_path = db_candidates[0]
        wal_path = Path(f"{db_path}-wal")
        pre_restart_wal_bytes = wal_path.stat().st_size if wal_path.is_file() else 0

        proc_c = spawn_postbox(guard, "phase-c-restart", port, data_dir, admin_password=admin_pw)

        missing_artifacts = [
            aid
            for aid in acked_artifacts
            if http_json("GET", f"{base}/api/artifacts/{aid}", headers=human_hdr)[0] != 200
        ]
        survived_answers: set[tuple[str, int]] = set()
        for fid in form_ids:
            st_ga, gab = http_json("GET", f"{base}/api/artifacts/{fid}/answers", headers=human_hdr)
            assert st_ga == 200 and isinstance(gab, dict)
            for ans in gab.get("answers", []):
                if "id" in ans:
                    survived_answers.add((fid, int(ans["id"])))
        missing_answers = [pair for pair in acked_answers if pair not in survived_answers]

        guard.sigterm(proc_c)

        # Run SQLite integrity_check after postbox itself recovered the crashed WAL and exited cleanly.
        post_sql = sqlite_check(db_path)
        assert post_sql["integrity_check"] == "ok", f"post-restart integrity failed: {post_sql}"
        assert post_sql["journal_mode"] == "wal", f"expected wal journal_mode, got {post_sql}"
        assert not missing_artifacts, f"lost {len(missing_artifacts)}/{len(acked_artifacts)} artifacts across SIGKILL"
        assert not missing_answers, f"lost {len(missing_answers)}/{len(acked_answers)} answers across SIGKILL"

        summary["chaos"] = {
            "pre_restart_wal_bytes": pre_restart_wal_bytes,
            "acked_artifacts": len(acked_artifacts),
            "missing_artifacts": 0,
            "acked_answers": len(acked_answers),
            "missing_answers": 0,
            "storm_reads_200": read_ok,
            "sqlite": post_sql,
        }
    finally:
        lingering = guard.cleanup_all()
        summary["lingering_processes"] = lingering
        if lingering != 0:
            raise RuntimeError(f"found {lingering} lingering child processes after cleanup")

    print(json.dumps(summary, indent=2))
    print("PASS: postbox live-socket SIGKILL durability and Wave 9 exploit replay verified.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
PY

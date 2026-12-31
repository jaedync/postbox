#!/usr/bin/env bash
# Run all Postbox verification suites: Rust, clippy, formal drift, web, Pi,
# Claude Code plugin, shell syntax, and gitleaks secret scanning.

set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$REPO_ROOT"

OFFLINE_FLAG=()
STRICT=0

for arg in "$@"; do
  case "$arg" in
    --offline)
      OFFLINE_FLAG=(--offline)
      ;;
    --strict)
      STRICT=1
      ;;
    -h|--help)
      cat <<'EOF'
Usage: scripts/verify-all.sh [--offline] [--strict]

Options:
  --offline   Pass --offline to cargo commands
  --strict    Fail if optional external scanners (gitleaks) are missing
EOF
      exit 0
      ;;
    *)
      printf 'verify-all error: unknown option: %s\n' "$arg" >&2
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

command -v cargo >/dev/null 2>&1 || { echo "verify-all error: cargo is required" >&2; exit 1; }
command -v node >/dev/null 2>&1 || { echo "verify-all error: node is required" >&2; exit 1; }
command -v python3 >/dev/null 2>&1 || { echo "verify-all error: python3 is required" >&2; exit 1; }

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
export POSTBOX_BIN="${POSTBOX_BIN:-${TARGET_DIR}/debug/postbox}"

# Each test hub syncs its new database many times. On a busy disk that alone takes longer than
# the start limits in the tests, so keep test data in memory when there is room.
if [[ -z "${TMPDIR:-}" && -d /dev/shm && -w /dev/shm ]] &&
  (( $(df -Pk /dev/shm | awk 'NR == 2 { print $4 }') >= 2097152 )); then
  # Keep this name short: a Unix socket path has a limit of about 100 bytes.
  VERIFY_TMP="$(mktemp -d /dev/shm/pbv-XXXX)"
  trap 'rm -rf "$VERIFY_TMP"' EXIT
  # Some tests run a script from there, which a noexec mount refuses.
  printf '#!/bin/sh\n' >"$VERIFY_TMP/run" && chmod +x "$VERIFY_TMP/run"
  if "$VERIFY_TMP/run"; then export TMPDIR="$VERIFY_TMP"; fi
fi

step() {
  printf '\n==> %s\n' "$1"
}

step "1/8 Rust Clippy lints"
cargo clippy "${OFFLINE_FLAG[@]}" --workspace --all-targets -- -D warnings

step "2/8 Rust workspace and formal conformance tests"
cargo test "${OFFLINE_FLAG[@]}" --workspace

step "3/8 Formal verification drift check (thread-engine, events-sse-wait, peer-wait-graph, delivery-and-approval-scopes, federation-relay, pi-wake-ledger, mcp-session-fsm, agent-wakes, session-address, and auth-toctou)"
FV_SCRIPT="${FV_MJS:-}"
if [[ -z "$FV_SCRIPT" ]] && command -v fv.mjs >/dev/null 2>&1; then
  FV_SCRIPT="$(command -v fv.mjs)"
fi

for suite in formal/thread-engine formal/events-sse-wait formal/peer-wait-graph formal/delivery-and-approval-scopes formal/federation-relay formal/pi-wake-ledger formal/mcp-session-fsm formal/agent-wakes formal/session-address; do
  if [[ -n "$FV_SCRIPT" && -f "$FV_SCRIPT" ]]; then
    node "$FV_SCRIPT" drift "$suite"
  else
    node -e '
      const fs = require("node:fs");
      const { execFileSync } = require("node:child_process");
      const suite = process.argv[1];
      const manifest = JSON.parse(fs.readFileSync(suite + "/fv.json", "utf8"));
      const paths = manifest.covers.map((c) => c.path);
      const diff = execFileSync("git", ["diff", "--name-only", manifest.syncCommit, "--", ...paths], { encoding: "utf8" }).trim();
      if (diff) {
        console.error("Formal verification drift detected in " + suite + " after " + manifest.syncCommit + ":\n" + diff);
        process.exit(1);
      }
      console.log("in sync (" + suite + "): no covered file changed after " + manifest.syncCommit);
    ' "$suite"
  fi
done
./scripts/verify-formal-auth.sh --drift-only

step "4/8 Build postbox binary for Node integration tests"
cargo build "${OFFLINE_FLAG[@]}" --bin postbox
[[ -x "$POSTBOX_BIN" ]] || { echo "verify-all error: expected postbox binary at ${POSTBOX_BIN}" >&2; exit 1; }

step "5/8 Web PWA unit tests"
node --test web/test/*.test.mjs

step "6/8 Pi package tests"
# This file measures the time of a request, so it runs alone. The other files would be its load.
pi_timed=pi/test/live_daemon.test.mjs
[[ -f "$pi_timed" ]] || { echo "verify-all error: ${pi_timed} is missing" >&2; exit 1; }
pi_tests=()
for file in pi/test/*.test.mjs; do [[ "$file" == "$pi_timed" ]] || pi_tests+=("$file"); done
node --test "${pi_tests[@]}"
node --test "$pi_timed"

step "7/8 Claude Code, Antigravity, and Codex plugin tests"
for plugin in antigravity codex; do
  for file in server.mjs daemon.mjs publish_files.mjs channels.mjs; do
    cmp -s "plugins/claude-code/mcp/${file}" "plugins/${plugin}/mcp/${file}" || {
      echo "verify-all error: plugins/${plugin}/mcp/${file} differs from plugins/claude-code/mcp/${file}" >&2
      exit 1
    }
  done
done
for file in publish_files.mjs channels.mjs; do
  cmp -s "pi/src/${file}" "plugins/claude-code/mcp/${file}" || {
    echo "verify-all error: plugins/claude-code/mcp/${file} differs from pi/src/${file}" >&2
    exit 1
  }
done
echo "MCP server, daemon, publish_files and channels byte-identity across claude-code, antigravity, codex and pi: ok"
shopt -s nullglob
plugin_tests=(plugins/claude-code/test/*.test.mjs)
codex_tests=(plugins/codex/test/*.test.mjs)
shopt -u nullglob
if [[ "${#plugin_tests[@]}" -gt 0 ]]; then
  node --test "${plugin_tests[@]}"
else
  echo "Notice: plugins/claude-code/test/*.test.mjs not present in this checkout; skipping."
fi
if [[ "${#codex_tests[@]}" -gt 0 ]]; then
  node --test "${codex_tests[@]}"
else
  echo "Notice: plugins/codex/test/*.test.mjs not present in this checkout; skipping."
fi
if command -v agy >/dev/null 2>&1 && [[ -d plugins/antigravity ]]; then
  agy plugin validate plugins/antigravity --strict --json >/dev/null
  echo "Antigravity plugin strict validation: ok"
fi

step "8/8 Docs guide gate, shell syntax, and gitleaks secret scan"
python3 -I -B scripts/check_docs_guide.py --strict
python3 -I -B -m unittest discover -s scripts -p 'test_check_docs_guide.py' -v
sh -n scripts/install.sh
bash -n scripts/verify-all.sh scripts/verify-formal-auth.sh scripts/verify-chaos-sigkill.sh deploy/postbox-backup.sh plugins/codex/install.sh .githooks/pre-push

if command -v gitleaks >/dev/null 2>&1; then
  gitleaks detect --no-git --source . --redact
else
  if [[ "$STRICT" == "1" || "${CI:-}" == "true" ]]; then
    echo "verify-all error: gitleaks is not installed" >&2
    exit 1
  fi
  echo "Notice: gitleaks not installed; skipped secret scan."
fi

FIXGUARD_BIN=""
if command -v fixguard >/dev/null 2>&1; then
  FIXGUARD_BIN="$(command -v fixguard)"
elif [[ -x "${HOME}/.local/bin/fixguard" ]]; then
  FIXGUARD_BIN="${HOME}/.local/bin/fixguard"
fi
if [[ -n "$FIXGUARD_BIN" && -f lint/fix-guards/fixguard.toml ]]; then
  "$FIXGUARD_BIN" --root .
else
  echo "Notice: fixguard not installed; skipped ast-grep slop ratchet."
fi

printf '\nAll verification checks passed.\n'

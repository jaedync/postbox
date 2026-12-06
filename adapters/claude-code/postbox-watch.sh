#!/usr/bin/env bash
# Wrapper around `postbox watch` for Claude Code background tasks and hooks.
# Emits a `claude-hook` JSON envelope on stdout and exits 0 on the first match
# (or exits 124 when `--timeout` expires).

set -euo pipefail

POSTBOX_BIN="${POSTBOX_BIN:-postbox}"

usage() {
  cat >&2 <<'EOF'
Usage: postbox-watch.sh (--artifact <id> | --thread <id> | --ask <id> | --peer <name>) [options]

Options:
  --since <seq>        Replay events strictly after this monotonic sequence number.
  --timeout <duration> Wait timeout (for example: 30s, 10m, 1h). Exits 124 on timeout.
  --server <url>       Override POSTBOX_SERVER.
  --token <token>      Override POSTBOX_TOKEN.
  --exec <cmd>         Run a shell command with event JSON on stdin.
EOF
}

if [[ $# -eq 0 ]]; then
  usage
  exit 2
fi

for arg in "$@"; do
  if [[ "$arg" == "-h" || "$arg" == "--help" ]]; then
    usage
    exit 0
  fi
done

if ! command -v "$POSTBOX_BIN" >/dev/null 2>&1; then
  echo "postbox-watch.sh: binary '$POSTBOX_BIN' not found in PATH (set POSTBOX_BIN)" >&2
  exit 127
fi

exec "$POSTBOX_BIN" watch --once --format claude-hook "$@"

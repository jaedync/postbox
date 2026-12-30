#!/usr/bin/env bash
# Idempotent user-scope installer for the Postbox Codex CLI MCP integration.
# Copies mcp/{server,daemon,publish_files,channels}.mjs and AGENTS.md into ${INSTALL_DIR} and updates
# only [mcp_servers.postbox] in ${CODEX_HOME}/config.toml without touching secrets.

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
CODEX_HOME_DIR="${CODEX_HOME:-${HOME}/.codex}"
INSTALL_DIR=""
DRY_RUN=0

usage() {
  cat <<'EOF'
Usage: plugins/codex/install.sh [--codex-home <dir>] [--install-dir <dir>] [--dry-run]

Options:
  --codex-home <dir>   Target Codex config directory (default: ${CODEX_HOME:-~/.codex})
  --install-dir <dir>  Target directory for MCP scripts (default: <codex-home>/postbox-mcp)
  --dry-run            Print planned changes without writing files
  -h, --help           Show this help message
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --codex-home)
      [[ $# -ge 2 ]] || { echo "install.sh error: --codex-home requires a path" >&2; exit 2; }
      CODEX_HOME_DIR="$2"
      shift 2
      ;;
    --install-dir)
      [[ $# -ge 2 ]] || { echo "install.sh error: --install-dir requires a path" >&2; exit 2; }
      INSTALL_DIR="$2"
      shift 2
      ;;
    --dry-run)
      DRY_RUN=1
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      printf 'install.sh error: unknown option: %s\n' "$1" >&2
      usage >&2
      exit 2
      ;;
  esac
done

if [[ -z "$INSTALL_DIR" ]]; then
  INSTALL_DIR="${CODEX_HOME_DIR}/postbox-mcp"
fi

command -v node >/dev/null 2>&1 || { echo "install.sh error: node (>=20) is required" >&2; exit 1; }

SERVER_SRC="${SCRIPT_DIR}/mcp/server.mjs"
DAEMON_SRC="${SCRIPT_DIR}/mcp/daemon.mjs"
PUBLISH_SRC="${SCRIPT_DIR}/mcp/publish_files.mjs"
CHANNELS_SRC="${SCRIPT_DIR}/mcp/channels.mjs"
AGENTS_SRC="${SCRIPT_DIR}/AGENTS.md"
CONFIG_PATH="${CODEX_HOME_DIR}/config.toml"
SERVER_DST="${INSTALL_DIR}/mcp/server.mjs"
DAEMON_DST="${INSTALL_DIR}/mcp/daemon.mjs"
PUBLISH_DST="${INSTALL_DIR}/mcp/publish_files.mjs"
CHANNELS_DST="${INSTALL_DIR}/mcp/channels.mjs"
AGENTS_DST="${INSTALL_DIR}/AGENTS.md"

[[ -f "$SERVER_SRC" ]] || { echo "install.sh error: missing ${SERVER_SRC}" >&2; exit 1; }
[[ -f "$DAEMON_SRC" ]] || { echo "install.sh error: missing ${DAEMON_SRC}" >&2; exit 1; }
[[ -f "$PUBLISH_SRC" ]] || { echo "install.sh error: missing ${PUBLISH_SRC}" >&2; exit 1; }
[[ -f "$CHANNELS_SRC" ]] || { echo "install.sh error: missing ${CHANNELS_SRC}" >&2; exit 1; }

if [[ "$DRY_RUN" == "1" ]]; then
  printf '[dry-run] install MCP scripts to %s/mcp/\n' "$INSTALL_DIR"
  printf '[dry-run] update [mcp_servers.postbox] in %s\n' "$CONFIG_PATH"
  exit 0
fi

mkdir -p "${CODEX_HOME_DIR}" "${INSTALL_DIR}/mcp"
cp "$SERVER_SRC" "$SERVER_DST"
cp "$DAEMON_SRC" "$DAEMON_DST"
cp "$PUBLISH_SRC" "$PUBLISH_DST"
cp "$CHANNELS_SRC" "$CHANNELS_DST"
chmod 755 "$SERVER_DST"
chmod 644 "$DAEMON_DST" "$PUBLISH_DST" "$CHANNELS_DST"
if [[ -f "$AGENTS_SRC" ]]; then
  cp "$AGENTS_SRC" "$AGENTS_DST"
  chmod 644 "$AGENTS_DST"
fi

# Safely upsert [mcp_servers.postbox] and [mcp_servers.postbox.env] in config.toml
# without altering any other sections or reading any auth/token files.
node - "$CONFIG_PATH" "$SERVER_DST" <<'NODE'
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");

const configPath = process.argv[2];
const serverPath = process.argv[3];

function escapeTomlString(value) {
  if (/[\x00-\x1f\x7f]/.test(value)) {
    throw new Error("install path must not contain control characters or newlines");
  }
  return value.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

const existing = fs.existsSync(configPath) ? fs.readFileSync(configPath, "utf8") : "";
const lines = existing.length > 0 ? existing.split(/\r?\n/) : [];
const kept = [];
let skipping = false;

for (const line of lines) {
  const sectionMatch = line.match(/^\s*\[\[?([^\[\]]+)\]\]?\s*(?:#.*)?$/);
  if (sectionMatch) {
    const header = sectionMatch[1].trim();
    if (header === "mcp_servers.postbox" || header.startsWith("mcp_servers.postbox.")) {
      skipping = true;
      continue;
    }
    skipping = false;
  }
  if (!skipping) {
    kept.push(line);
  }
}

while (kept.length > 0 && kept[kept.length - 1].trim() === "") {
  kept.pop();
}

const block = [
  "[mcp_servers.postbox]",
  'command = "node"',
  `args = ["${escapeTomlString(serverPath)}"]`,
  "",
  "[mcp_servers.postbox.env]",
  'POSTBOX_HARNESS = "codex"',
];

const nextContent =
  kept.length > 0 ? `${kept.join("\n")}\n\n${block.join("\n")}\n` : `${block.join("\n")}\n`;

const dir = path.dirname(configPath);
const tmpPath = path.join(
  dir,
  `.config.${process.pid}.${crypto.randomBytes(6).toString("hex")}.tmp`,
);
fs.writeFileSync(tmpPath, nextContent, { mode: 0o600, flag: "wx" });
fs.renameSync(tmpPath, configPath);
NODE

printf 'Installed Postbox Codex CLI MCP server to %s\n' "$SERVER_DST"
printf 'Updated [mcp_servers.postbox] in %s\n' "$CONFIG_PATH"

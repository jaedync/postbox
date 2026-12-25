#!/usr/bin/env bash
# Build and install the `postbox` release binary to ~/.local/bin/postbox,
# verify it runs, and print setup commands for Pi, Claude Code, and Antigravity.

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"
INSTALL_DIR="${POSTBOX_INSTALL_DIR:-${HOME}/.local/bin}"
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

if ! command -v cargo >/dev/null 2>&1; then
  if [[ -x "${HOME}/.cargo/bin/cargo" ]]; then
    export PATH="${HOME}/.cargo/bin:${PATH}"
  else
    echo "install-local.sh: cargo not found in PATH or ~/.cargo/bin" >&2
    exit 1
  fi
fi

echo "Building postbox release binary (CARGO_TARGET_DIR=${TARGET_DIR})..."
CARGO_TARGET_DIR="${TARGET_DIR}" cargo build --release --manifest-path "${REPO_ROOT}/Cargo.toml" -p postbox-cli

BUILT_BIN="${TARGET_DIR}/release/postbox"
if [[ ! -x "${BUILT_BIN}" ]]; then
  echo "install-local.sh: expected release binary not found at ${BUILT_BIN}" >&2
  exit 1
fi

mkdir -p "${INSTALL_DIR}"
TMP_BIN="${INSTALL_DIR}/.postbox.install.$$"
cp "${BUILT_BIN}" "${TMP_BIN}"
chmod 0755 "${TMP_BIN}"
mv -f "${TMP_BIN}" "${INSTALL_DIR}/postbox"

INSTALLED_BIN="${INSTALL_DIR}/postbox"
echo "Installed ${INSTALLED_BIN}"

VERSION_OUT="$("${INSTALLED_BIN}" --version)"
echo "Verified version: ${VERSION_OUT}"
"${INSTALLED_BIN}" --help >/dev/null
echo "Verified help output: ok"

if ! echo ":${PATH}:" | grep -q ":${INSTALL_DIR}:"; then
  echo ""
  echo "Add ${INSTALL_DIR} to your PATH:"
  echo "  export PATH=\"${INSTALL_DIR}:\$PATH\""
fi

cat <<EOF

Next steps to enable Postbox in your agent harness:

1. Pi package (zero-config client, 14 tools, and /inbox TUI):
   pi install "${REPO_ROOT}/pi"

2. Claude Code plugin (MCP server with automatic local hosting, /postbox command, and hooks):
   claude plugin marketplace add "${REPO_ROOT}"
   claude plugin install postbox@postbox

3. Antigravity CLI plugin (19 MCP orchestration tools, rules, and skill):
   agy plugin install "${REPO_ROOT}/plugins/antigravity"

4. Optional manual local daemon start (the Claude Code plugin starts this automatically):
   postbox token bootstrap
   postbox serve --local
EOF

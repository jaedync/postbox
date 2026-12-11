#!/usr/bin/env bash
# Run the Playwright WebKit UX Stability & Flow Gate against the Postbox Web PWA.
# Optional env vars:
#   PLAYWRIGHT_MODULE - path or package name for playwright-core (default: playwright-core)
#   WEBKIT_LAUNCHER   - path to custom headless WebKit wrapper if needed
#   UX_REPORT_OUT     - write JSON report to this path
#   UX_SHOTS_DIR      - save WebKit verification screenshots to this directory

set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$REPO_ROOT"

command -v node >/dev/null 2>&1 || { echo "verify-ux-webkit error: node is required" >&2; exit 1; }

exec node web/test/ux_stability_gate.mjs "$@"

# Repository Scripts

The `scripts/` folder holds installers, verification runners, formal-drift helpers, and asset builders.
Run these scripts from the repository root.

## Install and Verification Scripts

| Script | Purpose |
| :--- | :--- |
| `install.sh` | POSIX installer that downloads a GitHub release archive and checks `SHA256SUMS.txt`. |
| `install-local.sh` | Builds the local release binary with Cargo and installs it to `~/.local/bin/postbox`. |
| `verify-all.sh` | Full local verification suite (Clippy, Rust tests, formal drift, web, Pi, plugins, syntax, secret scan). |
| `verify-formal-auth.sh` | Checks `formal/auth-toctou` drift and optionally executes TLC checks and mutants. |
| `verify-ux-webkit.sh` | Runs WebKit Playwright UI and touch checks against a live local Postbox server. |
| `verify-chaos-sigkill.sh` | Stress-tests SQLite WAL durability under forced `SIGKILL` daemon restarts. |
| `check_docs_guide.py` | Standard-library Python CI gate verifying doc links, anchors, scopes, tool counts, API routes, versions, parity, and hygiene (`docs_guide_baseline.tsv`). |
| `test_check_docs_guide.py` | Unit test suite for `check_docs_guide.py` covering positive and planted-failure cases. |

## Asset and Preview Scripts

| Script | Purpose |
| :--- | :--- |
| `build-preview.mjs` | Generates static preview HTML snapshots from fixture data (`preview-fixtures.mjs`). |
| `build-preview.test.mjs` | Unit tests for the static preview builder. |
| `render-icons.py` | Renders PNG and ICO app icons from `web/icon.svg`. |

## See Also

- [Project Overview](../README.md)
- [Documentation Index](../docs/README.md)
- [Quickstart](../docs/QUICKSTART.md)
- [Formal Verification Records](../formal/README.md)

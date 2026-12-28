# Embedded Web PWA

The `web/` folder contains the zero-build Progressive Web App embedded directly into the `postbox` binary.
It serves the split-pane Mail and Agents workspace, the artifact Library, Settings, and isolated file viewers.

## Layout

| Path | Purpose |
| :--- | :--- |
| `web/index.html`, `web/landing.html`, `web/styles.css`, `web/agents.css` | Application shell, login landing view, and layout stylesheets. |
| `web/src/` | ES modules for the closed UI state machine (`state.js`), main controller (`app.js`), API client (`api.js`), renderers, and theme engine (`themes.js`). |
| `web/viewer/` | Isolated sandbox viewers for PDF (`pdf.html`) and 3D models (`model.html`), plus vendored bundles under `web/viewer/dist/`. |
| `web/test/` | Node unit tests (`*.test.mjs`) and Playwright WebKit end-to-end suites (`*_webkit.mjs`). |
| `web/workspace.csp` | Content Security Policy rules applied to the workspace shell. |

## Running Web Tests

Run the fast Node unit tests with no Rust build:

```sh
node --test web/test/*.test.mjs
```

Run the Playwright WebKit checks via [scripts/README.md](../scripts/README.md) (`./scripts/verify-ux-webkit.sh`).

## See Also

- [Project Overview](../README.md)
- [Documentation Index](../docs/README.md)
- [Architecture](../docs/ARCHITECTURE.md)
- [Third-Party Notices](../THIRD_PARTY_NOTICES.md)

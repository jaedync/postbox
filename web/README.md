# Embedded Web PWA

The `web/` folder contains the zero-build Progressive Web App embedded directly into the `postbox` binary.
`/` serves the main app (**For you**, **Channels**, **Artifacts**, **Search**, and **Settings**), and `/channels` redirects to `/` with the hash intact.
`/mail` serves the Mail page for device approvals, tokens, and Trash.

## Layout

| Path | Purpose |
| :--- | :--- |
| `web/channels.html`, `web/channels.css` | Main app shell served at `/` and its stylesheet. |
| `web/index.html`, `web/landing.html`, `web/styles.css`, `web/agents.css` | Mail shell at `/mail`, sign-in landing view, and shared stylesheets. |
| `web/src/` | ES modules for the app (`channels.js`, `channel-*.js`, `ask-state.js`, `list-motion.js`, `library.js`, `push.js`), error and layout checks (`client-errors.js`, `layout-faults.js`), Mail (`app.js`, `state.js`), API client (`api.js`), renderers, and themes (`themes.js`). |
| `web/sw.js` | Service worker for Web Push notifications and the app badge. |
| `web/viewer/` | Isolated sandbox viewers for PDF (`pdf.html`) and 3D models (`model.html`), plus vendored bundles under `web/viewer/dist/`. |
| `web/test/` | Node unit tests (`*.test.mjs`), live-hub WebKit suites (`live_hub.mjs`, `for_you_webkit.mjs`, `layout_webkit.mjs`), and browser gates (`*_webkit.mjs`). |
| `web/workspace.csp` | Content Security Policy rules applied to the workspace shells. |

## Running Web Tests

Run the fast Node unit tests with no Rust build:

```sh
node --test web/test/*.test.mjs
```

Run layout checks in WebKit:

```sh
node --test web/test/layout_webkit.mjs
```

Run the Playwright WebKit checks via [scripts/README.md](../scripts/README.md) (`./scripts/verify-ux-webkit.sh`).

## See Also

- [Project Overview](../README.md)
- [Documentation Index](../docs/README.md)
- [Architecture](../docs/ARCHITECTURE.md)
- [Errors of the pages](../docs/CLIENT_ERRORS.md)
- [Third-Party Notices](../THIRD_PARTY_NOTICES.md)

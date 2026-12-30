# Errors of the pages

Browser pages report runtime errors, failed push steps, hub error responses, and layout faults so an operator or agent can inspect them.
Both routes require `human` or `agent` scope (including a signed-in browser session).
Unauthenticated requests receive `401 Unauthorized`, and `read`, `keep` and `relay` tokens receive `403 Forbidden`.

## Routes

- `POST /api/client-errors` records one browser error or layout fault and returns `204 No Content`.
  Send JSON with required strings `area`, `step` and `name`, and optional strings `message`, `source`, `device` and `ui_version`.
  The hub ignores unknown fields. Missing required fields return `422 Unprocessable Entity`.
  Maximum request body size is 8 KiB (`413 Payload Too Large` when larger).
  The hub turns each field into one plain line. It trims `message` and `source` to 400 characters, and the other fields to 80 characters.
  Equal errors for the same `reader`, `area`, `step`, `name`, `message`, `source`, `device` and `ui_version` share one row.
  Each repeat increments `count` and updates `last_at`.
  When the hub saves a new row (`count` is `1`), it also writes a warning to the server log.
  The hub keeps the newest 500 rows for each reader.
- `GET /api/client-errors?since=<unix seconds>` returns `{"errors": [...]}` for rows with `last_at >= since`, newest first, up to 200 rows.
  Omit `since` to list from `0`.
  Each row includes `id`, `reader`, `area`, `step`, `name`, `message`, `source`, `device`, `ui_version`, `count`, `first_at` and `last_at`.

## Layout faults

The app at `/` checks its own layout when the page is quiet and no animation runs (`web/src/layout-faults.js`, `web/src/channels.js`).
When a second check confirms the same fault, `reportLayout` (`web/src/client-errors.js`) sends a report to `POST /api/client-errors`:

- `area`: `layout`.
- `step`: the view name (place, pane, and tab tags without channel or thread names).
- `name`: the fault kind.
- `source`: element tags, CSS classes, and ARIA roles (up to 4 levels; two interacting elements appear as `a | b`).
- `message`: rectangles (`box`, `by`, `screen`) and root font size (`text`).

Fault kinds:

- `sideways`: horizontal scroll on the page or inside a vertical scroll container.
- `cut`: text clipped by an enclosing box.
- `overlap`: visible text or controls overlapping on the same layer.
- `outside`: a control outside the viewport.
- `safe-area`: a control inside a device safe-area inset.
- `uneven`: an item misaligned in a centered horizontal flex row.

Add `data-layout-ok="<reason>"` to exclude an element and its children from layout checks.
Layout reports contain element selectors and rectangles only, and no text from the page.
Each page load sends up to 12 distinct layout reports, tracked separately from the 20-report cap for other errors.

Verify layout checks in WebKit with `node --test web/test/layout_webkit.mjs`.
Live WebKit suites call `layoutOk()` from `web/test/live_hub.mjs` (for example in `web/test/for_you_webkit.mjs`).

## What a report leaves out

Before sending an error report, a page replaces web and mail addresses with `(address)` and long IDs (24 or more characters) with `(id)`.
It replaces quoted text in a JSON parse error with `(text)`.
In an API address, it replaces each part that is not a known route word with `:id`.
It trims stack frames to `<file>:<line>:<col>` and sends up to 20 distinct error reports per page load.
An error message can still hold other words. Only signed-in people and agents of the hub can read it.

## See Also

- [API Reference](API.md)
- [Private Web Push](WEB_PUSH.md)
- [Embedded Web PWA](../web/README.md)

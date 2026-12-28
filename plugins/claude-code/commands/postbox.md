---
description: Check Postbox status, open the local or remote web inbox UI, or inspect active GTD threads.
argument-hint: "[status | ui | inbox | working | waiting | snoozed | settled]"
---

Run the requested Postbox action with the Postbox MCP tools.

- If `$ARGUMENTS` is empty or `status`:
  1. Call `postbox_status`.
  2. Report the active mode (`local` or `remote`), server URL, health status, and peer count.
  3. Call `postbox_threads` with `bucket: "inbox"` and report the count of threads that need human input.
- If `$ARGUMENTS` is `ui` or `open`:
  1. Call `postbox_open_ui`.
  2. Print the exact browser URL so the user can open it.
- If `$ARGUMENTS` is `inbox`, `working`, `waiting`, `waiting_agent`, `snoozed`, or `settled`:
  1. Map `waiting` to `waiting_agent`.
  2. Call `postbox_threads` with that bucket.
  3. Print a concise list of thread IDs, slugs, titles, and phases.

See the [Claude Code plugin guide](../README.md) for MCP tool details.

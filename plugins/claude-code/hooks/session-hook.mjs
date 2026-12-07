#!/usr/bin/env node
/**
 * Non-blocking Claude Code SessionStart / Stop hook for Postbox.
 * Never spawns a daemon, never blocks session lifecycle, and never logs credentials.
 */
import { checkHealthz, httpJsonRequest, loadSavedCredentials } from "../mcp/daemon.mjs";

const EVENT = process.argv[2] ?? "session-start";

function resolveConfiguredTarget() {
  const envUrl = (process.env.POSTBOX_URL || process.env.POSTBOX_SERVER || "").trim();
  const envToken = (process.env.POSTBOX_TOKEN || "").trim();
  const saved = loadSavedCredentials({ onWarning: () => {} });
  const serverUrl = (envUrl || saved?.server || "http://127.0.0.1:7740").replace(/\/+$/, "");
  const token = envToken || saved?.token || null;
  const mode = envUrl ? "remote" : saved?.server ? "configured" : "local-default";
  return { serverUrl, token, mode };
}

async function main() {
  const { serverUrl, token, mode } = resolveConfiguredTarget();
  const health = await checkHealthz(serverUrl, 800);
  if (!health.ok) {
    if (EVENT === "session-start") {
      const out = {
        hookSpecificOutput: {
          hookEventName: "SessionStart",
          additionalContext:
            "Postbox plugin ready. Call postbox_status or postbox_open_ui to connect or auto-start the local Postbox daemon.",
        },
      };
      process.stdout.write(`${JSON.stringify(out)}\n`);
    }
    return;
  }

  let inboxCount = 0;
  try {
    const resp = await httpJsonRequest({
      baseUrl: serverUrl,
      token,
      method: "GET",
      routePath: "/api/threads?phase=inbox",
      timeoutMs: 1_000,
    });
    if (Array.isArray(resp.data)) {
      inboxCount = resp.data.length;
    }
  } catch {
    // Non-blocking: ignore auth or network errors in lifecycle hooks.
  }

  if (EVENT === "session-start") {
    const out = {
      hookSpecificOutput: {
        hookEventName: "SessionStart",
        additionalContext: `Postbox online (${mode}) at ${serverUrl}. Human inbox threads: ${inboxCount}.`,
      },
    };
    process.stdout.write(`${JSON.stringify(out)}\n`);
  } else if (EVENT === "stop" && inboxCount > 0) {
    const out = {
      hookSpecificOutput: {
        hookEventName: "Stop",
        additionalContext: `Postbox note: ${inboxCount} thread(s) remain in the human inbox at ${serverUrl}.`,
      },
    };
    process.stdout.write(`${JSON.stringify(out)}\n`);
  }
}

main()
  .catch(() => {
    // Hooks must remain non-blocking and exit 0.
  })
  .finally(() => {
    process.exit(0);
  });

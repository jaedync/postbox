#!/usr/bin/env node
/**
 * Non-blocking Claude Code SessionStart / Stop hook for Postbox.
 * Never spawns a daemon, never blocks session lifecycle, and never logs credentials.
 */
import path from "node:path";
import { fileURLToPath } from "node:url";

import { checkHealthz, httpJsonRequest, loadSavedCredentials, serversMatch } from "../mcp/daemon.mjs";

const EVENT = process.argv[2] ?? "session-start";

function formatSanitizedError(err) {
  if (typeof err?.status === "number") return `HTTP ${err.status}`;
  if (typeof err?.code === "string" && err.code) return err.code;
  if (err instanceof Error && err.name) return err.name;
  return "unexpected_error";
}

export function resolveConfiguredTarget(env = process.env, opts = {}) {
  const envUrl = (env.POSTBOX_URL || env.POSTBOX_SERVER || "").trim();
  const envToken = (env.POSTBOX_TOKEN || "").trim();
  const saved = loadSavedCredentials({ env, homedir: opts.homedir, onWarning: () => {} });
  const serverUrl = (envUrl || saved?.server || "http://127.0.0.1:7740").replace(/\/+$/, "");
  const savedMatches =
    Boolean(saved?.token) && Boolean(saved?.server) && serversMatch(saved.server, serverUrl);
  const token = envToken || (savedMatches ? saved.token : null);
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
  } catch (err) {
    inboxCount = 0;
    if (process.env.POSTBOX_DEBUG === "1") {
      process.stderr.write(`[postbox-hook] inbox check skipped: ${formatSanitizedError(err)}\n`);
    }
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
    // systemMessage reaches the user only. additionalContext on Stop makes Claude continue, which loops.
    const out = {
      systemMessage: `Postbox note: ${inboxCount} thread(s) remain in the human inbox at ${serverUrl}.`,
    };
    process.stdout.write(`${JSON.stringify(out)}\n`);
  }
}

const isEntrypoint =
  typeof process.argv[1] === "string" &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isEntrypoint) {
  main()
    .catch((err) => {
      process.stderr.write(`[postbox-hook] ${EVENT} hook failed: ${formatSanitizedError(err)}\n`);
    })
    .finally(() => {
      process.exit(0);
    });
}

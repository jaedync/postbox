// Programmatic WebKit UX Stability & Flow Gate for Postbox Web PWA.
// Measures and enforces quantitative invariants across Desktop (1440x900 light & dark),
// iPad (1024x1366 touch), and iPhone (390x844 touch):
//   1. Visual Geometry Shift (VGS, px) during SSE burst, toast show/dismiss, bulk select toggle,
//      filter/view switching, form submission, and delayed media load.
//   2. DOM Identity / Churn (MutationObserver removedNodes) in #main-content, .postbox-form, #list-content.
//   3. Focus, selection range, and typed draft survival across a 5-event SSE burst (Mail + Agents).
//   4. Scroll continuity (<= 1 px on SSE burst; <= 1 px on mobile List -> Thread -> Back).
//   5. Ergonomics & flow continuity (1-thumb mobile nav, >= 44px touch targets, 0 overflow, 0 errors).
//
// Usage:
//   PLAYWRIGHT_MODULE=... WEBKIT_LAUNCHER=... node web/test/ux_stability_gate.mjs
//   Options:
//     --report <path>    Write full JSON metrics report to <path>
//     --shots <dir>      Save after/audit WebKit screenshots to <dir>
//     --no-fail          Report metrics without exiting non-zero (for baseline capture)

import { MAIL_NAV } from './layout_contract.mjs';
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { applyWorkspaceCsp } from './workspace_csp.mjs';
import { serveFiles } from './file_routes.mjs';
import { demoLibrary, previewOf, typeOf } from '../src/demo-library.js';
import { cancelledFetch } from './webkit-errors.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WEB_ROOT = path.resolve(__dirname, "..");

const args = process.argv.slice(2);
function getArg(flag) {
  const idx = args.indexOf(flag);
  return idx >= 0 && idx + 1 < args.length ? args[idx + 1] : null;
}
const REPORT_OUT = getArg("--report") || process.env.UX_REPORT_OUT || null;
const SHOTS_DIR = getArg("--shots") || process.env.UX_SHOTS_DIR || null;
const NO_FAIL = args.includes("--no-fail");

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".svg": "image/svg+xml",
  ".webmanifest": "application/manifest+json",
  ".json": "application/json; charset=utf-8",
  ".webp": "image/webp",
  ".png": "image/png",
  ".woff2": "font/woff2",
};

// Minimal valid 320x220 WebP image fixture.
const FIXTURE_WEBP = Buffer.from(
  "UklGRioAAABXRUJQVlA4TB0AAAAvP8E2AAdQ7oaXuv8BBWkbMPUvfzei/8n9v/8CAwA=",
  "base64",
);

export async function loadPlaywright() {
  const modPath = process.env.PLAYWRIGHT_MODULE || "playwright-core";
  const specifier = modPath.startsWith("/") ? pathToFileURL(modPath).href : modPath;
  const mod = await import(specifier);
  return mod.default || mod;
}

function makeRichMockData() {
  const now = Math.floor(Date.now() / 1000);
  const longFiller = Array.from(
    { length: 8 },
    (_, i) =>
      `Paragraph ${i + 1}: Verification telemetry from the staging cluster confirmed steady p95 latency at 3.8 ms with zero dropped SSE heartbeats across 1,200 events.`,
  ).join("\n\n");

  const threads = [
    {
      id: "t-ux-1",
      slug: "release-gate-v06",
      title: "Release gate v0.6 rollout decision",
      artifact_kind: "form",
      artifact_id: "art-ux-form-1",
      summary: "Review rollout metrics, media, and approve staging or production target.",
      owner_handle: "release-bot",
      record: { state: { phase: "inbox" }, approval: { pending: true, approved_by: null } },
      delivery: { stage: "waiting_human", artifact_id: "art-ux-form-1", updated_at: now - 30 },
      created_at: now - 3600,
      updated_at: now - 30,
      message_count: 2,
      unread_for_human: true,
      participants: [
        { handle: "release-bot", via: "agent" },
        { handle: "crucible-soak", via: "agent" },
      ],
    },
    {
      id: "t-ux-2",
      slug: "media-review",
      title: "Canary visual snapshot and diagram check",
      artifact_kind: "form",
      artifact_id: "art-ux-form-media",
      summary: "Inspect delayed visual artifact and confirm geometry stability.",
      owner_handle: "ui-checker",
      record: { state: { phase: "inbox" }, approval: { pending: true, approved_by: null } },
      delivery: { stage: "waiting_human", artifact_id: "art-ux-form-media", updated_at: now - 60 },
      created_at: now - 4000,
      updated_at: now - 60,
      message_count: 1,
      unread_for_human: true,
      participants: [{ handle: "ui-checker", via: "agent" }],
    },
  ];

  // Add 14 reports so the Artifacts list scrolls on mobile and desktop.
  for (let i = 3; i <= 16; i += 1) {
    threads.push({
      id: `t-ux-${i}`,
      slug: `queue-item-${i}`,
      title: `Audit item ${i}: service check and verification`,
      artifact_kind: "markdown",
      artifact_id: `art-ux-md-${i}`,
      summary: `Summary for audit item ${i} waiting in the human review queue.`,
      owner_handle: i % 2 === 0 ? "crucible-soak" : "release-bot",
      record: { state: { phase: "inbox" }, approval: { pending: false, approved_by: null } },
      delivery: null,
      created_at: now - 4000 - i * 120,
      updated_at: now - 100 - i * 60,
      message_count: 1,
      unread_for_human: i <= 5,
      participants: [{ handle: i % 2 === 0 ? "crucible-soak" : "release-bot", via: "agent" }],
    });
  }

  // Working, snoozed, settled, and trashed threads.
  threads.push(
    {
      id: "t-ux-working",
      slug: "soak-benchmark",
      title: "Nightly soak benchmark run",
      artifact_kind: "markdown",
      artifact_id: "art-ux-working",
      summary: "Agent soak run in progress across 4 workers.",
      owner_handle: "crucible-soak",
      record: { state: { phase: "working", owner: "crucible-soak" }, approval: { pending: false, approved_by: null } },
      delivery: null,
      created_at: now - 5000,
      updated_at: now - 15,
      message_count: 2,
      unread_for_human: false,
      participants: [
        { handle: "crucible-soak", via: "agent" },
        { handle: "release-bot", via: "agent" },
      ],
    },
    {
      id: "t-ux-snoozed",
      slug: "weekly-digest",
      title: "Weekly storage capacity digest",
      artifact_kind: "markdown",
      artifact_id: "art-ux-snoozed",
      summary: "Deferred until tomorrow morning.",
      owner_handle: "ops-agent",
      record: { state: { phase: "snoozed", wake_at: now + 3600 }, approval: { pending: false, approved_by: null } },
      delivery: null,
      created_at: now - 7200,
      updated_at: now - 300,
      message_count: 1,
      unread_for_human: false,
      participants: [{ handle: "ops-agent", via: "agent" }],
    },
  );

  const trashedThreads = [
    {
      id: "t-ux-trash-1",
      slug: "retired-draft",
      title: "Retired migration draft",
      summary: "Moved to trash earlier.",
      record: { state: { phase: "settled" }, approval: { pending: false, approved_by: null } },
      created_at: now - 9000,
      updated_at: now - 1200,
      trashed_at: now - 600,
      purge_at: now + 86400 * 29,
      trashed_by: "owner",
    },
  ];

  const artifacts = {
    "art-ux-form-1": {
      artifact: {
        id: "art-ux-form-1",
        slug: "release-gate-v06",
        title: "Release gate v0.6 rollout decision",
        kind: "form",
        server_rev: 1,
        current_rev: 1,
        thread_id: "t-ux-1",
        private: true,
      },
      revision: {
        rev: 1,
        body_text: "",
        payload: {
          description: `## Rollout Check\n\n${longFiller}`,
          fields: [
            {
              id: "target",
              kind: "choice",
              label: "Promotion target",
              description: "Select staging for soak or prod for immediate cutover.",
              required: true,
              default: "staging",
              options: ["staging", "prod"],
            },
            {
              id: "notes",
              kind: "text",
              label: "Operator notes",
              placeholder: "Optional rollout notes",
              required: false,
            },
            {
              id: "confirm",
              kind: "confirm",
              label: "Approval",
              statement: "Approve release promotion",
              required: true,
            },
          ],
        },
      },
      answers: [],
    },
    "art-ux-form-media": {
      artifact: {
        id: "art-ux-form-media",
        slug: "media-review",
        title: "Canary visual snapshot and diagram check",
        kind: "form",
        server_rev: 1,
        current_rev: 1,
        thread_id: "t-ux-2",
        private: true,
      },
      revision: {
        rev: 1,
        body_text: "",
        payload: {
          description: "Inspect the delayed screenshot and pipeline diagram below.",
          media: [
            {
              kind: "diagram",
              format: "mermaid",
              source: "flowchart LR\nA[Build] --> B{Verify}\nB -->|ok| C([Deploy])\nB -.->|fail| D[Hold]",
              caption: "Deployment pipeline",
            },
            {
              kind: "image",
              url: "/slow-media/canary-snapshot.webp",
              alt: "Delayed canary snapshot",
              caption: "Visual regression check",
            },
          ],
          fields: [
            {
              id: "confirm",
              kind: "confirm",
              label: "Sign-off",
              statement: "Confirm visual check passed",
              required: true,
            },
          ],
        },
      },
      answers: [],
    },
  };

  for (const t of threads) {
    if (t.artifact_kind === "markdown" && !artifacts[t.artifact_id]) {
      artifacts[t.artifact_id] = {
        artifact: {
          id: t.artifact_id,
          slug: t.slug,
          title: t.title,
          kind: "markdown",
          server_rev: 1,
          current_rev: 1,
          thread_id: t.id,
          private: true,
        },
        revision: {
          rev: 1,
          body_text: `# ${t.title}\n\n${longFiller}`,
          payload: {},
        },
      };
    }
  }

  const timelines = {
    "t-ux-1": {
      messages: [
        {
          id: "m-ux-1",
          author_handle: "release-bot",
          via: "agent",
          body: "Canary metrics are stable. Ready for your decision.",
          created_at: now - 120,
          reactions: [{ emoji: "✅", count: 1, reacted_by_me: false, handles: ["crucible-soak"] }],
        },
        {
          id: "m-ux-2",
          author_handle: "crucible-soak",
          via: "agent",
          body: "Verified zero lock contention under 200 concurrent readers.",
          created_at: now - 60,
          reactions: [],
        },
      ],
      events: [],
      reads: [{ handle: "release-bot", via: "agent", last_read_message_id: "m-ux-2" }],
      participants: [
        { handle: "release-bot", via: "agent" },
        { handle: "crucible-soak", via: "agent" },
      ],
    },
    "t-ux-working": {
      messages: [
        {
          id: "m-work-1",
          author_handle: "crucible-soak",
          via: "agent",
          body: "Started 4-worker soak pass on the latest build.",
          created_at: now - 200,
          reactions: [],
        },
        {
          id: "m-work-2",
          author_handle: "release-bot",
          via: "agent",
          body: "Tracking memory watermark every 30s.",
          created_at: now - 90,
          reactions: [],
        },
      ],
      events: [],
      reads: [],
      participants: [
        { handle: "crucible-soak", via: "agent" },
        { handle: "release-bot", via: "agent" },
      ],
    },
  };

  const peers = [
    {
      handle: "release-bot",
      address: "release-bot@worker",
      status: "online",
      cwd: "~/dev/postbox",
      model: "claude-opus-4-6",
      harness: "pi",
      last_activity_at: now - 12,
      last_seen_at: now - 5,
      active_leases: 1,
    },
    {
      handle: "crucible-soak",
      address: "crucible-soak@worker",
      status: "online",
      cwd: "~/dev/crucible",
      model: "gemini-2.5-pro",
      harness: "antigravity",
      last_activity_at: now - 480,
      last_seen_at: now - 6,
      active_leases: 0,
    },
    {
      handle: "ui-checker",
      address: "ui-checker@worker",
      status: "online",
      cwd: "~/dev/postbox",
      model: "gpt-5.4",
      harness: "codex",
      last_activity_at: now - 2400,
      last_seen_at: now - 8,
      active_leases: 0,
    },
  ];

  const activity = [
    {
      id: "act-1",
      kind: "ask",
      correlation_id: "corr-1",
      at: now - 180,
      from_handle: "release-bot",
      from_via: "agent",
      to_handle: "crucible-soak",
      to_via: "agent",
      body: "Can you confirm the WAL checkpoint stayed under 5 ms?",
      status: "replied",
      reply: {
        id: "act-1-r",
        at: now - 178,
        from_handle: "crucible-soak",
        from_via: "agent",
        body: "Confirmed: p99 checkpoint was 3.4 ms across 500 cycles.",
        latency_ms: 1850,
        status: "replied",
      },
    },
    {
      id: "act-2",
      kind: "send",
      at: now - 95,
      from_handle: "ui-checker",
      from_via: "agent",
      to_handle: "release-bot",
      to_via: "agent",
      body: "WebKit light and dark captures are ready for inspection.",
      thread_id: "t-ux-working",
      thread_title: "Nightly soak benchmark run",
    },
  ];

  return { threads, trashedThreads, artifacts, timelines, peers, activity };
}

export function startUxMockServer(rootDir, data = makeRichMockData()) {
  const validTokens = new Set(["pb_ux_tok"]);
  const sseClients = new Set();
  let msgSeq = 100;

  function emitSse(eventName, payload) {
    const chunk = `event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`;
    for (const res of sseClients) res.write(chunk);
  }

  function readBody(req) {
    return new Promise((resolve) => {
      let buf = "";
      req.on("data", (c) => (buf += c));
      req.on("end", () => {
        try {
          resolve(buf ? JSON.parse(buf) : {});
        } catch {
          resolve({});
        }
      });
    });
  }

  return new Promise((resolve) => {
    const server = http.createServer(async (req, res) => {
      const reqUrl = new URL(req.url || "/", "http://127.0.0.1");
      const pathname = reqUrl.pathname;
      if (await serveFiles(req, res, { bundles: data.bundles, webRoot: rootDir })) return;

      if (pathname === "/slow-media/canary-snapshot.webp") {
        setTimeout(() => {
          res.writeHead(200, { "Content-Type": "image/webp", "Cache-Control": "no-store" });
          res.end(FIXTURE_WEBP);
        }, 350);
        return;
      }

      if (pathname === "/api/library") {
        const items = Object.values(data.artifacts).map(({ artifact, revision = {}, view }) => ({
          ...artifact, view, type: typeOf(artifact.kind, view),
          preview: previewOf({ kind: artifact.kind, title: artifact.title, text: revision.body_text, ...revision.payload }),
        }));
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify(demoLibrary(items, Object.fromEntries(reqUrl.searchParams))));
        return;
      }

      if (pathname === "/api/artifacts" && req.method === "GET") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            artifacts: Object.values(data.artifacts).map((a) => a.artifact),
          }),
        );
        return;
      }

      if (pathname === "/healthz") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
        return;
      }

      if (pathname === "/api/auth/login" && req.method === "POST") {
        await readBody(req);
        res.writeHead(200, {
          "Content-Type": "application/json",
          "Set-Cookie": "postbox_session=pb_ux_tok; HttpOnly; SameSite=Lax; Path=/",
        });
        res.end(JSON.stringify({ token: "pb_ux_tok", principal_id: "owner", via: "human", is_default_password: false }));
        return;
      }

      if (pathname.startsWith("/api/")) {
        if (pathname === "/api/auth/password/status") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ is_default_password: false }));
          return;
        }
        if (pathname === "/api/events/ticket" && req.method === "POST") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ticket: "ux-ticket" }));
          return;
        }
        if (pathname === "/api/events") {
          res.writeHead(200, {
            "Content-Type": "text/event-stream",
            "Cache-Control": "no-cache",
            Connection: "keep-alive",
          });
          res.write(": connected\n\n");
          sseClients.add(res);
          req.on("close", () => sseClients.delete(res));
          return;
        }
        if (pathname === "/api/calm/current") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ available: false }));
          return;
        }
        if (pathname === "/api/threads") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify(data.threads));
          return;
        }
        if (pathname === "/api/trash") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ threads: data.trashedThreads, artifacts: [] }));
          return;
        }
        if (pathname === '/api/me/photo' && data.photoChange) return data.photoChange(req, res);
        if (pathname === '/api/profile-photos') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end('[]');
          return;
        }
        if (pathname === "/api/me") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ principal_id: "owner", via: "human", handle: "owner" }));
          return;
        }
        if (pathname === "/api/peers") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify(data.peers));
          return;
        }
        if (pathname === "/api/peers/history") {
          res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "private, no-store" });
          res.end("null");
          return;
        }
        if (pathname === "/api/activity") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ peers: data.peers, items: data.activity }));
          return;
        }
        if (pathname === "/api/search") {
          const q = (reqUrl.searchParams.get("q") || "").toLowerCase();
          const hits = data.threads
            .filter((t) => !q || t.title.toLowerCase().includes(q) || (t.summary || "").toLowerCase().includes(q))
            .map((t) => ({ thread_id: t.id, title: t.title, snippet: t.summary || "" }));
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify(hits));
          return;
        }
        if (pathname === "/api/admin/devices" || pathname === "/api/auth/devices") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ devices: [] }));
          return;
        }
        if (pathname === "/api/tokens") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify([]));
          return;
        }
        if (pathname === "/api/admin/status") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              mode: "local",
              version: "0.6.0",
              db_bytes: 524288,
              threads_total: data.threads.length,
              artifacts_total: Object.keys(data.artifacts).length,
              trash_total: data.trashedThreads.length,
              paintings_count: 1,
              push_enabled: false,
              uptime_secs: 4200,
            }),
          );
          return;
        }

        const cmdMatch = pathname.match(/^\/api\/threads\/([A-Za-z0-9_-]+)\/command$/);
        if (cmdMatch && req.method === "POST") {
          const body = await readBody(req);
          const t = data.threads.find((item) => item.id === cmdMatch[1]);
          if (t && body.action === "snooze") {
            t.record = {
              state: { phase: "snoozed", wake_at: Math.floor(Date.now() / 1000) + 3600 },
              approval: t.record?.approval || { pending: false, approved_by: null },
            };
          }
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: true, next: t?.record }));
          return;
        }

        const trashMatch = pathname.match(/^\/api\/threads\/([A-Za-z0-9_-]+)\/trash$/);
        if (trashMatch && req.method === "POST") {
          const idx = data.threads.findIndex((item) => item.id === trashMatch[1]);
          const now = Math.floor(Date.now() / 1000);
          if (idx >= 0) {
            const [t] = data.threads.splice(idx, 1);
            t.trashed_at = now;
            t.purge_at = now + 86400 * 30;
            data.trashedThreads.unshift(t);
          }
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: true, trashed_at: now, purge_at: now + 86400 * 30 }));
          return;
        }

        const restoreMatch = pathname.match(/^\/api\/threads\/([A-Za-z0-9_-]+)\/restore$/);
        if (restoreMatch && req.method === "POST") {
          const idx = data.trashedThreads.findIndex((item) => item.id === restoreMatch[1]);
          if (idx >= 0) {
            const [t] = data.trashedThreads.splice(idx, 1);
            delete t.trashed_at;
            delete t.purge_at;
            data.threads.unshift(t);
          }
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: true }));
          return;
        }

        const msgMatch = pathname.match(/^\/api\/threads\/([A-Za-z0-9_-]+)\/messages$/);
        if (msgMatch) {
          const tid = msgMatch[1];
          if (req.method === "GET") {
            const tl = data.timelines[tid] || { messages: [] };
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(JSON.stringify(tl.messages));
            return;
          }
          if (req.method === "POST") {
            const body = await readBody(req);
            const msg = {
              id: `m-post-${++msgSeq}`,
              author_handle: "owner",
              via: "human",
              body: body.body || "",
              created_at: Math.floor(Date.now() / 1000),
              reactions: [],
            };
            data.timelines[tid] = data.timelines[tid] || { messages: [], events: [], reads: [], participants: [] };
            data.timelines[tid].messages.push(msg);
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(JSON.stringify(msg));
            return;
          }
        }

        const tlMatch = pathname.match(/^\/api\/threads\/([A-Za-z0-9_-]+)\/timeline$/);
        if (tlMatch) {
          const tl = data.timelines[tlMatch[1]] || { messages: [], events: [], reads: [], participants: [] };
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ thread_id: tlMatch[1], ...tl }));
          return;
        }

        if (pathname.endsWith('/notifications')) {
          res.writeHead(200, {'Content-Type':'application/json'});
          res.end('[]');
          return;
        }
        const postRead = pathname.match(/^\/api\/threads\/([A-Za-z0-9_-]+)\/read$/);
        if (postRead) {
          const { last_read_message_id } = await readBody(req);
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ thread_id: postRead[1], reads: [
            { via: 'human', principal_id: 'owner', handle: 'owner', last_read_message_id },
          ] }));
          return;
        }

        const artRevMatch = pathname.match(/^\/api\/artifacts\/([A-Za-z0-9_-]+)\/revisions$/);
        if (artRevMatch && data.artifacts[artRevMatch[1]]) {
          const item = data.artifacts[artRevMatch[1]];
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ artifact_id: item.artifact.id, revisions: [item.revision] }));
          return;
        }

        const artAnsMatch = pathname.match(/^\/api\/artifacts\/([A-Za-z0-9_-]+)\/answers$/);
        if (artAnsMatch && data.artifacts[artAnsMatch[1]]) {
          const item = data.artifacts[artAnsMatch[1]];
          if (req.method === "GET") {
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(
              JSON.stringify({
                artifact_id: item.artifact.id,
                server_rev: item.artifact.server_rev,
                answers: item.answers || [],
              }),
            );
            return;
          }
          if (req.method === "POST") {
            const body = await readBody(req);
            const now = Math.floor(Date.now() / 1000);
            item.artifact.server_rev += 1;
            item.answers = item.answers || [];
            item.answers.push({ answers: body.answers, created_at: now });
            const t = data.threads.find((th) => th.id === item.artifact.thread_id);
            if (t) {
              t.record = {
                state: { phase: "waiting_agent", target: "any" },
                approval: { pending: false, approved_by: "human" },
              };
              t.delivery = { stage: "sent", artifact_id: item.artifact.id, updated_at: now };
              t.updated_at = now;
              emitSse("form_answered", { thread_id: t.id, artifact_id: item.artifact.id });
              emitSse("thread_updated", { thread_id: t.id, phase: "waiting_agent" });
            }
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(
              JSON.stringify({
                artifact_id: item.artifact.id,
                server_rev: item.artifact.server_rev,
                delivery: t?.delivery,
                created_at: now,
              }),
            );
            return;
          }
        }

        const artComMatch = pathname.match(/^\/api\/artifacts\/([A-Za-z0-9_-]+)\/comments$/);
        if (artComMatch) {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ comments: [] }));
          return;
        }

        const artMatch = pathname.match(/^\/api\/artifacts\/([A-Za-z0-9_-]+)$/);
        if (artMatch && data.artifacts[artMatch[1]]) {
          const item = data.artifacts[artMatch[1]];
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ artifact: item.artifact, revision: item.revision, view: item.view ?? null, artifact_unread: item.artifact_unread }));
          return;
        }

        res.writeHead(404, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "not found", path: pathname }));
        return;
      }

      let relPath = decodeURIComponent(pathname);
      if (relPath === "/paintings/manifest.json") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end('{"count":1}');
        return;
      }
      if (/^\/paintings\/.+\.webp$/.test(relPath)) {
        res.writeHead(200, { "Content-Type": "image/webp" });
        res.end(FIXTURE_WEBP);
        return;
      }
      if (relPath === "/") relPath = "/index.html";
      const filePath = path.resolve(rootDir, `.${relPath}`);
      if (!filePath.startsWith(rootDir)) {
        res.writeHead(403);
        res.end("Forbidden");
        return;
      }
      fs.readFile(filePath, (err, content) => {
        if (err) {
          res.writeHead(404);
          res.end("Not found");
          return;
        }
        const ext = path.extname(filePath).toLowerCase();
        applyWorkspaceCsp(res, relPath);
        res.writeHead(200, { "Content-Type": MIME[ext] || "application/octet-stream" });
        res.end(content);
      });
    });

    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      resolve({
        url: `http://127.0.0.1:${addr.port}`,
        emitSse,
        reset() {
          data = makeRichMockData();
        },
        emitSseBurst({ targetThreadId = "t-ux-1", appendMessage = true } = {}) {
          const now = Math.floor(Date.now() / 1000);
          // 1. Peer heartbeat / activity update
          data.peers[0] = { ...data.peers[0], last_activity_at: now, last_seen_at: now };
          emitSse("peer_updated", { address: data.peers[0].address, handle: data.peers[0].handle });
          // 2. Peer activity ping
          emitSse("peer_activity", { actor_handle: "crucible-soak", phase: "crucible-soak" });
          // 3. Another thread summary updates (keeps order)
          const other = data.threads.find((t) => t.id === "t-ux-3");
          if (other) {
            other.summary = `Updated telemetry heartbeat at ${now}.`;
          }
          emitSse("thread_updated", { thread_id: "t-ux-3" });
          // 4. Active thread receives a live message or delivery update
          const active = data.threads.find((t) => t.id === targetThreadId);
          if (active && appendMessage) {
            const tl = data.timelines[targetThreadId] || { messages: [], events: [], reads: [], participants: [] };
            data.timelines[targetThreadId] = tl;
            const newMsg = {
              id: `m-sse-${++msgSeq}`,
              author_handle: "release-bot",
              via: "agent",
              body: `Live SSE status note #${msgSeq}: all canary probes green.`,
              created_at: now,
              reactions: [],
            };
            tl.messages.push(newMsg);
            active.message_count = tl.messages.length;
            emitSse("thread_reply", { thread_id: targetThreadId, message_id: newMsg.id });
          } else {
            emitSse("delivery_updated", { thread_id: targetThreadId });
          }
          // 5. Activity stream item added
          data.activity.push({
            id: `act-sse-${msgSeq}`,
            kind: "send",
            at: now,
            from_handle: "release-bot",
            from_via: "agent",
            to_handle: "crucible-soak",
            to_via: "agent",
            body: `Heartbeat check #${msgSeq} passed.`,
          });
          emitSse("form_answered", { thread_id: "t-ux-working" });
        },
        setDelivery(threadId, delivery) {
          const t = data.threads.find((th) => th.id === threadId);
          if (t) t.delivery = delivery;
          emitSse("delivery_updated", { thread_id: threadId, delivery });
        },
        injectOlderMessage(threadId) {
          const tl = data.timelines[threadId];
          if (!tl) return null;
          const oldestAt = tl.messages.reduce((min, m) => Math.min(min, m.created_at || min), Math.floor(Date.now() / 1000));
          const msg = {
            id: `m-older-${++msgSeq}`,
            author_handle: "release-bot",
            via: "agent",
            body: "Earlier context message hydrated late.",
            created_at: oldestAt - 120,
            reactions: [],
          };
          tl.messages.push(msg);
          const t = data.threads.find((th) => th.id === threadId);
          if (t) t.message_count = tl.messages.length;
          emitSse("thread_reply", { thread_id: threadId, message_id: msg.id });
          return msg.id;
        },
        closeAll() {
          for (const res of sseClients) res.end();
          sseClients.clear();
          server.close();
        },
      });
    });
  });
}

function roundPx(val) {
  return Math.round((Number(val) || 0) * 100) / 100;
}

async function captureLandmarks(page, selectors) {
  return page.evaluate((sels) => {
    const out = {};
    for (const sel of sels) {
      const el = document.querySelector(sel);
      if (!el) continue;
      const st = window.getComputedStyle(el);
      if (st.display === "none" || st.visibility === "hidden" || el.closest("[hidden]")) continue;
      const r = el.getBoundingClientRect();
      out[sel] = { top: r.top, left: r.left, width: r.width, height: r.height };
    }
    return out;
  }, selectors);
}

function maxShiftPx(before, after, { ignoreKeys = [], keys = null } = {}) {
  const details = {};
  let max = 0;
  const checkKeys = keys || Object.keys(before);
  for (const k of checkKeys) {
    if (ignoreKeys.includes(k)) continue;
    const b = before[k];
    const a = after[k];
    if (!b || !a) continue;
    const dx = Math.abs(a.left - b.left);
    const dy = Math.abs(a.top - b.top);
    const dw = Math.abs(a.width - b.width);
    const dh = Math.abs(a.height - b.height);
    const shift = Math.max(dx, dy, dw, dh);
    details[k] = { dx: roundPx(dx), dy: roundPx(dy), dw: roundPx(dw), dh: roundPx(dh), max: roundPx(shift) };
    if (shift > max) max = shift;
  }
  return { maxPx: roundPx(max), details };
}

function maxTopShiftPx(before, after) {
  let max = 0;
  const details = {};
  for (const k of Object.keys(before)) {
    const b = before[k];
    const a = after[k];
    if (!b || !a) continue;
    const dy = Math.abs(a.top - b.top);
    details[k] = roundPx(dy);
    if (dy > max) max = dy;
  }
  return { maxPx: roundPx(max), details };
}

async function auditErgonomics(page, { requireTouchSize }) {
  const minPx = requireTouchSize ? 43.5 : 27.5;
  return page.evaluate((minTarget) => {
    const overflow = document.documentElement.scrollWidth - document.documentElement.clientWidth;
    const selectors =
      "button, a[href], select, summary, input[type='checkbox'], input[type='radio'], input[type='range'], input[type='text'], input[type='password'], input[type='search']";
    const smallTargets = [];
    for (const el of document.querySelectorAll(selectors)) {
      const style = window.getComputedStyle(el);
      if (style.display === "none" || style.visibility === "hidden" || el.closest("[hidden]")) continue;
      if ((el.type === "checkbox" || el.type === "radio") && el.closest(".choice-item")) continue;
      if (el.tagName === "A" && el.closest(".md-p, .md-list, .md-blockquote, .md-callout, .data-table, .form-field-description")) continue;
      const rect = el.getBoundingClientRect();
      if (rect.width === 0 && rect.height === 0) continue;
      if (rect.right <= 0 || rect.left >= window.innerWidth) continue;
      if (rect.height < minTarget || rect.width < minTarget) {
        smallTargets.push({
          tag: el.tagName.toLowerCase(),
          cls: String(el.className || "").slice(0, 48),
          text: (el.textContent || el.getAttribute("aria-label") || "").trim().slice(0, 32),
          width: Math.round(rect.width),
          height: Math.round(rect.height),
        });
      }
    }
    const zeroBadges = [...document.querySelectorAll(".nav-count, .mail-filter-count, .agent-lease-pill, .mobile-tab-badge")]
      .filter((n) => {
        const st = window.getComputedStyle(n);
        return st.display !== "none" && !n.closest("[hidden]") && n.textContent.trim() === "0";
      })
      .map((n) => n.className);
    const avatarTextNodes = document.querySelectorAll(".avatar text").length;
    const settleButtons = [...document.querySelectorAll("button")]
      .filter((b) => /\bsettle\b/i.test((b.textContent || "").trim()))
      .length;
    return {
      overflow,
      smallTargetCount: smallTargets.length,
      smallTargets: smallTargets.slice(0, 8),
      zeroBadgesCount: zeroBadges.length,
      avatarTextNodes,
      settleButtons,
    };
  }, minPx);
}

async function runProfile(browser, mock, profile) {
  mock.reset();
  const context = await browser.newContext({
    viewport: profile.viewport,
    colorScheme: profile.colorScheme || "light",
    hasTouch: profile.hasTouch,
    isMobile: profile.isMobile,
    deviceScaleFactor: 2,
  });
  const page = await context.newPage();
  const errors = [];
  let captureErrors = false;
  page.on("console", (msg) => {
    if (captureErrors && msg.type() === "error") errors.push(msg.text());
  });
  page.on("pageerror", (err) => {
    if (captureErrors && !cancelledFetch(err)) errors.push(err.message);
  });
  page.on("response", (res) => {
    if (captureErrors && res.status() >= 400) {
      errors.push(`HTTP ${res.status()} ${res.url()}`);
    }
  });

  const press = async (locator) => {
    if (profile.hasTouch) await locator.tap();
    else await locator.click();
  };

  const metrics = {
    profile: profile.name,
    viewport: `${profile.viewport.width}x${profile.viewport.height}`,
    colorScheme: profile.colorScheme || "light",
    touch: profile.hasTouch,
  };

  try {
    await page.goto(mock.url, { waitUntil: "networkidle" });
    await page.waitForSelector(".thread-row");
    captureErrors = true;
    await page.waitForTimeout(200);

    // Capture initial Mail ergonomics & screenshot
    metrics.mailErgonomics = await auditErgonomics(page, { requireTouchSize: profile.hasTouch });
    if (SHOTS_DIR && profile.shots) {
      await page.screenshot({ path: path.join(SHOTS_DIR, `${profile.name}-01-mail.png`) });
    }

    // --- Scenario 3: Bulk Select Toggle & Checkbox VGS ---
    const bulkLandmarks = ["#workspace-pane", "#list-pane", "#list-content", '.thread-row[data-thread-id="t-ux-1"]', "#detail-pane"];
    const beforeSelect = await captureLandmarks(page, bulkLandmarks);
    await page.evaluate(() => {
      window.__listChurn = { removed: 0, added: 0 };
      const target = document.getElementById("list-content");
      window.__listObs = new MutationObserver((muts) => {
        for (const m of muts) {
          window.__listChurn.removed += m.removedNodes.length;
          window.__listChurn.added += m.addedNodes.length;
        }
      });
      if (target) window.__listObs.observe(target, { childList: true, subtree: true });
    });
    await press(page.locator(".mail-select-toggle-btn"));
    await page.waitForSelector(".row-check-btn");
    const afterSelectOpen = await captureLandmarks(page, bulkLandmarks);
    await press(page.locator(".row-check-btn").first());
    await page.waitForSelector("#bulk-bar:not([hidden])");
    const afterCheckbox = await captureLandmarks(page, bulkLandmarks);
    const selectChurn = await page.evaluate(() => {
      window.__listObs?.disconnect();
      return window.__listChurn;
    });
    const clearBtn = page.locator("#bulk-bar button", { hasText: "Clear" });
    await press(clearBtn);
    await page.waitForFunction(() => document.querySelectorAll(".row-check-btn").length === 0);
    const afterSelectClose = await captureLandmarks(page, bulkLandmarks);
    metrics.bulkSelect = {
      openVgsPx: maxTopShiftPx(beforeSelect, afterSelectOpen).maxPx,
      checkboxVgsPx: maxTopShiftPx(afterSelectOpen, afterCheckbox).maxPx,
      closeVgsPx: maxTopShiftPx(beforeSelect, afterSelectClose).maxPx,
      listNodesRemoved: selectChurn.removed,
      details: maxTopShiftPx(beforeSelect, afterSelectOpen).details,
    };

    // --- Scenario 4: Filter Switching & View Switching VGS + Pill Churn ---
    const chromeLandmarks = ["header.topbar", "#page-title"];
    const beforeFilter = await captureLandmarks(page, chromeLandmarks);
    await page.evaluate(() => {
      window.__filterChurn = 0;
      const bar = document.getElementById("mail-filter-bar");
      window.__filterObs = new MutationObserver((muts) => {
        for (const m of muts) window.__filterChurn += m.removedNodes.length;
      });
      if (bar) window.__filterObs.observe(bar, { childList: true });
    });
    await press(page.locator('[data-mail-filter="all"]'));
    await page.waitForTimeout(80);
    const atAll = await captureLandmarks(page, chromeLandmarks);
    await press(page.locator('[data-mail-filter="snoozed"]'));
    await page.waitForTimeout(80);
    await press(page.locator('[data-mail-filter="trash"]'));
    await page.waitForTimeout(80);
    await press(page.locator('[data-mail-filter="inbox"]'));
    await page.waitForTimeout(80);
    const filterNodesRemoved = await page.evaluate(() => {
      window.__filterObs?.disconnect();
      return window.__filterChurn;
    });

    const isLocatorVisible = async (locator) => {
      try {
        return await locator.isVisible();
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (!/closed|detached/i.test(msg)) {
          throw err;
        }
        return false;
      }
    };

    // Switch to Agents & Settings and check workspace-pane top shift
    const hasBottomTabs = (await page.locator("#mobile-tab-bar").count()) > 0 &&
      (await isLocatorVisible(page.locator("#mobile-tab-bar")));

    let navTapsToAgents = 1;
    if (profile.isMobile) {
      if (hasBottomTabs) {
        await press(page.locator('#mobile-tab-bar [data-mobile-tab="agents"]'));
        navTapsToAgents = 1;
      } else {
        await press(page.locator("#menu-btn"));
        await page.waitForSelector("#sidebar.is-open");
        await press(page.locator("#nav-agents-btn"));
        navTapsToAgents = 2;
      }
    } else if (profile.viewport.width < 1240) {
      // iPad slide-over or visible nav
      const sidebarNavVisible = await isLocatorVisible(page.locator("#nav-agents-btn"));
      if (sidebarNavVisible && (await page.evaluate(() => {
        const r = document.getElementById("nav-agents-btn")?.getBoundingClientRect();
        return r && r.left >= 0 && r.right <= window.innerWidth;
      }))) {
        await press(page.locator("#nav-agents-btn"));
      } else {
        await press(page.locator("#menu-btn"));
        await page.waitForSelector("#sidebar.is-open");
        await press(page.locator("#nav-agents-btn"));
      }
    } else {
      await press(page.locator("#nav-agents-btn"));
    }
    await page.waitForSelector(".agents-workspace");
    await page.waitForTimeout(150);
    const atAgents = await captureLandmarks(page, chromeLandmarks);
    metrics.agentsErgonomics = await auditErgonomics(page, { requireTouchSize: profile.hasTouch });
    if (SHOTS_DIR && profile.shots) {
      await page.screenshot({ path: path.join(SHOTS_DIR, `${profile.name}-02-agents.png`) });
    }

    // --- Scenario 7: Agents Live SSE Burst while Typing in Forum Composer ---
    if (profile.isMobile) {
      // Tap a thread topic in the forum rail to open stage
      const threadTopic = page.locator('.forum-topic-row[data-topic-source="thread"]').first();
      await press(threadTopic);
      await page.waitForSelector(".agent-forum-input");
    } else {
      const threadTopic = page.locator('.forum-topic-row[data-topic-source="thread"]').first();
      await press(threadTopic);
      await page.waitForSelector(".agent-forum-input");
    }
    await page.locator('.agent-forum-stream').getByText('Tracking memory watermark every 30s.').waitFor();
    const agentsDraft = "Agents reply draft surviving live SSE";
    await page.evaluate((draft) => {
      const inp = document.querySelector(".agent-forum-input");
      if (!inp) return;
      inp.focus();
      inp.value = draft;
      inp.setSelectionRange(7, 12);
      window.__agentsInputRef = inp;
      window.__agentsRemoved = 0;
      const host = document.getElementById("main-content");
      window.__agentsObs = new MutationObserver((muts) => {
        for (const m of muts) {
          for (const n of m.removedNodes) {
            if (n === inp || (n instanceof Element && n.contains(inp))) {
              window.__agentsRemoved += 1;
            }
          }
        }
      });
      if (host) window.__agentsObs.observe(host, { childList: true, subtree: true });
    }, agentsDraft);
    mock.emitSseBurst({ targetThreadId: "t-ux-working", appendMessage: true });
    await page.waitForTimeout(550);
    const agentsBurst = await page.evaluate((expectedDraft) => {
      window.__agentsObs?.disconnect();
      const inp = document.querySelector(".agent-forum-input");
      return {
        inputNodePreserved: Boolean(inp && inp === window.__agentsInputRef),
        focusSurvived: Boolean(document.activeElement && document.activeElement === window.__agentsInputRef),
        draftSurvived: Boolean(inp && inp.value === expectedDraft),
        inputRemovedCount: window.__agentsRemoved,
      };
    }, agentsDraft);
    metrics.agentsSseBurst = agentsBurst;
    await page.locator('.agent-forum-stream').getByText(/Live SSE status note/).waitFor({timeout: 4000});

    // Return to Mail
    if (profile.isMobile) {
      if (hasBottomTabs) {
        await press(page.locator('#mobile-tab-bar [data-mobile-tab="mail"]'));
      } else {
        await press(page.locator("#menu-btn"));
        await page.waitForSelector("#sidebar.is-open");
        await press(page.locator(MAIL_NAV));
      }
    } else if (profile.viewport.width < 1240) {
      const visible = await page.evaluate(() => {
        const r = document.querySelector('#mail-nav-slot:not([hidden]) [data-mail-filter="inbox"], #nav-mail-btn:not([hidden])')?.getBoundingClientRect();
        return r && r.left >= 0 && r.right <= window.innerWidth;
      });
      if (visible) {
        await press(page.locator(MAIL_NAV));
      } else {
        await press(page.locator("#menu-btn"));
        await page.waitForSelector("#sidebar.is-open");
        await press(page.locator(MAIL_NAV));
      }
    } else {
      await press(page.locator(MAIL_NAV));
    }
    await page.waitForSelector(".thread-row");
    await page.waitForTimeout(100);

    metrics.filterAndViewSwitch = {
      filterVgsPx: maxTopShiftPx(beforeFilter, atAll).maxPx,
      mailToAgentsWorkspaceTopShiftPx: maxTopShiftPx(beforeFilter, atAgents).maxPx,
      filterNodesRemoved,
      hasBottomTabBar: hasBottomTabs,
      navTapsToAgents,
    };

    // --- Scenario 8 (mobile): Scroll Continuity across Artifacts -> Thread -> Back ---
    if (profile.isMobile) {
      await press(page.locator('[data-mail-filter="artifacts"]:visible, [data-mobile-tab="artifacts"]:visible'));
      const targetScroll = 260;
      const beforeListScroll = await page.evaluate((y) => {
        const listEl = document.getElementById("list-content");
        if (listEl && listEl.scrollHeight > listEl.clientHeight + 50) {
          listEl.scrollTop = y;
          return { container: "list-content", pos: listEl.scrollTop };
        }
        window.scrollTo(0, y);
        return { container: "window", pos: window.scrollY };
      }, targetScroll);
      await page.waitForTimeout(180);
      // The previous row straddles the scroll boundary. A tap must not scroll it into view.
      await press(page.locator('[data-thread-id="t-ux-6"] .thread-row-main'));
      await page.waitForSelector(".thread-detail-title");
      await page.waitForTimeout(100);
      await press(page.locator("#mobile-back-btn"));
      await page.waitForSelector('[data-thread-id="t-ux-6"]');
      await page.waitForTimeout(120);
      const afterBackScroll = await page.evaluate((container) => {
        if (container === "list-content") {
          return document.getElementById("list-content")?.scrollTop ?? 0;
        }
        return window.scrollY;
      }, beforeListScroll.container);
      metrics.mobileScrollRestore = {
        beforePx: roundPx(beforeListScroll.pos),
        afterPx: roundPx(afterBackScroll),
        deltaPx: roundPx(Math.abs(afterBackScroll - beforeListScroll.pos)),
      };
      await press(page.locator('[data-mail-filter="inbox"]:visible, [data-mobile-tab="mail"]:visible').first());
      await page.waitForTimeout(180);
    }

    // --- Scenario 1: Mail Live SSE Burst at 50% Scroll + Typing in Form ---
    if (profile.isMobile) {
      await press(page.locator('[data-thread-id="t-ux-1"] .thread-row-main'));
    } else {
      await press(page.locator('[data-thread-id="t-ux-1"] .thread-row-main'));
    }
    await page.waitForSelector(".postbox-form textarea");
    await page.waitForTimeout(120);
    if (SHOTS_DIR && profile.shots && profile.isMobile) {
      await page.screenshot({ path: path.join(SHOTS_DIR, `${profile.name}-03-mail-detail.png`) });
    }

    const draftText = "Draft text that must survive SSE";
    const beforeBurstState = await page.evaluate((draft) => {
      const pane = document.getElementById("detail-pane");
      const usePane = pane && pane.scrollHeight > pane.clientHeight + 40;
      const scrollEl = usePane ? pane : document.scrollingElement || document.documentElement;
      const targetScroll = Math.round((scrollEl.scrollHeight - scrollEl.clientHeight) * 0.5);
      if (usePane) pane.scrollTop = targetScroll;
      else window.scrollTo(0, targetScroll);

      const area = document.querySelector(".postbox-form textarea");
      area.focus({ preventScroll: true });
      area.value = draft;
      area.dispatchEvent(new Event("input", { bubbles: true }));
      area.setSelectionRange(10, 20);
      window.__mailInputRef = area;
      window.__mailFormRef = document.querySelector(".postbox-form");

      window.__sseChurn = { mainRemoved: 0, formRemoved: 0, listRemoved: 0, mainTags: [], listTags: [] };
      const mainEl = document.getElementById("main-content");
      const formEl = document.querySelector(".postbox-form");
      const listEl = document.getElementById("list-content");

      window.__obsMain = new MutationObserver((muts) => {
        for (const m of muts) {
          for (const n of m.removedNodes) {
            window.__sseChurn.mainRemoved += 1;
            if (window.__sseChurn.mainTags.length < 12) {
              window.__sseChurn.mainTags.push(`${m.target?.className || m.target?.tagName}->${n.nodeType === 1 ? n.tagName + "." + n.className : "#text:" + String(n.nodeValue || "").slice(0, 20)}`);
            }
          }
        }
      });
      window.__obsForm = new MutationObserver((muts) => {
        for (const m of muts) window.__sseChurn.formRemoved += m.removedNodes.length;
      });
      window.__obsList = new MutationObserver((muts) => {
        for (const m of muts) {
          for (const n of m.removedNodes) {
            window.__sseChurn.listRemoved += 1;
            if (window.__sseChurn.listTags.length < 12) {
              window.__sseChurn.listTags.push(`${m.target?.className || m.target?.tagName}->${n.nodeType === 1 ? n.tagName + "." + n.className : "#text:" + String(n.nodeValue || "").slice(0, 20)}`);
            }
          }
        }
      });
      if (mainEl) window.__obsMain.observe(mainEl, { childList: true, subtree: true });
      if (formEl) window.__obsForm.observe(formEl, { childList: true, subtree: true });
      if (listEl) window.__obsList.observe(listEl, { childList: true, subtree: true });

      return {
        usePane,
        scrollBefore: usePane ? pane.scrollTop : window.scrollY,
      };
    }, draftText);

    const sseLandmarks = [
      "header.topbar",
      "#workspace-pane",
      "#list-pane",
      "#detail-pane",
      ".forum-header",
      ".postbox-form",
      '.thread-row[data-thread-id="t-ux-1"]',
    ];
    const beforeBurstRects = await captureLandmarks(page, sseLandmarks);
    mock.emitSseBurst({ targetThreadId: "t-ux-1", appendMessage: true });
    await page.waitForTimeout(600);
    const afterBurstRects = await captureLandmarks(page, sseLandmarks);

    const afterBurstState = await page.evaluate(({ usePane, expectedDraft }) => {
      window.__obsMain?.disconnect();
      window.__obsForm?.disconnect();
      window.__obsList?.disconnect();
      const pane = document.getElementById("detail-pane");
      const scrollAfter = usePane ? pane.scrollTop : window.scrollY;
      const area = document.querySelector(".postbox-form textarea");
      return {
        scrollAfter,
        formNodePreserved: Boolean(document.querySelector(".postbox-form") === window.__mailFormRef),
        inputNodePreserved: Boolean(area && area === window.__mailInputRef),
        focusSurvived: Boolean(document.activeElement && document.activeElement === window.__mailInputRef),
        draftSurvived: Boolean(area && area.value === expectedDraft),
        selectionSurvived: Boolean(area && area.selectionStart === 10 && area.selectionEnd === 20),
        churn: window.__sseChurn,
      };
    }, { usePane: beforeBurstState.usePane, expectedDraft: draftText });

    const sseShift = maxShiftPx(beforeBurstRects, afterBurstRects);
    metrics.mailSseBurst = {
      vgsMaxPx: sseShift.maxPx,
      vgsDetails: sseShift.details,
      scrollDeltaPx: roundPx(Math.abs(afterBurstState.scrollAfter - beforeBurstState.scrollBefore)),
      formNodePreserved: afterBurstState.formNodePreserved,
      inputNodePreserved: afterBurstState.inputNodePreserved,
      focusSurvived: afterBurstState.focusSurvived,
      draftSurvived: afterBurstState.draftSurvived,
      selectionSurvived: afterBurstState.selectionSurvived,
      mainNodesRemoved: afterBurstState.churn.mainRemoved,
      formNodesRemoved: afterBurstState.churn.formRemoved,
      listNodesRemoved: afterBurstState.churn.listRemoved,
      mainRemovedSample: afterBurstState.churn.mainTags,
      listRemovedSample: afterBurstState.churn.listTags,
    };

    // --- Scenario 1b: Late-arriving older message preserves chronological order & existing DOM node identity ---
    await page.evaluate(() => {
      window.__firstMsgRef = document.querySelector('#forum-stream .forum-post[data-message-id="m-ux-1"]');
    });
    const olderId = mock.injectOlderMessage("t-ux-1");
    await page.waitForSelector(`#forum-stream .forum-post[data-message-id="${olderId}"]`);
    metrics.mailLateOlderOrder = await page.evaluate((expOlderId) => {
      const ids = [...document.querySelectorAll("#forum-stream .forum-post")].map((n) => n.dataset.messageId);
      const m1Node = document.querySelector('#forum-stream .forum-post[data-message-id="m-ux-1"]');
      return {
        olderFirst: ids[0] === expOlderId && ids.indexOf("m-ux-1") > 0,
        existingNodePreserved: Boolean(m1Node && m1Node === window.__firstMsgRef),
        ids,
      };
    }, olderId);

    // --- Scenario 2: Toast / Notice Show & Dismiss VGS ---
    // Switch to All filter and open t-ux-working so Snooze keeps the thread in All while triggering #notice-bar!
    if (profile.isMobile) {
      await press(page.locator("#mobile-back-btn"));
      await page.waitForSelector('[data-mail-filter="all"]');
    }
    await press(page.locator('[data-mail-filter="all"]'));
    await page.waitForSelector('[data-thread-id="t-ux-working"]');
    await press(page.locator('[data-thread-id="t-ux-working"] .thread-row-main'));
    await page.waitForSelector(".thread-commands button");
    await page.waitForTimeout(100);

    const toastLandmarks = ["header.topbar", "#workspace-pane", "#list-pane", "#detail-pane", ".forum-header"];
    const beforeToast = await captureLandmarks(page, toastLandmarks);
    await press(page.locator(".thread-snooze-btn"));
    await page.waitForSelector("#notice-bar:not([hidden])");
    await page.waitForTimeout(120);
    const duringToast = await captureLandmarks(page, toastLandmarks);
    await press(page.locator("#notice-bar .notice-dismiss"));
    await page.waitForFunction(() => document.getElementById("notice-bar")?.hidden === true);
    await page.waitForTimeout(120);
    const afterToastDismiss = await captureLandmarks(page, toastLandmarks);

    metrics.toastShowDismiss = {
      showVgsPx: maxShiftPx(beforeToast, duringToast).maxPx,
      dismissVgsPx: maxShiftPx(beforeToast, afterToastDismiss).maxPx,
      details: maxShiftPx(beforeToast, duringToast).details,
    };

    // --- Scenario 6: Delayed Media / Image + Mermaid Load VGS ---
    if (profile.isMobile && (await isLocatorVisible(page.locator("#mobile-back-btn")))) {
      await press(page.locator("#mobile-back-btn"));
      await page.waitForSelector('[data-mail-filter="inbox"]');
    }
    await press(page.locator('[data-mail-filter="inbox"]'));
    await page.waitForSelector('[data-thread-id="t-ux-2"]');
    await press(page.locator('[data-thread-id="t-ux-2"] .thread-row-main'));
    await page.waitForSelector(".form-media-image img");
    const mediaBefore = await page.evaluate(() => {
      const form = document.querySelector(".postbox-form");
      const img = document.querySelector(".form-media-image img");
      return {
        imgCompleteBefore: Boolean(img?.complete && img?.naturalWidth > 0),
        formTop: form ? form.getBoundingClientRect().top : 0,
      };
    });
    await page.waitForFunction(() => {
      const img = document.querySelector(".form-media-image img");
      return Boolean(img && img.complete && img.naturalWidth > 0);
    });
    await page.waitForTimeout(80);
    const mediaAfter = await page.evaluate(() => {
      const form = document.querySelector(".postbox-form");
      const mermaidCount = document.querySelectorAll(".artifact-form svg.mermaid-svg").length;
      return {
        formTop: form ? form.getBoundingClientRect().top : 0,
        mermaidCount,
      };
    });
    metrics.mediaLoad = {
      imgWasPendingAtCapture: !mediaBefore.imgCompleteBefore,
      formTopShiftPx: roundPx(Math.abs(mediaAfter.formTop - mediaBefore.formTop)),
      mermaidCount: mediaAfter.mermaidCount,
    };

    // --- Scenario 5: Form Submit Confirmation & Live Delivery Progression ---
    const beforeSubmit = await captureLandmarks(page, ["header.topbar", "#workspace-pane"]);
    await press(page.locator(".confirm-item"));
    await press(page.locator('.postbox-form button[type="submit"]'));
    await page.waitForFunction(
      () => document.querySelector(".form-delivery-bar .delivery-pill")?.textContent === "Sent, waiting for agent",
    );
    const afterSubmit = await captureLandmarks(page, ["header.topbar", "#workspace-pane"]);
    assert.equal(await page.locator(".form-stay-btn, .notice-stay-btn").count(), 0);
    assert.equal(await page.locator(".answer-receipt").count(), 1);
    await page.evaluate(() => {
      window.__receiptRef = document.querySelector(".answer-receipt");
    });
    mock.setDelivery("t-ux-2", {
      stage: "delivered",
      artifact_id: "art-ux-form-media",
      delivered_to_handle: "ui-checker",
      updated_at: Math.floor(Date.now() / 1000),
    });
    await page.waitForFunction(
      () => document.querySelector(".form-delivery-bar .delivery-pill")?.textContent === "Delivered to ui-checker",
    );
    const deliveryInPlace = await page.evaluate(
      () => document.querySelector(".answer-receipt") === window.__receiptRef,
    );
    metrics.formSubmit = {
      workspaceShiftPx: maxShiftPx(beforeSubmit, afterSubmit).maxPx,
      deliveryUpdatedInPlace: deliveryInPlace,
    };

    // --- Scenario 5b: Search view survives background SSE burst without wiping unsent query ---
    if (profile.isMobile) {
      await press(page.locator('#mobile-tab-bar [data-mobile-tab="search"]'));
    } else {
      await press(page.locator("#header-search-btn"));
    }
    await page.waitForSelector('.search-view input[type="search"]');
    await page.evaluate(() => {
      const inp = document.querySelector('.search-view input[type="search"]');
      inp.focus();
      inp.value = "unsent query draft";
      window.__searchInputRef = inp;
    });
    mock.emitSseBurst({ targetThreadId: "t-ux-3", appendMessage: false });
    await page.waitForTimeout(450);
    metrics.searchSseSurvival = await page.evaluate(() => {
      const inp = document.querySelector('.search-view input[type="search"]');
      return {
        inputPreserved: Boolean(inp && inp === window.__searchInputRef),
        focusSurvived: Boolean(document.activeElement === window.__searchInputRef),
        draftSurvived: Boolean(inp && inp.value === "unsent query draft"),
      };
    });

    // --- Scenario 8b (mobile): Offline/Reconnecting sync pill visible, >= 44px, and 0px layout shift ---
    if (profile.isMobile) {
      const beforeSync = await captureLandmarks(page, ["header.topbar", "#workspace-pane"]);
      await page.evaluate(() => window.dispatchEvent(new Event("offline")));
      await page.waitForSelector("#mobile-sync-pill:not([hidden])");
      const duringSync = await captureLandmarks(page, ["header.topbar", "#workspace-pane"]);
      const syncPillBox = await page.evaluate(() => {
        const el = document.getElementById("mobile-sync-pill");
        const r = el.getBoundingClientRect();
        return {
          text: el.textContent.trim(),
          width: Math.round(r.width),
          height: Math.round(r.height),
          syncAttr: el.dataset.sync,
        };
      });
      await page.evaluate(() => window.dispatchEvent(new Event("online")));
      await page.waitForTimeout(250);
      metrics.mobileSyncPill = {
        visibleOffline: syncPillBox.text.includes("Offline"),
        heightPx: syncPillBox.height,
        workspaceShiftPx: maxShiftPx(beforeSync, duringSync).maxPx,
      };
    }

    // Capture Settings screenshot on iPhone if requested
    if (SHOTS_DIR && profile.shots && profile.isMobile) {
      if (hasBottomTabs) {
        await press(page.locator('#mobile-tab-bar [data-mobile-tab="settings"]'));
      } else {
        await press(page.locator("#mobile-back-btn"));
        await page.waitForSelector("#menu-btn");
        await press(page.locator("#menu-btn"));
        await page.waitForSelector("#sidebar.is-open");
        await press(page.locator("#nav-settings-btn"));
      }
      await page.waitForSelector(".settings-view");
      await page.waitForTimeout(120);
      await page.screenshot({ path: path.join(SHOTS_DIR, `${profile.name}-04-settings.png`) });
    }

    metrics.consoleErrors = errors;
    return metrics;
  } finally {
    await context.close();
  }
}

function evaluateGates(results) {
  const failures = [];
  const check = (cond, msg) => {
    if (!cond) failures.push(msg);
  };

  for (const r of results) {
    const p = r.profile;
    check(r.consoleErrors.length === 0, `${p}: console/page errors: ${JSON.stringify(r.consoleErrors)}`);
    check(r.mailErgonomics.overflow <= 0, `${p}: Mail horizontal overflow ${r.mailErgonomics.overflow}px`);
    check(r.mailErgonomics.smallTargetCount === 0, `${p}: Mail small targets: ${JSON.stringify(r.mailErgonomics.smallTargets)}`);
    check(r.mailErgonomics.zeroBadgesCount === 0, `${p}: Mail zero-value badges`);
    check(r.mailErgonomics.avatarTextNodes === 0, `${p}: Mail avatar <text> nodes`);
    check(r.mailErgonomics.settleButtons === 0, `${p}: Mail Settle buttons`);
    check(r.agentsErgonomics.overflow <= 0, `${p}: Agents horizontal overflow ${r.agentsErgonomics.overflow}px`);
    check(r.agentsErgonomics.smallTargetCount === 0, `${p}: Agents small targets: ${JSON.stringify(r.agentsErgonomics.smallTargets)}`);

    // Bulk Select VGS
    check(r.bulkSelect.openVgsPx <= 0.5, `${p}: Bulk Select open VGS = ${r.bulkSelect.openVgsPx}px (expected 0px)`);
    check(r.bulkSelect.checkboxVgsPx <= 0.5, `${p}: Bulk Select checkbox VGS = ${r.bulkSelect.checkboxVgsPx}px (expected 0px)`);
    check(r.bulkSelect.closeVgsPx <= 0.5, `${p}: Bulk Select close VGS = ${r.bulkSelect.closeVgsPx}px (expected 0px)`);
    check(r.bulkSelect.listNodesRemoved === 0, `${p}: Bulk Select tore down ${r.bulkSelect.listNodesRemoved} list nodes`);

    // Filter & View Switch VGS
    check(r.filterAndViewSwitch.filterVgsPx <= 0.5, `${p}: Filter switch VGS = ${r.filterAndViewSwitch.filterVgsPx}px`);
    check(
      r.filterAndViewSwitch.mailToAgentsWorkspaceTopShiftPx <= 0.5,
      `${p}: Mail->Agents workspace shift = ${r.filterAndViewSwitch.mailToAgentsWorkspaceTopShiftPx}px (expected 0px)`,
    );
    check(r.filterAndViewSwitch.filterNodesRemoved === 0, `${p}: Filter switch tore down ${r.filterAndViewSwitch.filterNodesRemoved} filter pills`);

    // Mail SSE Burst Stability
    check(r.mailSseBurst.vgsMaxPx <= 0.5, `${p}: Mail SSE burst VGS = ${r.mailSseBurst.vgsMaxPx}px (expected 0px)`);
    check(r.mailSseBurst.scrollDeltaPx <= 1, `${p}: Mail SSE burst scroll delta = ${r.mailSseBurst.scrollDeltaPx}px (expected <= 1px)`);
    check(r.mailSseBurst.formNodePreserved === true, `${p}: Mail SSE burst destroyed .postbox-form DOM node`);
    check(r.mailSseBurst.focusSurvived === true, `${p}: Mail SSE burst lost active focus`);
    check(r.mailSseBurst.draftSurvived === true, `${p}: Mail SSE burst lost typed draft`);
    check(r.mailSseBurst.selectionSurvived === true, `${p}: Mail SSE burst lost text selection range`);
    check(r.mailSseBurst.formNodesRemoved === 0, `${p}: Mail SSE burst removed ${r.mailSseBurst.formNodesRemoved} form nodes`);
    check(r.mailSseBurst.mainNodesRemoved === 0, `${p}: Mail SSE burst removed ${r.mailSseBurst.mainNodesRemoved} #main-content nodes`);
    check(r.mailSseBurst.listNodesRemoved === 0, `${p}: Mail SSE burst removed ${r.mailSseBurst.listNodesRemoved} #list-content nodes`);

    // Agents SSE Burst Stability
    check(r.agentsSseBurst.inputNodePreserved === true, `${p}: Agents SSE burst destroyed composer input`);
    check(r.agentsSseBurst.focusSurvived === true, `${p}: Agents SSE burst lost composer focus`);
    check(r.agentsSseBurst.draftSurvived === true, `${p}: Agents SSE burst lost composer draft`);
    check(r.agentsSseBurst.inputRemovedCount === 0, `${p}: Agents SSE burst removed composer`);

    // Toast Show/Dismiss VGS
    check(r.toastShowDismiss.showVgsPx <= 0.5, `${p}: Toast show VGS = ${r.toastShowDismiss.showVgsPx}px (expected 0px)`);
    check(r.toastShowDismiss.dismissVgsPx <= 0.5, `${p}: Toast dismiss VGS = ${r.toastShowDismiss.dismissVgsPx}px (expected 0px)`);

    // Media Load Stability
    check(
      r.mediaLoad.imgWasPendingAtCapture === true,
      `${p}: Delayed image was already complete before capture (media VGS test did not measure pending load)`,
    );
    check(r.mediaLoad.formTopShiftPx <= 1, `${p}: Delayed image load shifted form by ${r.mediaLoad.formTopShiftPx}px (expected <= 1px)`);
    check(r.mediaLoad.mermaidCount >= 1, `${p}: Mermaid diagram missing`);

    // Late-arriving older message chronological ordering
    check(
      r.mailLateOlderOrder?.olderFirst === true,
      `${p}: Late older message out of chronological order: ${JSON.stringify(r.mailLateOlderOrder?.ids)}`,
    );
    check(
      r.mailLateOlderOrder?.existingNodePreserved === true,
      `${p}: Late older message insertion recreated existing message node`,
    );

    // Search view SSE survival
    check(r.searchSseSurvival?.inputPreserved === true, `${p}: Search input destroyed by background SSE`);
    check(r.searchSseSurvival?.focusSurvived === true, `${p}: Search focus lost on background SSE`);
    check(r.searchSseSurvival?.draftSurvived === true, `${p}: Search unsent draft wiped on background SSE`);

    // Form Submit
    check(r.formSubmit.workspaceShiftPx <= 0.5, `${p}: Form submit shifted workspace by ${r.formSubmit.workspaceShiftPx}px`);
    check(r.formSubmit.deliveryUpdatedInPlace === true, `${p}: Form delivery SSE destroyed .postbox-form`);

    // Mobile-specific flows
    if (p.startsWith("iphone")) {
      check(r.filterAndViewSwitch.hasBottomTabBar === true, `${p}: Missing 1-thumb fixed bottom tab bar`);
      check(r.filterAndViewSwitch.navTapsToAgents === 1, `${p}: Switching to Agents took ${r.filterAndViewSwitch.navTapsToAgents} taps (expected 1)`);
      check(
        r.mobileScrollRestore && r.mobileScrollRestore.deltaPx <= 1,
        `${p}: Mobile Back scroll delta = ${r.mobileScrollRestore?.deltaPx}px (expected <= 1px)`,
      );
      check(r.mobileSyncPill?.visibleOffline === true, `${p}: Mobile sync pill not visible when offline`);
      check((r.mobileSyncPill?.heightPx || 0) >= 44, `${p}: Mobile sync pill height ${r.mobileSyncPill?.heightPx}px < 44px`);
      check((r.mobileSyncPill?.workspaceShiftPx || 0) <= 0.5, `${p}: Mobile sync pill shifted workspace by ${r.mobileSyncPill?.workspaceShiftPx}px`);
    }
  }
  return failures;
}

async function main() {
  if (SHOTS_DIR) fs.mkdirSync(SHOTS_DIR, { recursive: true });
  const pw = await loadPlaywright();
  const launchOpts = { headless: true };
  if (process.env.WEBKIT_LAUNCHER) launchOpts.executablePath = process.env.WEBKIT_LAUNCHER;

  const browser = await pw.webkit.launch(launchOpts);
  const mock = await startUxMockServer(WEB_ROOT);

  const profiles = [
    { name: "desktop-light", viewport: { width: 1440, height: 900 }, colorScheme: "light", hasTouch: false, isMobile: false, shots: true },
    { name: "desktop-dark", viewport: { width: 1440, height: 900 }, colorScheme: "dark", hasTouch: false, isMobile: false, shots: true },
    { name: "ipad-touch", viewport: { width: 1024, height: 1366 }, colorScheme: "light", hasTouch: true, isMobile: false, shots: true },
    { name: "iphone-touch", viewport: { width: 390, height: 844 }, colorScheme: "light", hasTouch: true, isMobile: true, shots: true },
  ];

  try {
    const results = [];
    for (const profile of profiles) {
      const res = await runProfile(browser, mock, profile);
      results.push(res);
    }

    const failures = evaluateGates(results);
    const summary = {
      timestamp: new Date().toISOString(),
      pass: failures.length === 0,
      failureCount: failures.length,
      failures,
      profiles: results,
    };

    if (REPORT_OUT) {
      fs.mkdirSync(path.dirname(REPORT_OUT), { recursive: true });
      fs.writeFileSync(REPORT_OUT, JSON.stringify(summary, null, 2));
    }

    // Print concise table
    console.log("\n=== WebKit UX Stability & Flow Gate ===");
    for (const r of results) {
      console.log(
        [
          `[${r.profile} ${r.viewport}]`,
          `SSE_VGS=${r.mailSseBurst.vgsMaxPx}px`,
          `SSE_scrollΔ=${r.mailSseBurst.scrollDeltaPx}px`,
          `SSE_focus=${r.mailSseBurst.focusSurvived}`,
          `SSE_churn(main/form/list)=${r.mailSseBurst.mainNodesRemoved}/${r.mailSseBurst.formNodesRemoved}/${r.mailSseBurst.listNodesRemoved}`,
          `Toast_VGS=${r.toastShowDismiss.showVgsPx}px`,
          `Bulk_VGS=${r.bulkSelect.openVgsPx}px`,
          `View_VGS=${r.filterAndViewSwitch.mailToAgentsWorkspaceTopShiftPx}px`,
          `Media_VGS=${r.mediaLoad.formTopShiftPx}px`,
          `Agents_focus=${r.agentsSseBurst.focusSurvived}`,
          r.mobileScrollRestore ? `Back_scrollΔ=${r.mobileScrollRestore.deltaPx}px` : null,
          r.profile.startsWith("iphone") ? `NavTaps=${r.filterAndViewSwitch.navTapsToAgents}` : null,
        ]
          .filter(Boolean)
          .join(" | "),
      );
    }

    if (failures.length > 0) {
      console.log(`\nFAILED (${failures.length} gate violations):`);
      for (const f of failures) console.log(`  - ${f}`);
      if (!NO_FAIL) process.exitCode = 1;
    } else {
      console.log("\nPASS: All WebKit UX stability and flow gates satisfied (0 violations).");
    }
  } finally {
    await browser.close();
    mock.closeAll();
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main();
}

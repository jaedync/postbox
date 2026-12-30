// Postbox HTTP + SSE API client with deterministic ?demo=1 fixture mode.

import { missingAnswers } from './decisions.js';
import { demoLibrary, previewOf, typeOf } from './demo-library.js';

const TOKEN_STORAGE_KEY = "postbox_api_token";

function pageQuery(params) {
  const query = new URLSearchParams();
  for (const key of ['kind', 'q', 'thread_id', 'peer', 'pair', 'since', 'limit', 'offset']) {
    if (params?.[key] != null && params[key] !== '') query.set(key, String(params[key]));
  }
  return query.size ? '?' + query : '';
}

// Legacy hubs return a single list with no continuation. Never guess from its length.
function nextOffset(page, offset, count) {
  const next = page.next_offset;
  if (next == null && !page.has_more) return null;
  if (page.has_more === false || !count || !Number.isSafeInteger(next) || next !== offset + count) {
    throw new Error('Invalid page offset');
  }
  return next;
}

/** Merge raw events before matching an ask with a reply from another page. */
export function mergeActivityPage(previous, page, offset = 0) {
  const rows = Array.isArray(page) ? page : page?.items ?? page?.events ?? page?.activity;
  if (!Array.isArray(rows)) throw new Error('Invalid activity page');
  const next = nextOffset(page, offset, rows.length);
  const old = previous?.items ?? [];
  if (offset) {
    // A new event during the read can shift an item onto the next page.
    const known = new Set(old.map(row => row?.id));
    const added = rows.filter(row => row?.id == null || !known.has(row.id));
    return { items: [...old, ...added], next };
  }
  // Keep older pages on a live update only when we can join the two ranges.
  const last = rows.at(-1)?.id;
  const overlap = next && last != null ? old.findIndex(row => row?.id === last) : -1;
  if (overlap < 0) return { items: rows, next };
  const items = [...rows, ...old.slice(overlap + 1)];
  return { items, next: previous.next == null ? null : items.length };
}

// A position is valid only for the list that supplied it. On refresh, read the
// prefix through the last loaded (updated_at, id) before filtering or counting.
async function artifactGrid(load, { type, q, before, through }) {
  const rows = [];
  let offset = before?.offset ?? 0;
  const older = (a, b) => a.updated_at < b.updated_at ||
    (a.updated_at === b.updated_at && a.id < b.id);
  for (;;) {
    const page = await load(offset);
    const batch = Array.isArray(page) ? page : page?.artifacts;
    if (!Array.isArray(batch) || !batch.every(row => row?.id)) throw new Error('Invalid artifact page');
    const next = nextOffset(page, offset, batch.length);
    if (rows.length && batch.length && !older(batch[0], rows.at(-1))) {
      throw new Error('The artifact order changed during refresh.');
    }
    // A deletion can move the boundary inside a page. Leave the surplus for More.
    const cut = through && offset > 0 ? batch.findIndex(row => older(row, through)) : -1;
    if (cut >= 0) {
      rows.push(...batch.slice(0, cut));
      offset += cut;
      break;
    }
    rows.push(...batch);
    offset = next;
    if (!through || next == null || !older(through, rows.at(-1))) break;
  }
  // A thread may have newer attachments. Open the specific artifact from this row.
  const cards = rows.map(({ id, title, kind, current_rev, author, author_handle, updated_at }) =>
    ({ id, title, kind, current_rev, author, author_handle, updated_at, type: typeOf(kind) }));
  const { items, counts } = demoLibrary(cards, { type, q, limit: cards.length || 1 });
  for (const [key, n] of Object.entries(before?.counts ?? {})) counts[key] = (counts[key] || 0) + n;
  const last = rows.at(-1);
  const boundary = last ? { id: last.id, updated_at: last.updated_at } : null;
  return { items, counts, boundary, next: offset == null ? null : { offset, counts } };
}

const SSE_EVENT_NAMES = [
  "thread_updated",
  "artifact_updated",
  "thread_created",
  "thread_state_changed",
  "thread_reply",
  "message_reaction",
  "thread_read",
  "form_answered",
  "delivery_updated",
  "artifact_reviewed",
  "peer_activity",
  "peer_message",
  "peer_updated",
  "peer_send",
  "peer_ask",
  "peer_reply",
  "ask_replied",
  "ask_failed",
  "federation_thread_handoff",
  "federation_peer_send",
  "federation_peer_ask",
  "federation_peer_reply",
  "channel_updated",
  "work_updated",
  // The hub lost events for this stream. Lists must be reloaded.
  "resync",
];

const LAN_SESSION_TIMEOUT_MS = 10_000;
// An update of the page and the next press on the same button wait for a command.
export const COMMAND_TIMEOUT_MS = 60_000;

/**
 * The sign-in of this page. SigningIn: the page has credentials, and no answer proved them yet. SignedIn: the hub
 * accepted one request. SignedOut: the hub refused, or confirmed a sign-out. Each sign-in has its own epoch, so an
 * answer to a request of an older one changes nothing.
 */
export function transitionSession(session, event) {
  const { tag, epoch } = session;
  switch (event.type) {
    case "Begin":
      return { tag: "SigningIn", epoch: epoch + 1 };
    case "Accepted":
      return tag === "SigningIn" && event.epoch === epoch ? { tag: "SignedIn", epoch } : session;
    case "Refused":
    case "Ended":
      return tag !== "SignedOut" && event.epoch === epoch ? { tag: "SignedOut", epoch } : session;
    default:
      throw new Error("Unknown session transition");
  }
}

/**
 * Tracks in-flight loads scoped to the active sign-in session.
 * Resetting starts a fresh generation so stale loads from an earlier sign-in
 * never block, commit into, or release locks for a newer sign-in.
 */
export function createSessionLoads(trackSession) {
  let active = new Set();
  return {
    has: (key) => active.has(key),
    [Symbol.iterator]: () => active[Symbol.iterator](),
    begin(key) {
      if (active.has(key)) return null;
      const signedIn = trackSession();
      if (!signedIn()) return null;
      const generation = active;
      generation.add(key);
      return {
        isCurrent: () => generation === active && signedIn(),
        finish() {
          generation.delete(key);
        },
      };
    },
    reset() {
      active = new Set();
    },
  };
}

/**
 * The session that a hub without a password gives to a browser on the LAN. Missing: the page came without a session,
 * so the first request asks for one. Requesting: one request asks, and the others wait for its `answer`. Present: the
 * hub gave one. Unknown: only the answer to a request can tell. `grants` counts the sessions that the hub gave.
 */
export function transitionLanSession(lan, event) {
  const { tag, grants } = lan;
  if (event.type === "Ask") return tag === "Requesting" ? lan : { tag: "Requesting", grants, before: tag, answer: event.answer };
  if (tag !== "Requesting") return lan;
  switch (event.type) {
    case "Granted":
      return { tag: "Present", grants: grants + 1 };
    case "Refused":
      return { tag: "Unknown", grants };
    case "NoAnswer":
      return { tag: lan.before, grants };
    default:
      throw new Error("Unknown LAN session transition");
  }
}

export function loadStoredToken() {
  try {
    return window.sessionStorage.getItem(TOKEN_STORAGE_KEY) || "";
  } catch {
    return "";
  }
}

export function saveStoredToken(token) {
  try {
    // Scrub any legacy persisted token from localStorage so manual bearer tokens stay tab-scoped.
    try {
      window.localStorage?.removeItem(TOKEN_STORAGE_KEY);
    } catch (err) {
      console.warn("Could not clear the legacy Postbox token:", err?.name || err);
    }
    if (token) window.sessionStorage.setItem(TOKEN_STORAGE_KEY, token);
    else window.sessionStorage.removeItem(TOKEN_STORAGE_KEY);
    return true;
  } catch (err) {
    console.warn("Could not update stored Postbox token:", err?.name || err);
    return false;
  }
}

/** The server marks the page that it sends to a browser without a session (index_html in web_assets.rs). */
const pageWithoutSession = () => globalThis.document?.documentElement?.dataset?.session === "none";

/** `GET /api/auth/password/status`. An answer that names no known source asks for the current password. */
export function normalizePasswordStatus(raw) {
  const source = raw?.password_source;
  return {
    passwordSource: source === "none" || source === "env" ? source : "stored",
    passwordlessLan: source === "none" && raw.passwordless_lan === true,
    canRemovePassword: source === "stored" && raw.can_remove_password === true,
  };
}

export function normalizeHunkAction(action) {
  switch (String(action || "").trim().toLowerCase()) {
    case "accept":
    case "accepted":
      return "accept";
    case "reject":
    case "rejected":
      return "reject";
    case "reset":
    case "pending":
      return "reset";
    default:
      throw new Error(`Unsupported hunk review action: ${action}`);
  }
}

export function hunkStateFromAction(action) {
  const norm = normalizeHunkAction(action);
  if (norm === "accept") return "accepted";
  if (norm === "reject") return "rejected";
  return "pending";
}

export function normalizeGalleryAction(action) {
  switch (String(action || "").trim().toLowerCase()) {
    case "pick":
    case "picked":
      return "pick";
    case "remove":
    case "removed":
      return "remove";
    case "reset":
    case "unreviewed":
      return "reset";
    default:
      throw new Error(`Unsupported gallery decision action: ${action}`);
  }
}

export function galleryDecisionFromAction(action) {
  const norm = normalizeGalleryAction(action);
  if (norm === "pick") return "picked";
  if (norm === "remove") return "removed";
  return "unreviewed";
}

function normalizeDiffLineKind(kind) {
  if (kind === "added" || kind === "add") return "add";
  if (kind === "removed" || kind === "del") return "del";
  return "ctx";
}

export function normalizeArtifact(raw, extras = {}) {
  if (!raw || typeof raw !== "object") return null;

  // Already-normalized or demo-shaped artifact.
  if (!raw.artifact || !raw.revision) {
    const rev = raw.artifact_rev ?? raw.rev ?? 1;
    return {
      ...raw,
      artifact_rev: rev,
      rev,
    };
  }

  const meta = raw.artifact;
  const revision = raw.revision;
  const payload = revision.payload && typeof revision.payload === "object" ? revision.payload : {};
  const base = {
    id: meta.id,
    slug: meta.slug,
    title: meta.title,
    // An older revision can have another kind than the current one.
    kind: revision.kind ?? meta.kind,
    server_rev: meta.server_rev ?? 0,
    artifact_rev: revision.rev ?? meta.current_rev ?? 1,
    artifact_unread: raw.artifact_unread === true,
    rev: revision.rev ?? meta.current_rev ?? 1,
    current_rev: meta.current_rev ?? revision.rev ?? 1,
    thread_id: meta.thread_id ?? null,
    private: Boolean(meta.private),
    author: meta.author_handle || meta.author,
    via: meta.via,
    created_at: meta.created_at ?? null,
    updated_at: meta.updated_at ?? null,
    view: raw.view && typeof raw.view === "object" ? raw.view : null,
  };

  // A stage shows these from their files (stage.js). The text of a page stays on the server.
  if (base.kind === "files" || base.kind === "html") return base;

  if (base.kind === "markdown") {
    const rawComments = Array.isArray(extras.comments)
      ? extras.comments
      : Array.isArray(raw.comments)
        ? raw.comments
        : [];
    return {
      ...base,
      kind: "markdown",
      markdown: revision.body_text ?? payload.markdown ?? "",
      comments: rawComments.map((c) => ({
        ...c,
        anchor: c.anchor ?? c.anchor_target ?? "blk-0",
      })),
    };
  }

  if (base.kind === "form") {
    const fields = Array.isArray(payload.fields)
      ? payload.fields.map((f) => ({ ...f, kind: f.kind ?? f.type }))
      : [];
    const env = extras.answersEnvelope || null;
    const answerList = Array.isArray(env?.answers) ? env.answers : [];
    const latest = answerList.findLast(answer =>
      (answer.artifact_rev ?? 1) === base.artifact_rev && (!answer.via || answer.via === "human")) ?? null;
    return {
      ...base,
      server_rev: env?.server_rev ?? base.server_rev,
      description: payload.description ?? "",
      media: Array.isArray(payload.media) ? payload.media : [],
      fields,
      answers: latest?.answers ? { ...latest.answers } : {},
      feedback: latest?.feedback ?? '',
      unanswered: latest?.unanswered ?? [],
      submittedAt: latest?.created_at ?? null,
      conflict: null,
    };
  }

  if (base.kind === "diff") {
    const files = Array.isArray(payload.files) ? payload.files : [];
    const hunkReviews = raw.hunk_reviews && typeof raw.hunk_reviews === "object" ? raw.hunk_reviews : {};
    const hunks = [];
    const decisions = {};
    for (const file of files) {
      for (const hunk of file.hunks || []) {
        const review = hunkReviews[hunk.id];
        decisions[hunk.id] = review?.state ?? hunk.review_state ?? "pending";
        hunks.push({
          id: hunk.id,
          header: hunk.header,
          lines: (hunk.lines || []).map((ln) => ({
            kind: normalizeDiffLineKind(ln.kind),
            text: ln.text ?? "",
          })),
        });
      }
    }
    const filePath =
      files.length > 0
        ? files.map((f) => f.new_path || f.old_path).filter(Boolean).join(", ")
        : "patch.diff";
    return {
      ...base,
      filePath,
      hunks,
      decisions,
    };
  }

  if (base.kind === "gallery") {
    const srcItems = Array.isArray(payload.items)
      ? payload.items
      : Array.isArray(raw.gallery_page?.items)
        ? raw.gallery_page.items
        : [];
    return {
      ...base,
      items: srcItems.map((it) => ({
        ...it,
        picked: it.decision === "picked" || Boolean(it.picked),
        removed: it.decision === "removed" || Boolean(it.removed),
      })),
    };
  }

  if (base.kind === "dashboard") {
    const kpis = Array.isArray(payload.kpis)
      ? payload.kpis.map((k) => ({
          label: k.label,
          value: k.unit ? `${k.value} ${k.unit}` : String(k.value ?? ""),
          delta: k.delta != null ? String(k.delta) : "",
        }))
      : [];
    const tables = Array.isArray(payload.tables)
      ? payload.tables.map((tb) => ({
          id: tb.id ?? "",
          title: tb.title ?? "",
          columns: Array.isArray(tb.columns) ? tb.columns : [],
          rows: Array.isArray(tb.rows)
            ? tb.rows.map((r) => (Array.isArray(r) ? r.map((c) => String(c ?? "")) : []))
            : [],
        }))
      : [];
    const firstTable = tables[0] || null;
    const table =
      payload.table ||
      (firstTable
        ? {
            headers: firstTable.columns,
            rows: firstTable.rows,
          }
        : null);
    const series = Array.isArray(payload.series) ? payload.series : [];
    return {
      ...base,
      kpis,
      table,
      tables,
      series,
      timeline: Array.isArray(payload.timeline) ? payload.timeline : [],
    };
  }

  if (base.kind === "card") {
    return {
      ...base,
      kind: "card",
      description: payload.description ?? revision.body_text ?? "",
      tags: Array.isArray(payload.tags) ? payload.tags.map((t) => String(t)) : [],
    };
  }

  if (base.kind === "motion") {
    return {
      ...base,
      kind: "motion",
      fps: Number(payload.fps) || 60,
      duration_ms: Number(payload.duration_ms) || 0,
      width: Number(payload.width) || 0,
      height: Number(payload.height) || 0,
      tracks: Array.isArray(payload.tracks) ? payload.tracks : [],
    };
  }

  return {
    ...base,
    ...payload,
  };
}

function buildDemoFixtures() {
  const now = Math.floor(Date.now() / 1000);
  return {
    password: null,
    threads: [
      {
        id: "t-form",
        slug: "release-v0-2-checklist",
        title: "Release v0.4 deployment checklist",
        artifact_kind: "form",
        artifact_id: "art-form-1",
        summary: "Human approval gate before promoting release candidate.",
        record: {
          state: { phase: "inbox" },
          approval: { pending: true, approved_by: null },
        },
        delivery: {
          stage: "waiting_human",
          artifact_id: "art-form-1",
          updated_at: now - 200,
        },
        created_at: now - 3600,
        updated_at: now - 180,
        message_count: 2,
        unread_for_human: true,
        last_message_preview: "All 142 unit and conformance tests passed. Awaiting human sign-off.",
        messages: [
          {
            id: "m-0",
            via: "human",
            author: "owner",
            author_handle: "owner",
            kind: "comment",
            body: "Run the full verification suite and attach the promotion checklist once every check is green.",
            created_at: now - 1800,
            reactions: [{ emoji: "👀", count: 1, handles: ["release-bot"], reacted_by_me: false }],
            read_by: [{ principal_id: "release-bot", handle: "release-bot", via: "agent", read_at: now - 1700 }],
          },
          {
            id: "m-1",
            via: "agent",
            author: "release-bot",
            author_handle: "release-bot",
            kind: "note",
            body: "All **142** unit and conformance tests passed across Rust, Web, and MCP.\n\n- Formal model TLC check: `2,428,146` states verified\n- Secret scan: `0` leaks\n\nAwaiting human sign-off in the form above.",
            created_at: now - 200,
            reactions: [
              { emoji: "👍", count: 1, handles: ["crucible-soak"], reacted_by_me: false },
            ],
            read_by: [
              { principal_id: "owner", handle: "owner", via: "human", read_at: now - 90 },
              { principal_id: "agent-ci", handle: "crucible-soak", via: "agent", read_at: now - 120 },
            ],
          },
        ],
        events: [
          {
            id: 1,
            at: now - 1600,
            via: "agent",
            actor: "release-bot",
            actor_handle: "release-bot",
            action: "command",
            detail: '{"cmd":"agent_claim","agent":"release-bot"}',
          },
          {
            id: 2,
            at: now - 210,
            via: "agent",
            actor: "release-bot",
            actor_handle: "release-bot",
            action: "command",
            detail: '{"cmd":"agent_ask_human","agent":"release-bot"}',
          },
        ],
        participants: [
          { handle: "owner", via: "human" },
          { handle: "release-bot", via: "agent" },
          { handle: "crucible-soak", via: "agent" },
        ],
        artifact: {
          id: "art-form-1",
          kind: "form",
          server_rev: 1,
          artifact_rev: 1,
          fields: [
            {
              id: "target",
              kind: "choice",
              label: "Promotion target",
              required: true,
              default: "staging",
              options: ["staging", "production"],
            },
            {
              id: "checks",
              kind: "multi",
              label: "Verified gates",
              required: true,
              default: ["Formal model TLC check"],
              options: ["Formal model TLC check", "Migration dry run", "Rollback plan"],
            },
            {
              id: "confidence",
              kind: "scale",
              label: "Release readiness (1 to 5)",
              min: 1,
              max: 5,
              default: 4,
              required: true,
            },
            {
              id: "notes",
              kind: "text",
              label: "Operator note",
              placeholder: "Optional release window note",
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
          answers: {},
        },
      },
      {
        id: "t-report",
        slug: "storage-latency-audit",
        title: "Q4 storage latency audit",
        artifact_kind: "markdown",
        artifact_id: "art-report-1",
        summary: "SQLite WAL write tail dropped 64% after busy_timeout tuning.",
        record: {
          state: { phase: "inbox" },
          approval: { pending: false, approved_by: null },
        },
        created_at: now - 7200,
        updated_at: now - 540,
        message_count: 1,
        unread_for_human: true,
        messages: [
          {
            id: "m-2",
            via: "agent",
            author: "perf-agent",
            kind: "note",
            body: "Published benchmark report from 10,000 concurrent thread transitions.",
            created_at: now - 560,
          },
        ],
        artifact: {
          id: "art-report-1",
          kind: "markdown",
          artifact_rev: 2,
          current_rev: 2,
          markdown: [
            "# Storage Latency Audit",
            "",
            "Switching thread transitions to explicit `BEGIN IMMEDIATE` transactions eliminated retry storms under load.",
            "",
            "## Key findings",
            "",
            "- p50 write latency held steady at **1.1 ms** across 16 concurrent workers.",
            "- p95 latency dropped from **18.4 ms** to **4.2 ms**.",
            "- Reference spec: [SQLite WAL documentation](https://www.sqlite.org/wal.html).",
            "",
            "```sql",
            "PRAGMA journal_mode = WAL;",
            "PRAGMA busy_timeout = 5000;",
            "```",
            "",
            "| Percentile | Before | After |",
            "| --- | --- | --- |",
            "| p50 | 1.4 ms | 1.1 ms |",
            "| p95 | 18.4 ms | 4.2 ms |",
            "| p99 | 41.0 ms | 8.9 ms |",
          ].join("\n"),
          revisions: [
            {
              rev: 1,
              created_at: now - 3600,
              author: "perf-agent",
              via: "agent",
              body_text: [
                "# Storage Latency Audit",
                "",
                "Initial benchmark run showed write contention under 16 concurrent workers.",
                "",
                "## Key findings",
                "",
                "- p50 write latency measured **1.4 ms** with default deferred transactions.",
                "- p95 latency spiked to **18.4 ms** during WAL checkpoint stalls.",
                "- Reference spec: [SQLite WAL documentation](https://www.sqlite.org/wal.html).",
                "",
                "```sql",
                "PRAGMA journal_mode = WAL;",
                "PRAGMA busy_timeout = 2000;",
                "```",
              ].join("\n"),
            },
            {
              rev: 2,
              created_at: now - 540,
              author: "perf-agent",
              via: "agent",
              body_text: [
                "# Storage Latency Audit",
                "",
                "Switching thread transitions to explicit `BEGIN IMMEDIATE` transactions eliminated retry storms under load.",
                "",
                "## Key findings",
                "",
                "- p50 write latency held steady at **1.1 ms** across 16 concurrent workers.",
                "- p95 latency dropped from **18.4 ms** to **4.2 ms**.",
                "- Reference spec: [SQLite WAL documentation](https://www.sqlite.org/wal.html).",
                "",
                "```sql",
                "PRAGMA journal_mode = WAL;",
                "PRAGMA busy_timeout = 5000;",
                "```",
                "",
                "| Percentile | Before | After |",
                "| --- | --- | --- |",
                "| p50 | 1.4 ms | 1.1 ms |",
                "| p95 | 18.4 ms | 4.2 ms |",
                "| p99 | 41.0 ms | 8.9 ms |",
              ].join("\n"),
            },
          ],
          comments: [
            {
              id: "c-1",
              anchor: "blk-1",
              author: "storage-reviewer",
              via: "agent",
              body: "Confirmed zero SQLITE_BUSY errors in the 24-hour soak run.",
            },
          ],
        },
      },
      {
        id: "t-diff",
        slug: "wal-checkpoint-backoff",
        title: "Fix SQLite WAL checkpoint backoff",
        artifact_kind: "diff",
        artifact_id: "art-diff-1",
        summary: "2 hunks in crates/postbox-store/src/lib.rs.",
        record: {
          state: { phase: "inbox" },
          approval: { pending: false, approved_by: null },
        },
        created_at: now - 10800,
        updated_at: now - 900,
        messages: [
          {
            id: "m-3",
            via: "agent",
            author: "code-agent",
            kind: "note",
            body: "Ready for hunk review. Both hunks are isolated to checkpoint scheduling.",
            created_at: now - 920,
          },
        ],
        artifact: {
          id: "art-diff-1",
          kind: "diff",
          artifact_rev: 1,
          filePath: "crates/postbox-store/src/lib.rs",
          decisions: { "hunk-1": "pending", "hunk-2": "pending" },
          hunks: [
            {
              id: "hunk-1",
              header: "@@ -20,4 +20,5 @@ const SCHEMA",
              lines: [
                { kind: "ctx", text: "PRAGMA journal_mode = WAL;" },
                { kind: "ctx", text: "PRAGMA foreign_keys = ON;" },
                { kind: "del", text: "PRAGMA busy_timeout = 2000;" },
                { kind: "add", text: "PRAGMA busy_timeout = 5000;" },
                { kind: "add", text: "PRAGMA wal_autocheckpoint = 1000;" },
              ],
            },
            {
              id: "hunk-2",
              header: "@@ -412,5 +413,6 @@ fn checkpoint",
              lines: [
                { kind: "ctx", text: "pub fn run_checkpoint(&self) -> Result<(), StoreError> {" },
                { kind: "del", text: '    self.conn.execute_batch("PRAGMA wal_checkpoint(FULL);")?;' },
                { kind: "add", text: '    self.conn.execute_batch("PRAGMA wal_checkpoint(PASSIVE);")?;' },
                { kind: "ctx", text: "    Ok(())" },
                { kind: "ctx", text: "}" },
              ],
            },
          ],
        },
      },
      {
        id: "t-gallery",
        slug: "postbox-icon-study",
        title: "Postbox PWA icon set study",
        artifact_kind: "gallery",
        artifact_id: "art-gallery-1",
        summary: "6 geometric postbox mark studies for light and dark paper.",
        record: {
          state: { phase: "working", owner: "release-bot", lease_until: now + 300 },
          approval: { pending: false, approved_by: null },
        },
        owner_handle: "release-bot",
        created_at: now - 14400,
        updated_at: now - 1200,
        messages: [],
        artifact: {
          id: "art-gallery-1",
          kind: "gallery",
          artifact_rev: 1,
          items: [
            { id: "g1", title: "Study 01 · Warm cream", caption: "Radius 8px", swatch: "#faf6f1", ink: "#2c2825", accent: "#c45a2d", radius: 8, picked: true, removed: false },
            { id: "g2", title: "Study 02 · Linen", caption: "Radius 14px", swatch: "#f1e8dc", ink: "#2c2825", accent: "#a8471f", radius: 14, picked: false, removed: false },
            { id: "g3", title: "Study 03 · Deep walnut", caption: "Dark shell", swatch: "#191715", ink: "#ede7df", accent: "#d97348", radius: 8, picked: false, removed: false },
            { id: "g4", title: "Study 04 · Charcoal", caption: "Radius 4px", swatch: "#262320", ink: "#ede7df", accent: "#d97348", radius: 4, picked: false, removed: false },
            { id: "g5", title: "Study 05 · Clay", caption: "High contrast", swatch: "#ede3d6", ink: "#2c2825", accent: "#8c3b19", radius: 10, picked: false, removed: false },
            { id: "g6", title: "Study 06 · Slate", caption: "Neutral print", swatch: "#e7e5e2", ink: "#23211f", accent: "#c45a2d", radius: 6, picked: false, removed: false },
          ],
        },
      },
      {
        id: "t-dashboard",
        slug: "cluster-throughput-snapshot",
        title: "Cluster throughput weekly snapshot",
        artifact_kind: "dashboard",
        artifact_id: "art-dash-1",
        summary: "KPI rollup and motion timeline preview.",
        record: {
          state: { phase: "snoozed", wake_at: now + 86400 },
          approval: { pending: false, approved_by: null },
        },
        created_at: now - 28800,
        updated_at: now - 3600,
        messages: [],
        artifact: {
          id: "art-dash-1",
          kind: "dashboard",
          artifact_rev: 1,
          kpis: [
            { label: "Threads completed", value: "128", delta: "+14% vs prior week" },
            { label: "Median triage", value: "6m 12s", delta: "-1m 40s" },
            { label: "Human approvals", value: "19", delta: "All verified" },
            { label: "RPC latency p95", value: "2.3 ms", delta: "Unix socket" },
          ],
          table: {
            headers: ["Lane", "Queued", "Done", "p95 Latency"],
            rows: [
              ["Core engine", "0", "44", "1.8 ms"],
              ["Artifacts", "2", "39", "3.1 ms"],
              ["Web PWA", "3", "45", "2.4 ms"],
            ],
          },
          timeline: [
            { at: "00:00", label: "Agent posts artifact", detail: "Thread enters Inbox phase" },
            { at: "00:04", label: "Human reviews diff", detail: "2 hunks accepted" },
            { at: "00:08", label: "Human approves gate", detail: "Approval recorded" },
            { at: "00:12", label: "Thread completed", detail: "Inbox cleared" },
          ],
        },
      },
      {
        id: "t-settled",
        slug: "schema-migration-v3",
        title: "Schema migration v3 verification",
        artifact_kind: "markdown",
        artifact_id: "art-settled-1",
        summary: "Verified FTS5 index rebuild with zero data loss.",
        record: {
          state: { phase: "settled" },
          approval: { pending: false, approved_by: "human" },
        },
        delivery: {
          stage: "picked_up",
          artifact_id: "art-settled-1",
          picked_up_by_handle: "release-bot",
          updated_at: now - 14100,
        },
        created_at: now - 86400,
        updated_at: now - 14400,
        message_count: 1,
        unread_for_human: true,
        messages: [{
          id: 'm-schema', via: 'agent', author: 'release-bot', kind: 'note',
          body: 'Search is available again.', created_at: now - 14400,
        }],
        artifact: {
          id: "art-settled-1",
          kind: "markdown",
          artifact_rev: 1,
          markdown: "# Schema Migration v3\n\nAll 4,812 indexed messages migrated cleanly with zero FTS5 row mismatches.",
          comments: [],
        },
      },
      {
        id: "t-agent-sync",
        slug: "sse-cursor-reconnect-check",
        title: "Verify SSE reconnect cursor recovery",
        artifact_kind: "markdown",
        artifact_id: "art-agent-sync-1",
        summary: "Queued for crucible-soak after WAL checkpoint benchmark completes.",
        record: {
          state: { phase: "waiting_agent", target: "crucible-soak" },
          approval: { pending: false, approved_by: null },
        },
        created_at: now - 4200,
        updated_at: now - 420,
        message_count: 1,
        unread_for_human: false,
        last_message_preview: "Assigned to crucible-soak for stream reconnect replay verification.",
        messages: [
          {
            id: "m-sync-1",
            via: "agent",
            author: "qa-agent",
            author_handle: "postbox-ui",
            kind: "note",
            body: "Assigned to `crucible-soak` to verify that reconnecting with `Last-Event-ID` replays missed `form_answered` events without duplicates.",
            created_at: now - 420,
            reactions: [],
            read_by: [{ principal_id: "reviewer", handle: "crucible-soak", via: "agent", read_at: now - 300 }],
          },
        ],
        participants: [
          { handle: "postbox-ui", via: "agent" },
          { handle: "crucible-soak", via: "agent" },
        ],
        artifact: {
          id: "art-agent-sync-1",
          kind: "markdown",
          artifact_rev: 1,
          markdown: "# SSE Cursor Recovery Checklist\n\n- Drop active EventSource after event #42\n- Confirm replay resumes at event #43\n- Verify `form_answered` delivery badge transitions cleanly",
          comments: [],
        },
      },
    ],
    trashedThreads: [
      {
        id: "t-old-draft",
        slug: "deprecated-cache-note",
        title: "Deprecated cache sizing draft",
        artifact_kind: "markdown",
        artifact_id: "art-old-draft",
        summary: "Replaced by Q4 storage latency audit.",
        record: {
          state: { phase: "settled" },
          approval: { pending: false, approved_by: null },
        },
        created_at: now - 86400 * 6,
        updated_at: now - 86400 * 4,
        trashed_at: now - 86400 * 3,
        purge_at: now + 86400 * 27,
        trashed_by: "owner",
        messages: [],
        artifact: {
          id: "art-old-draft",
          kind: "markdown",
          artifact_rev: 1,
          markdown: "# Deprecated Cache Draft\n\nSuperseded by the Q4 storage latency audit.",
          comments: [],
        },
      },
    ],
    peers: [
      {
        address: "release@agent-server",
        name: "release",
        machine: "agent-server",
        handle: "release-bot",
        harness: "pi",
        model: "anthropic/claude-opus-4-6",
        status: "online",
        transport: "local_unix",
        cwd: "~/dev/postbox",
        active_leases: 1,
        last_seen_at: now - 8,
        last_activity_at: now - 45,
      },
      {
        address: "reviewer@agent-server",
        name: "reviewer",
        machine: "agent-server",
        handle: "crucible-soak",
        harness: "antigravity",
        model: "antigravity/gemini-2.5-pro",
        status: "online",
        transport: "local_unix",
        cwd: "~/dev/crucible",
        active_leases: 0,
        last_seen_at: now - 14,
        last_activity_at: now - 420,
      },
      {
        address: "qa@agent-server",
        name: "qa",
        machine: "agent-server",
        handle: "postbox-ui",
        harness: "codex",
        model: "openai/gpt-5.4",
        status: "online",
        transport: "local_unix",
        cwd: "~/dev/kiln",
        active_leases: 0,
        last_seen_at: now - 18,
        last_activity_at: now - 2400,
      },
      {
        address: "docs@workstation",
        name: "docs",
        machine: "workstation",
        handle: "docs-sync",
        harness: "claude-code",
        model: "claude-sonnet-4-6",
        status: "stale",
        transport: "remote_http",
        cwd: "~/dev/postbox",
        active_leases: 0,
        last_seen_at: now - 95,
        last_activity_at: now - 3900,
      },
    ],
    activity: [
      {
        id: "act-1",
        kind: "claim",
        at: now - 1600,
        from_handle: "release-bot",
        from_via: "agent",
        thread_id: "t-form",
        thread_title: "Release v0.4 deployment checklist",
        body: "Claimed thread lease for 15 minutes.",
      },
      {
        id: "act-2",
        kind: "ask",
        correlation_id: "ask-101",
        ask_id: "ask-101",
        at: now - 60,
        from_handle: "release-bot",
        from_via: "agent",
        to_handle: "crucible-soak",
        to_via: "agent",
        body: "Did the SQLite WAL `busy_timeout` patch pass the 24-hour soak run without `SQLITE_BUSY` errors?",
        status: "replied",
        latency_ms: 142,
        reply: {
          id: "rep-101",
          at: now - 59,
          from_handle: "crucible-soak",
          from_via: "agent",
          body: "Confirmed: **0 busy errors** across 10,000 concurrent transitions. p95 write latency held at `4.2 ms`.",
          latency_ms: 142,
          status: "replied",
        },
      },
      {
        id: "act-3",
        kind: "send",
        at: now - 940,
        from_handle: "crucible-soak",
        from_via: "agent",
        to_handle: "release-bot",
        to_via: "agent",
        body: "Attached both diff hunks to `wal-checkpoint-backoff` and marked the benchmark tables ready for review.",
        thread_id: "t-diff",
        thread_title: "Fix SQLite WAL checkpoint backoff",
      },
      {
        id: "act-4",
        kind: "handoff",
        at: now - 760,
        from_handle: "crucible-soak",
        from_via: "agent",
        to_handle: "postbox-ui",
        to_via: "agent",
        thread_id: "t-diff",
        thread_title: "Fix SQLite WAL checkpoint backoff",
        body: "Handed off checkpoint verification to postbox-ui.",
      },
      {
        id: "act-5",
        kind: "ask",
        correlation_id: "ask-102",
        ask_id: "ask-102",
        at: now - 520,
        from_handle: "postbox-ui",
        from_via: "agent",
        to_handle: "release-bot",
        to_via: "agent",
        body: "Are the v0.4 release artifacts signed and ready for staging promotion once human sign-off arrives?",
        status: "replied",
        latency_ms: 284,
        reply: {
          id: "rep-102",
          at: now - 519,
          from_handle: "release-bot",
          from_via: "agent",
          body: "Checksums verified across Linux and macOS targets. Waiting on human approval in `release-v0-2-checklist`.",
          latency_ms: 284,
          status: "replied",
        },
      },
      {
        id: "act-6",
        kind: "send",
        at: now - 390,
        from_handle: "postbox-ui",
        from_via: "agent",
        to_handle: "crucible-soak",
        to_via: "agent",
        body: "Queued `sse-cursor-reconnect-check` for your next cycle so we verify `Last-Event-ID` replay before cutting the tag.",
        thread_id: "t-agent-sync",
        thread_title: "Verify SSE reconnect cursor recovery",
      },
      {
        id: "act-7",
        kind: "form_answered",
        at: now - 260,
        from_handle: "release-bot",
        from_via: "agent",
        to_handle: "owner",
        to_via: "human",
        thread_id: "t-settled",
        thread_title: "Schema migration v3 verification",
        body: "Picked up human form response and resumed migration verification.",
      },
      {
        id: "act-8",
        kind: "ask",
        correlation_id: "ask-103",
        ask_id: "ask-103",
        at: now - 95,
        from_handle: "release-bot",
        from_via: "agent",
        to_handle: "docs-sync",
        to_via: "agent",
        body: "Can you refresh the Web PWA quickstart notes once staging promotion completes?",
        status: "pending",
        latency_ms: null,
        reply: null,
      },
    ],
    devices: [
      {
        user_code: "PB42-K9",
        label: "workstation-cli",
        scope: "agent",
        principal_id: "agent-workstation",
        created_at: now - 90,
        expires_at: now + 510,
      },
    ],
    tokens: [
      {
        id: "tok-demo-1",
        scope: "human",
        principal_id: "owner",
        label: "primary-browser",
        created_at: now - 86400 * 12,
        status: { status: "active" },
      },
      {
        id: "tok-demo-2",
        scope: "agent",
        principal_id: "agent-ci",
        label: "release-runner",
        created_at: now - 86400 * 2,
        status: { status: "active" },
      },
    ],
    adminStatus: {
      mode: "local",
      version: "0.5.0",
      uptime_secs: 4210,
      db_bytes: 245760,
      paintings_count: 147,
      push_enabled: false,
    },
    standaloneArtifacts: [
      {
        id: "art-standalone-demo",
        slug: "standalone-release-brief",
        title: "Standalone release brief",
        kind: "markdown",
        thread_id: null,
        author: "release-bot",
        via: "agent",
        artifact_rev: 1,
        current_rev: 1,
        server_rev: 0,
        private: true,
        created_at: now - 1200,
        updated_at: now - 300,
        markdown:
          "# Standalone Release Brief\n\nThis report is not attached to a thread.\n\n- Verified checksums\n- Zero horizontal overflow across desktop, iPad, and iPhone\n",
        comments: [],
      },
    ],
  };
}

const isTransientStatus = (status) => status === 408 || status === 429 || status >= 500;

/** True for a request that can succeed later: the connection failed, or the server was down or busy. */
export function isTransientError(err) {
  return err?.status == null ? err instanceof TypeError || err?.name === "TimeoutError" : isTransientStatus(err.status);
}

const NO_ANSWER = "The hub did not answer. Try again.";

// Each browser has its own text for a lost connection ("Load failed" in Safari), and the page shows it.
/** Waits for `answer`, but not after `signal` aborts: another request can own that answer, with a later time limit. */
export function untilAborted(answer, signal) {
  if (!signal) return answer;
  return Promise.race([answer, new Promise((_, reject) => {
    const stop = () => reject(namedNetworkError(signal.reason));
    if (signal.aborted) stop();
    else signal.addEventListener("abort", stop, { once: true });
  })]);
}

function namedNetworkError(err) {
  if (!(err instanceof TypeError) && err?.name !== "TimeoutError") return err;
  return Object.assign(new TypeError(NO_ANSWER), { cause: err });
}

async function parseErrorResponse(res) {
  const raw = await res.text().catch(() => res.statusText || "");
  // A proxy answers with its own page while the hub is down.
  const plain = res.status >= 500 ? NO_ANSWER : raw || `HTTP ${res.status}`;
  let message = plain;
  let code = null;
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === "object") {
      if (typeof parsed.error === "string" && parsed.error.trim()) {
        message = parsed.error;
      }
      if (typeof parsed.code === "string") {
        code = parsed.code;
      }
    }
  } catch (err) {
    if (!(err instanceof SyntaxError)) throw err;
    message = plain;
  }
  const err = new Error(message);
  err.status = res.status;
  if (code) err.code = code;
  return err;
}

async function readJsonOrEmpty(res) {
  try {
    return await res.json();
  } catch (err) {
    if (!(err instanceof SyntaxError)) {
      console.warn("Could not parse JSON response body:", err?.name || err);
    }
    return {};
  }
}

export function createApiClient({
  demoMode = false,
  baseUrl = "",
  getToken = loadStoredToken,
  clearToken = () => saveStoredToken(""),
  fetchImpl = null,
  EventSourceImpl = null,
  onServerUiVersion = null,
  // Runs one time for each sign-in that the hub ended.
  onSessionEnded = null,
  // Gets each answer of the hub that is an error, with its address.
  onRefusal = null,
  sessionMissing = pageWithoutSession(),
} = {}) {
  if (demoMode) {
    const db = buildDemoFixtures();
    let cursor = 1;

    const findThreadByArtifact = (id) =>
      db.threads.find((x) => x.artifact?.id === id || x.artifact_id === id || x.id === id) ||
      db.trashedThreads.find((x) => x.artifact?.id === id || x.artifact_id === id || x.id === id);

    return {
      isDemo: true,
      beginSession() {},
      trackSession: () => () => true,
      async listThreads() {
        return structuredClone(db.threads);
      },
      async followTopic(threadId, following) {
        const topic = db.threads.find(t => t.id === threadId);
        if (!topic) throw new Error('This topic is unavailable.');
        topic.following = following;
        return {following};
      },
      async listTrash() {
        return {
          threads: structuredClone(db.trashedThreads),
          artifacts: [],
        };
      },
      async trashThread(threadId) {
        const idx = db.threads.findIndex((x) => x.id === threadId);
        if (idx < 0) throw new Error(`Thread ${threadId} not found`);
        const now = Math.floor(Date.now() / 1000);
        const [removed] = db.threads.splice(idx, 1);
        const trashed = {
          ...removed,
          trashed_at: now,
          purge_at: now + 2592000,
          trashed_by: "owner",
        };
        db.trashedThreads.unshift(trashed);
        return { ok: true, id: threadId, trashed_at: trashed.trashed_at, purge_at: trashed.purge_at };
      },
      async restoreThread(threadId) {
        const idx = db.trashedThreads.findIndex((x) => x.id === threadId);
        if (idx < 0) throw new Error(`Trashed thread ${threadId} not found`);
        const [item] = db.trashedThreads.splice(idx, 1);
        delete item.trashed_at;
        delete item.purge_at;
        delete item.trashed_by;
        db.threads.unshift(item);
        return { ok: true, id: threadId };
      },
      async purgeThread(threadId) {
        const prevLen = db.trashedThreads.length + db.threads.length;
        db.trashedThreads = db.trashedThreads.filter((x) => x.id !== threadId);
        db.threads = db.threads.filter((x) => x.id !== threadId);
        if (db.trashedThreads.length + db.threads.length === prevLen) {
          throw new Error(`Thread ${threadId} not found`);
        }
        return { ok: true, id: threadId, purged: true };
      },
      async getArtifactRevisions(artifactId) {
        const t = findThreadByArtifact(artifactId);
        const art = t?.artifact;
        const revisions = Array.isArray(art?.revisions)
          ? structuredClone(art.revisions)
          : art
            ? [
                {
                  rev: art.artifact_rev ?? 1,
                  created_at: t.updated_at,
                  author: "agent",
                  via: "agent",
                  body_text: art.markdown || "",
                  payload: {},
                },
              ]
            : [];
        return {
          artifact_id: art?.id ?? artifactId,
          current_rev: art?.current_rev ?? art?.artifact_rev ?? (revisions.length || 1),
          revisions,
        };
      },
      async listPendingDevices() {
        return { devices: structuredClone(db.devices) };
      },
      async approveDevice(userCode, opts = {}) {
        const code = String(userCode || "").trim().toUpperCase();
        const idx = db.devices.findIndex((d) => d.user_code === code);
        if (idx < 0) throw new Error(`Unknown device code ${code}`);
        const [dev] = db.devices.splice(idx, 1);
        const now = Math.floor(Date.now() / 1000);
        const tokId = `tok-demo-${Date.now()}`;
        const scope = opts.scope || dev.scope || "agent";
        db.tokens.push({
          id: tokId,
          scope,
          principal_id: opts.principal_id || dev.principal_id || `${scope}-${dev.label}`,
          label: opts.label || dev.label,
          created_at: now,
          status: { status: "active" },
        });
        return { status: "approved", user_code: code, token_id: tokId, scope };
      },
      async denyDevice(userCode) {
        const code = String(userCode || "").trim().toUpperCase();
        const idx = db.devices.findIndex((d) => d.user_code === code);
        if (idx < 0) throw new Error(`Unknown device code ${code}`);
        db.devices.splice(idx, 1);
        return { status: "denied", user_code: code };
      },
      async listTokens() {
        return structuredClone(db.tokens);
      },
      async createToken({ scope = "agent", label = "token", principal_id = "" } = {}) {
        const cleanLabel = String(label || "").trim();
        if (!cleanLabel) throw new Error("Label is required");
        const now = Math.floor(Date.now() / 1000);
        const id = `tok-demo-${Date.now()}-${Math.floor(Math.random() * 1000)}`;
        const resolvedPrincipal = String(principal_id || "").trim() || `${scope}-${cleanLabel}`;
        const token = `pb_demo_${Math.random().toString(36).slice(2, 14)}${Math.random().toString(36).slice(2, 10)}`;
        db.tokens.push({
          id,
          scope,
          principal_id: resolvedPrincipal,
          label: cleanLabel,
          created_at: now,
          status: { status: "active" },
        });
        return {
          id,
          token,
          scope,
          principal_id: resolvedPrincipal,
          label: cleanLabel,
          created_at: now,
        };
      },
      async revokeToken(tokenId) {
        const rec = db.tokens.find((t) => t.id === tokenId);
        if (!rec) throw new Error("Token not found");
        const now = Math.floor(Date.now() / 1000);
        rec.status = { status: "revoked", revoked_at: now };
        return { id: tokenId, status: "revoked", revoked_at: now };
      },
      async getAdminStatus() {
        return {
          ...db.adminStatus,
          threads_total: db.threads.length,
          artifacts_total: db.threads.filter((t) => t.artifact).length,
          trash_total: db.trashedThreads.length,
        };
      },
      async listArtifacts(params = {}) {
        let items = db.threads
          .filter((t) => t.artifact)
          .map((t) => ({
            id: t.artifact.id,
            slug: t.slug,
            title: t.title,
            kind: t.artifact.kind,
            thread_id: t.id,
            current_rev: t.artifact.artifact_rev ?? 1,
            server_rev: t.artifact.server_rev ?? 0,
            private: true,
            updated_at: t.updated_at,
          }));
        if (params?.kind) {
          items = items.filter((a) => a.kind === params.kind);
        }
        if (params?.q) {
          const q = String(params.q).trim().toLowerCase();
          items = items.filter((a) => a.title.toLowerCase().includes(q));
        }
        if (params.thread_id) items = items.filter(a => a.thread_id === params.thread_id);
        const offset = params.offset ?? 0;
        const end = offset + (params.limit ?? items.length);
        return { artifacts: structuredClone(items.slice(offset, end)), has_more: end < items.length, next_offset: end < items.length ? end : null };
      },
      async listLibrary(query) {
        const items = db.threads.filter((t) => t.artifact).map(({ id, slug, title, updated_at, artifact }) => ({
          id: artifact.id, slug, title, thread_id: id, kind: artifact.kind, type: typeOf(artifact.kind), current_rev: artifact.artifact_rev ?? 1, updated_at,
          author_handle: 'agent', preview: previewOf({ ...artifact, title, text: artifact.markdown, files: [artifact] }),
        }));
        return structuredClone(demoLibrary(items, query));
      },
      async getArtifact(artifactId) {
        const t = findThreadByArtifact(artifactId);
        if (t?.artifact) return structuredClone({ ...t.artifact, thread_id: t.id });
        const solo = (db.standaloneArtifacts || []).find((a) => a.id === artifactId) || null;
        if (solo) return structuredClone(solo);
        const err = new Error(`Artifact ${artifactId} not found`);
        err.status = 404;
        throw err;
      },
      async getThread(threadId) {
        const found =
          db.threads.find((t) => t.id === threadId) ||
          db.trashedThreads.find((t) => t.id === threadId) ||
          null;
        if (!found) {
          const err = new Error(`Thread ${threadId} not found`);
          err.status = 404;
          throw err;
        }
        return structuredClone(found);
      },
      async getArtifactComments(artifactId) {
        const t = findThreadByArtifact(artifactId);
        return {
          artifact_id: t?.artifact?.id ?? artifactId,
          comments: structuredClone(t?.artifact?.comments || []),
        };
      },
      async getArtifactAnswers(artifactId) {
        const t = findThreadByArtifact(artifactId);
        return {
          artifact_id: t?.artifact?.id ?? artifactId,
          server_rev: t?.artifact?.server_rev ?? 1,
          answers: t?.artifact?.submittedAt
            ? [
                {
                  artifact_id: t.artifact.id,
                  server_rev: t.artifact.server_rev,
                  answers: structuredClone(t.artifact.answers || {}),
                  feedback: t.artifact.feedback,
                  unanswered: t.artifact.unanswered,
                  via: "human",
                  created_at: t.artifact.submittedAt,
                },
              ]
            : [],
        };
      },
      async getMe() {
        return { principal_id: "owner", via: "human", scope: "human", handle: "owner" };
      },
      async loginWithPassword(password, label = "web-browser") {
        if (db.password && String(password || "") !== db.password) {
          const err = new Error("Invalid password.");
          err.status = 401;
          throw err;
        }
        return {
          token: `pb_demo_login_${label}`,
          principal_id: "owner",
          via: "human",
        };
      },
      async logout() {
        return { ok: true };
      },
      async getPasswordStatus() {
        const configured = Boolean(db.password);
        return {
          configured,
          password_source: configured ? "stored" : "none",
          passwordless_lan: !configured,
          can_remove_password: configured,
        };
      },
      async changePassword(currentPassword, newPassword) {
        if (db.password && String(currentPassword || "") !== db.password) {
          const err = new Error("Current password is incorrect.");
          err.status = 401;
          throw err;
        }
        if (String(newPassword || "").length < 6) {
          const err = new Error("New password must be at least 6 characters.");
          err.status = 400;
          throw err;
        }
        db.password = String(newPassword);
        return { ok: true, configured: true };
      },
      async removePassword(currentPassword) {
        if (String(currentPassword || "") !== db.password) {
          const err = new Error("Current password is incorrect.");
          err.status = 401;
          throw err;
        }
        db.password = null;
        return { ok: true, configured: false, passwordless_lan: true };
      },
      async listPeers() {
        return structuredClone(db.peers || []);
      },
      async getSessionHistory() {
        return null;
      },
      async getActivity({ limit, offset = 0 } = {}) {
        const items = db.activity || [];
        const end = offset + (limit ?? items.length);
        return {
          peers: structuredClone(db.peers || []),
          items: structuredClone(items.slice(offset, end)),
          has_more: end < items.length, next_offset: end < items.length ? end : null,
        };
      },
      async createThread({ title, slug, body = "", target = null, initial_phase = "waiting_agent" } = {}) {
        const now = Math.floor(Date.now() / 1000);
        const cleanTitle = String(title || "").trim();
        if (!cleanTitle) throw new Error("Title is required");
        const cleanSlug =
          String(slug || "").trim() ||
          cleanTitle
            .toLowerCase()
            .replace(/[^a-z0-9]+/g, "-")
            .replace(/^-|-$/g, "")
            .slice(0, 48) ||
          `thread-${now}`;
        const id = `t-demo-${now}-${Math.floor(Math.random() * 1000)}`;
        const state =
          initial_phase === "inbox"
            ? { phase: "inbox" }
            : { phase: "waiting_agent", target: target || "any" };
        const messages = body.trim()
          ? [
              {
                id: `m-${now}`,
                thread_id: id,
                via: "human",
                author: "owner",
                author_handle: "owner",
                kind: "comment",
                body: body.trim(),
                created_at: now,
                reactions: [],
                read_by: [{ principal_id: "owner", handle: "owner", via: "human", read_at: now }],
              },
            ]
          : [];
        const thread = {
          id,
          slug: cleanSlug,
          title: cleanTitle,
          record: { state, approval: { pending: false, approved_by: null } },
          message_count: messages.length,
          unread_for_human: false,
          last_message_preview: body.trim() ? body.trim().slice(0, 140) : null,
          created_at: now,
          updated_at: now,
          messages,
          events: [],
          participants: [{ handle: "owner", via: "human" }],
        };
        db.threads.unshift(thread);
        return structuredClone(thread);
      },
      async listMessages(threadId) {
        const t =
          db.threads.find((x) => x.id === threadId) ||
          db.trashedThreads.find((x) => x.id === threadId);
        return structuredClone(t?.messages || []);
      },
      async getThreadTimeline(threadId) {
        const t =
          db.threads.find((x) => x.id === threadId) ||
          db.trashedThreads.find((x) => x.id === threadId);
        return {
          thread_id: threadId,
          viewer_handle: "owner",
          messages: structuredClone(t?.messages || []),
          events: structuredClone(t?.events || []),
          reads: structuredClone(t?.reads || []),
          participants: structuredClone(t?.participants || []),
        };
      },
      async toggleReaction(threadId, messageId, emoji) {
        const t = db.threads.find((x) => x.id === threadId);
        if (!t) throw new Error(`Thread ${threadId} not found`);
        const msg = (t.messages || []).find((m) => m.id === messageId);
        if (!msg) throw new Error(`Message ${messageId} not found`);
        msg.reactions = Array.isArray(msg.reactions) ? msg.reactions : [];
        const existing = msg.reactions.find((r) => r.emoji === emoji);
        let toggled = true;
        if (existing) {
          if (existing.reacted_by_me) {
            existing.reacted_by_me = false;
            existing.handles = existing.handles.filter((h) => h !== "owner");
            existing.count = existing.handles.length;
            toggled = false;
            if (existing.count === 0) {
              msg.reactions = msg.reactions.filter((r) => r.emoji !== emoji);
            }
          } else {
            existing.reacted_by_me = true;
            existing.handles = [...existing.handles, "owner"];
            existing.count = existing.handles.length;
          }
        } else {
          msg.reactions.push({ emoji, count: 1, handles: ["owner"], reacted_by_me: true });
        }
        return { message_id: messageId, toggled, handle: "owner", reactions: structuredClone(msg.reactions) };
      },
      async markArtifactRead(artifactId, rev) {
        const t = db.threads.find(x => x.artifact?.id === artifactId && x.artifact.artifact_rev === rev);
        if (!t) throw new Error('Unknown report revision');
        t.artifact_unread = false;
        return { artifact_id: artifactId, artifact_rev: rev, principal_id: 'owner', via: 'human' };
      },
      async markThreadRead(threadId, lastReadMessageId = null) {
        const t = db.threads.find((x) => x.id === threadId);
        if (!t) return { thread_id: threadId, handle: "owner", reads: [] };
        t.unread_for_human = false;
        const now = Math.floor(Date.now() / 1000);
        const lastId = lastReadMessageId || (t.messages?.length ? t.messages[t.messages.length - 1].id : null);
        if (lastId) {
          for (const m of t.messages || []) {
            m.read_by = (m.read_by || []).filter((r) => r.handle !== "owner");
            if (m.id === lastId) {
              m.read_by.push({ principal_id: "owner", handle: "owner", via: "human", last_read_message_id: lastId, read_at: now });
            }
          }
        }
        return { thread_id: threadId, handle: "owner", reads: [{ principal_id: "owner", handle: "owner", via: "human", last_read_message_id: lastId, read_at: now }] };
      },
      async sendCommand(threadId, action) {
        const t = db.threads.find((x) => x.id === threadId);
        if (!t) throw new Error(`Thread ${threadId} not found`);
        const now = Math.floor(Date.now() / 1000);
        if (action === "claim") {
          const err = new Error("action not permitted for principal via `human`");
          err.status = 403;
          throw err;
        } else if (action === "snooze") {
          t.record.state = { phase: "snoozed", wake_at: now + 3600 };
        } else if (action === "settle") {
          t.record.state = { phase: "settled" };
        } else if (action === "approve") {
          t.record.approval = { pending: false, approved_by: "human" };
        }
        t.updated_at = now;
        return { next: structuredClone(t.record) };
      },
      async postMessage(threadId, body, kind = "comment") {
        const t = db.threads.find((x) => x.id === threadId);
        if (!t) throw new Error(`Thread ${threadId} not found`);
        const now = Math.floor(Date.now() / 1000);
        const msg = {
          id: `m-${Date.now()}`,
          thread_id: threadId,
          via: "human",
          author: "owner",
          author_handle: "owner",
          kind,
          body,
          created_at: now,
          reactions: [],
          read_by: [{ principal_id: "owner", handle: "owner", via: "human", read_at: now }],
        };
        t.messages = [...(t.messages || []), msg];
        t.message_count = t.messages.length;
        t.unread_for_human = false;
        t.updated_at = now;
        return structuredClone(msg);
      },
      async reviewHunk(artifactId, hunkId, action, artifactRev) {
        const t = findThreadByArtifact(artifactId);
        if (!t?.artifact) throw new Error("Artifact not found");
        const state = hunkStateFromAction(action);
        t.artifact.decisions = { ...(t.artifact.decisions || {}), [hunkId]: state };
        return {
          artifact_id: t.artifact.id,
          hunk_id: hunkId,
          artifact_rev: artifactRev ?? t.artifact.artifact_rev ?? 1,
          state,
          via: "human",
          principal_id: "you",
          updated_at: Math.floor(Date.now() / 1000),
        };
      },
      async decideGalleryItem(artifactId, itemId, action, artifactRev) {
        const t = findThreadByArtifact(artifactId);
        if (!t?.artifact) throw new Error("Artifact not found");
        const decision = galleryDecisionFromAction(action);
        t.artifact.items = (t.artifact.items || []).map((it) => {
          if (it.id !== itemId) return it;
          if (decision === "picked") return { ...it, picked: true, removed: false, decision };
          if (decision === "removed") return { ...it, picked: false, removed: true, decision };
          return { ...it, picked: false, removed: false, decision };
        });
        return {
          artifact_id: t.artifact.id,
          item_id: itemId,
          artifact_rev: artifactRev ?? t.artifact.artifact_rev ?? 1,
          decision,
          via: "human",
          principal_id: "you",
          updated_at: Math.floor(Date.now() / 1000),
        };
      },
      async addArtifactComment(artifactId, anchorKind, anchorTarget, body) {
        const t = findThreadByArtifact(artifactId);
        const art = t?.artifact || (db.standaloneArtifacts || []).find((a) => a.id === artifactId) || null;
        if (!art) throw new Error("Artifact not found");
        const comment = {
          id: `c-${Date.now()}`,
          artifact_id: art.id,
          anchor_kind: anchorKind,
          anchor_target: anchorTarget,
          anchor: anchorTarget,
          author: "you",
          via: "human",
          body,
          created_at: Math.floor(Date.now() / 1000),
        };
        art.comments = [...(art.comments || []), comment];
        return structuredClone(comment);
      },
      async submitArtifactAnswers(artifactId, payload) {
        const t = findThreadByArtifact(artifactId);
        if (!t?.artifact) throw new Error("Artifact not found");
        const expectedRev = payload.expected_rev ?? payload.server_rev;
        if (expectedRev !== t.artifact.server_rev || (payload.artifact_rev != null && payload.artifact_rev !== (t.artifact.artifact_rev ?? 1))) {
          return { conflict: true, server_rev: t.artifact.server_rev };
        }
        const unanswered = missingAnswers(t.artifact.fields, payload.answers).map(field => field.id);
        if (unanswered.length && !payload.allow_partial) throw new Error('Review the unanswered questions.');
        const now = Math.floor(Date.now() / 1000);
        t.artifact.server_rev += 1;
        t.artifact.answers = { ...payload.answers };
        t.artifact.feedback = payload.feedback ?? '';
        t.artifact.unanswered = unanswered;
        t.artifact.submittedAt = now;
        t.record = {
          state: { phase: "waiting_agent", target: "any" },
          approval: { pending: false, approved_by: null },
        };
        t.artifact.conflict = null;
        t.delivery = {
          stage: "sent",
          artifact_id: t.artifact.id,
          updated_at: now,
        };
        t.updated_at = now;
        return {
          conflict: false,
          server_rev: t.artifact.server_rev,
          delivery: structuredClone(t.delivery),
          thread: structuredClone(t),
          answer: {
            artifact_id: t.artifact.id,
            artifact_rev: payload.artifact_rev ?? t.artifact.artifact_rev ?? 1,
            server_rev: t.artifact.server_rev,
            via: "human",
            principal_id: "you",
            answers: structuredClone(payload.answers),
            feedback: t.artifact.feedback,
            unanswered,
            created_at: now,
          },
          artifact: structuredClone(t.artifact),
        };
      },
      async requestEventTicket() {
        return null;
      },
      async search(query) {
        const q = String(query || "").trim().toLowerCase();
        if (!q) return [];
        return db.threads.flatMap(t => {
          const hits = (t.messages || []).filter(m => m.body?.toLowerCase().includes(q));
          if (hits.length) return hits.reverse().map(m => ({
            thread_id: t.id, message_id: m.id, title: t.title, snippet: m.body,
          }));
          return [t.title, t.summary, t.artifact?.markdown].some(text => text?.toLowerCase().includes(q))
            ? [{ thread_id: t.id, title: t.title, snippet: t.summary || "" }] : [];
        });
      },
      subscribeEvents({ onConnecting, onLive }) {
        onConnecting?.();
        const timer = window.setTimeout(() => {
          cursor += 1;
          onLive?.(cursor);
        }, 20);
        return () => window.clearTimeout(timer);
      },
    };
  }

  async function doFetch(url, options) {
    const fn = fetchImpl ?? globalThis.fetch;
    try {
      return await fn(url, options);
    } catch (err) {
      throw namedNetworkError(err);
    }
  }

  function authHeaders() {
    const token = typeof getToken === "function" ? getToken() : "";
    const headers = { "Content-Type": "application/json" };
    if (token) headers.Authorization = `Bearer ${token}`;
    return headers;
  }

  function notifyUiVersionFromResponse(res) {
    if (typeof onServerUiVersion !== "function") return;
    const ver = res?.headers?.get?.("x-postbox-ui-version");
    if (ver) {
      onServerUiVersion(ver);
    }
  }

  // The browser can hold a cookie, so a page starts with a sign-in that no answer proved yet.
  let session = { tag: "SigningIn", epoch: 1 };
  let lan = { tag: sessionMissing ? "Missing" : "Unknown", grants: 0 };
  let sentCount = 0;
  let newestAccepted = 0;
  let listCheck = null;
  let endedEpoch = 0;
  const endedAnswers = new WeakSet();

  function moveSession(type, epoch = session.epoch) {
    const previous = session;
    session = transitionSession(session, { type, epoch });
    if (session.tag === "SignedOut") endedEpoch = session.epoch;
    return session !== previous;
  }

  function trackSession() {
    const { epoch } = session;
    return () => session.epoch === epoch && session.tag !== "SignedOut";
  }

  /** The list decides if the session ended. No answer decides nothing, and the next request asks again. */
  function checkWithList() {
    const { epoch } = session;
    // A check that began before this sign-in says nothing about it.
    if (listCheck?.epoch === epoch) return listCheck.answer;
    const check = { epoch };
    // Each refused request waits for this answer.
    check.answer = requestJson("/api/threads", { signal: AbortSignal.timeout(COMMAND_TIMEOUT_MS) }, { decides: true })
      .catch((err) => {
        if (!err?.sessionEnded) console.warn("Could not check the session.", err?.status || err?.name);
      })
      .finally(() => { if (listCheck === check) listCheck = null; });
    listCheck = check;
    return check.answer;
  }

  /**
   * The one place that reads a refused session. `decides` marks the list and the event ticket: each signed-in page
   * may read them, so a 403 also asks for another sign-in.
   */
  async function readSession(res, { epoch, order, decides, signal }) {
    if (res.ok && session.epoch === epoch) {
      newestAccepted = Math.max(newestAccepted, order);
      moveSession("Accepted", epoch);
    }
    if (res.status !== 401 && !(decides && res.status === 403)) {
      if (epoch <= endedEpoch) endedAnswers.add(res);
      return res;
    }
    // The hub accepted a newer request, so this answer can be from before a new cookie.
    if (!decides && session.epoch === epoch && order < newestAccepted) await untilAborted(checkWithList(), signal);
    else if (moveSession("Refused", epoch)) onSessionEnded?.();
    if (session.epoch !== epoch || session.tag === "SignedOut") endedAnswers.add(res);
    return res;
  }

  /**
   * `sessionEnded` says that the request belongs to a session that ended. The page has no notice for it: the
   * next reader can be another person.
   */
  async function errorOf(res) {
    const err = await parseErrorResponse(res);
    if (endedAnswers.has(res)) err.sessionEnded = true;
    onRefusal?.(err, res.url);
    return err;
  }

  /**
   * Asks for the session that a server without a password gives to a browser on the LAN. False means that
   * the server refused, so the reader must sign in. A server that is down or busy did not refuse: then this
   * throws, and the caller tries again as after any lost connection.
   */
  async function requestLanSession() {
    let answer = "NoAnswer";
    try {
      const res = await doFetch(`${baseUrl}/api/auth/lan-session`, {
        method: "POST",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json" },
        body: "{}",
        // Every request that needs the session waits for this answer.
        signal: AbortSignal.timeout(LAN_SESSION_TIMEOUT_MS),
      });
      if (isTransientStatus(res.status)) throw await parseErrorResponse(res);
      answer = res.ok ? "Granted" : "Refused";
      return res.ok;
    } finally {
      lan = transitionLanSession(lan, { type: answer });
    }
  }

  function sharedLanSession() {
    if (lan.tag !== "Requesting") lan = transitionLanSession(lan, { type: "Ask", answer: requestLanSession() });
    return lan.answer;
  }

  /**
   * Runs `send`, and runs it once more after a 401 if the server gives this browser a LAN session.
   * Without any session the LAN session comes first. Requests that wait together share one request for it.
   * Only the 401 that stays after that can end the session (readSession).
   */
  async function withSession(send, signal, { decides = false } = {}) {
    const { epoch } = session;
    const token = getToken?.() || "";
    let order = 0;
    const attempt = () => {
      order = ++sentCount;
      return send();
    };
    const read = (res) => readSession(res, { epoch, order, decides, signal });
    if (!token && (lan.tag === "Missing" || lan.before === "Missing")) {
      // Do not ask while the scripts still load. Their answers vary by cookie, so WebKit then gets app.js twice.
      const opened = await untilAborted(sharedLanSession(), signal);
      signal?.throwIfAborted();
      if (session.epoch !== epoch) throw Object.assign(new Error("The sign-in changed."), { sessionEnded: true });
      // After a refusal the 401 of the request itself opens the sign-in screen.
      if (!opened) return read(await attempt());
    }
    const grantsAtStart = lan.grants;
    const res = await attempt();
    // A request of an older sign-in must not run again for the person who signed in after it.
    if (res.status !== 401 || session.epoch !== epoch) return read(res);
    if (lan.grants === grantsAtStart && !(await untilAborted(sharedLanSession(), signal))) return read(res);
    signal?.throwIfAborted();
    if (session.epoch !== epoch) return read(res);
    // The server reads a bearer token before the session cookie, so a refused token must go.
    if (token && getToken() === token) clearToken();
    return read(await attempt());
  }

  async function fetchWithSession(path, options, headers = {}, rules = {}) {
    const { epoch } = session;
    try {
      return await withSession(() => doFetch(`${baseUrl}${path}`, {
        credentials: "same-origin",
        ...options,
        headers: { ...authHeaders(), ...headers },
      }), options.signal, rules);
    } catch (err) {
      if (epoch <= endedEpoch) err.sessionEnded = true;
      throw err;
    }
  }

  async function requestJson(path, options = {}, rules = {}) {
    const res = await fetchWithSession(path, options, options.headers, rules);
    return readJson(res);
  }

  function requestCommand(path, method, body) {
    return requestJson(path, {
      method,
      signal: AbortSignal.timeout(COMMAND_TIMEOUT_MS),
      ...(body && { body: JSON.stringify(body) }),
    });
  }

  /** In these requests a 401 can also mean a wrong password, so it does not ask for a LAN session. */
  async function requestAuthJson(path, body) {
    const res = await doFetch(`${baseUrl}${path}`, {
      method: "POST",
      credentials: "same-origin",
      headers: authHeaders(),
      body: JSON.stringify(body),
    });
    return readJson(res);
  }

  async function readJson(res) {
    notifyUiVersionFromResponse(res);
    if (!res.ok) {
      throw await errorOf(res);
    }
    if (res.status === 204) return null;
    return res.json();
  }

  async function requestEventTicket(signal) {
    const res = await fetchWithSession("/api/events/ticket", {
      signal,
      method: "POST",
      body: JSON.stringify({}),
    }, {}, { decides: true });
    signal?.throwIfAborted();
    notifyUiVersionFromResponse(res);
    if (res.status === 404 || res.status === 405) {
      return null;
    }
    if (!res.ok) {
      throw await errorOf(res);
    }
    const data = await res.json();
    if (typeof data?.ticket !== 'string' || !data.ticket) throw new Error('Invalid event ticket');
    return data.ticket;
  }

  const listArtifacts = (params = {}, signal = AbortSignal.timeout(COMMAND_TIMEOUT_MS)) =>
    requestJson('/api/artifacts' + pageQuery(params), { signal });

  return {
    isDemo: false,
    withSession,
    session: () => ({ ...session }),
    /** The credentials changed or came back. Call this before the first request that uses them. */
    beginSession() {
      moveSession("Begin");
    },
    /** Returns a function that is true while the sign-in of this moment is the current one. */
    trackSession,
    async listThreads() {
      return requestJson("/api/threads", {}, { decides: true });
    },
    /** Who got the posts of the reader, and with `agents` also the posts of agents. */
    async listNotifications(threadId, { agents = false } = {}) {
      return requestJson('/api/threads/' + encodeURIComponent(threadId) + '/notifications' + (agents ? '?agents=true' : ''));
    },
    async rerouteNotifications(threadId,ids,peer) {
      return requestJson('/api/threads/' + encodeURIComponent(threadId) + '/notifications/reroute', {
        method:'POST',body:JSON.stringify({delivery_ids:ids,notify_peer:peer}),
      });
    },
    async followTopic(threadId, following) {
      return requestCommand(`/api/threads/${encodeURIComponent(threadId)}/follow`, 'POST', { following });
    },
    async getThread(threadId) {
      return requestJson(`/api/threads/${encodeURIComponent(threadId)}`);
    },
    async listTrash() {
      try {
        const data = await requestJson("/api/trash");
        return {
          threads: Array.isArray(data?.threads) ? data.threads : [],
          artifacts: Array.isArray(data?.artifacts) ? data.artifacts : [],
        };
      } catch (err) {
        if (err?.status === 404 || err?.status === 405) {
          return { threads: [], artifacts: [] };
        }
        throw err;
      }
    },
    async trashThread(threadId) {
      return requestCommand(`/api/threads/${encodeURIComponent(threadId)}/trash`, "POST", {});
    },
    async restoreThread(threadId) {
      return requestCommand(`/api/threads/${encodeURIComponent(threadId)}/restore`, "POST", {});
    },
    async purgeThread(threadId) {
      return requestCommand(`/api/threads/${encodeURIComponent(threadId)}?now=1`, "DELETE");
    },
    async getArtifactRevisions(artifactId) {
      try {
        const data = await requestJson(`/api/artifacts/${encodeURIComponent(artifactId)}/revisions`);
        const revisions = Array.isArray(data?.revisions) ? data.revisions : [];
        return {
          artifact_id: data?.artifact_id ?? artifactId,
          current_rev: data?.current_rev ?? (revisions.length ? revisions[revisions.length - 1].rev : 1),
          revisions,
        };
      } catch (err) {
        if (err?.status === 404 || err?.status === 405) {
          return { artifact_id: artifactId, current_rev: 1, revisions: [] };
        }
        throw err;
      }
    },
    async listPendingDevices() {
      try {
        const data = await requestJson("/api/auth/devices");
        return { devices: Array.isArray(data?.devices) ? data.devices : [] };
      } catch (err) {
        if (err?.status === 404 || err?.status === 405) {
          return { devices: [], unsupported: true };
        }
        throw err;
      }
    },
    async approveDevice(userCode, opts = {}) {
      const payload = { user_code: String(userCode || "").trim().toUpperCase() };
      if (opts?.scope) payload.scope = opts.scope;
      if (opts?.label) payload.label = opts.label;
      if (opts?.principal_id) payload.principal_id = opts.principal_id;
      return requestCommand("/api/auth/device/approve", "POST", payload);
    },
    async denyDevice(userCode) {
      return requestCommand("/api/auth/device/deny", "POST", { user_code: String(userCode || "").trim().toUpperCase() });
    },
    async listTokens() {
      const data = await requestJson("/api/tokens");
      if (Array.isArray(data)) return data;
      if (Array.isArray(data?.tokens)) return data.tokens;
      return [];
    },
    async createToken({ scope, label, principal_id } = {}) {
      const payload = { scope, label };
      if (principal_id && String(principal_id).trim()) {
        payload.principal_id = String(principal_id).trim();
      }
      return requestCommand("/api/tokens", "POST", payload);
    },
    async revokeToken(tokenId) {
      return requestCommand(`/api/tokens/${encodeURIComponent(tokenId)}`, "DELETE");
    },
    async getAdminStatus() {
      try {
        return await requestJson("/api/admin/status");
      } catch (err) {
        if (err?.status === 404 || err?.status === 405) {
          return null;
        }
        throw err;
      }
    },
    listArtifacts,
    async listLibrary({ type, q, before, through, isCurrent } = {}) {
      const signedIn = trackSession();
      const signal = AbortSignal.timeout(COMMAND_TIMEOUT_MS);
      if (before?.offset == null) {
        const query = new URLSearchParams(Object.entries({ type, q, before }).filter(([, value]) => value));
        try {
          return await requestJson('/api/library' + (query.size ? '?' + query : ''), { signal });
        } catch (err) {
          if (before || ![404, 405].includes(err?.status)) throw err;
        }
      }
      return artifactGrid(offset => {
        if (!signedIn() || isCurrent?.() === false) throw new Error('The library request ended.');
        return listArtifacts({ limit: 200, offset: offset || undefined }, signal);
      }, { type, q, before, through });
    },
    async getArtifact(artifactId, rev) {
      return requestJson(`/api/artifacts/${encodeURIComponent(artifactId)}${rev ? `?rev=${Number(rev)}` : ''}`);
    },
    async getArtifactComments(artifactId) {
      return requestJson(`/api/artifacts/${encodeURIComponent(artifactId)}/comments`);
    },
    async getArtifactAnswers(artifactId) {
      return requestJson(`/api/artifacts/${encodeURIComponent(artifactId)}/answers`);
    },
    /** The channels, the channel of each thread, the marks of the reader and the work that agents report. */
    async listChannels() {
      const data = await requestJson("/api/channels");
      const list = (key) => (Array.isArray(data?.[key]) ? data[key] : []);
      return { channels: list("channels"), work: list("work"), views: list("views"), placements: data?.placements ?? {} };
    },
    async createChannel(name, purpose = "") {
      return requestCommand("/api/channels", "POST", { name, purpose });
    },
    async changeChannel(name, change) {
      return requestCommand(`/api/channels/${encodeURIComponent(name)}`, "PATCH", change);
    },
    async changeChannelView(name, change) {
      return requestCommand(`/api/channels/${encodeURIComponent(name)}/view`, "PUT", change);
    },
    /** Each channel sends a push only for a question again. */
    async resetChannelPush() {
      return requestCommand("/api/push/channels", "DELETE");
    },
    async placeThread(threadId, channel) {
      return requestCommand(`/api/threads/${encodeURIComponent(threadId)}/channel`, "PUT", { channel });
    },
    async sendCommand(threadId, action, { wakeAt = Math.floor(Date.now() / 1000) + 3600 } = {}) {
      const body = action === "snooze" ? { action: "snooze", wake_at: wakeAt } : { action };
      return requestCommand(`/api/threads/${encodeURIComponent(threadId)}/command`, "POST", body);
    },
    listProfilePhotos() {
      return requestJson('/api/profile-photos', { redirect: 'error' });
    },
    async getProfilePhoto(revision) {
      if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(revision)) {
        throw new Error('Invalid photo revision.');
      }
      const res = await fetchWithSession(`/api/profile-photos/${revision}`, { method: 'GET', redirect: 'error' });
      if (!res.ok) throw await errorOf(res);
      if (res.headers.get('Content-Type') !== 'image/png') throw new Error('Expected a PNG.');
      return res.blob();
    },
    changeProfilePhoto(viewer, image) {
      return requestJson('/api/me/photo', {
        method: image ? 'PUT' : 'DELETE', redirect: 'error', body: image,
        headers: { 'Content-Type': 'image/png', 'X-Postbox-Photo-For': `${viewer.via}:${viewer.handle}` },
      });
    },
    async getMe() {
      try {
        return await requestJson("/api/me");
      } catch (err) {
        if (err?.status === 404 || err?.status === 405) return null;
        throw err;
      }
    },
    async loginWithPassword(password, label = "web-browser") {
      const res = await doFetch(`${baseUrl}/api/auth/login`, {
        method: "POST",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ password: String(password || ""), label }),
      });
      if (!res.ok) {
        throw await parseErrorResponse(res);
      }
      return res.json();
    },
    /** Fails when the hub did not confirm the sign-out: then the session cookie can still be valid. */
    async logout() {
      const signal = AbortSignal.timeout(COMMAND_TIMEOUT_MS);
      const send = (headers) => doFetch(`${baseUrl}/api/auth/logout`, {
        method: "POST", credentials: "same-origin", headers, body: "{}", signal,
      });
      const headers = authHeaders();
      let res = await send(headers);
      // The server reads a bearer token before the cookie, so a refused token says nothing about the cookie.
      if (res.status === 401 && headers.Authorization) res = await send({ "Content-Type": headers["Content-Type"] });
      // A 401 says that no session is left.
      if (!res.ok && res.status !== 401) throw await parseErrorResponse(res);
      moveSession("Ended");
      return { ok: true };
    },
    async getPasswordStatus() {
      try {
        return await requestJson("/api/auth/password/status");
      } catch (err) {
        if (err?.status === 404 || err?.status === 405) return null;
        throw err;
      }
    },
    async changePassword(currentPassword, newPassword) {
      return requestAuthJson("/api/auth/password", {
        ...(currentPassword ? { current_password: String(currentPassword) } : {}),
        new_password: String(newPassword || ""),
      });
    },
    async removePassword(currentPassword) {
      return requestAuthJson("/api/auth/password/remove", { current_password: String(currentPassword || "") });
    },
    async listPeers() {
      try {
        const data = await requestJson("/api/peers");
        return Array.isArray(data) ? data : [];
      } catch (err) {
        if (err?.status === 404 || err?.status === 405) return [];
        throw err;
      }
    },
    async getSessionHistory({ peer, handle, signal }) {
      const query = new URLSearchParams(peer ? { peer } : { handle });
      return requestJson(`/api/peers/history?${query}`, { signal, cache: 'no-store' });
    },
    async getActivity(params = {}) {
      try {
        return await requestJson("/api/activity" + pageQuery(params), { signal: AbortSignal.timeout(COMMAND_TIMEOUT_MS) });
      } catch (err) {
        if (err?.status === 404 || err?.status === 405) return null;
        throw err;
      }
    },
    async createThread({ title, slug, body = "", target = null, initial_phase = "waiting_agent" } = {}) {
      const cleanTitle = String(title || "").trim();
      const cleanSlug =
        String(slug || "").trim() ||
        cleanTitle
          .toLowerCase()
          .replace(/[^a-z0-9]+/g, "-")
          .replace(/^-|-$/g, "")
          .slice(0, 48) ||
        `thread-${Date.now()}`;
      const payload = {
        slug: cleanSlug,
        title: cleanTitle,
        initial_phase,
      };
      if (body && String(body).trim()) payload.body = String(body).trim();
      if (target) payload.target = target;
      return requestJson("/api/threads", {
        method: "POST",
        body: JSON.stringify(payload),
      });
    },
    async listMessages(threadId) {
      try {
        const data = await requestJson(`/api/threads/${encodeURIComponent(threadId)}/messages`, { signal: AbortSignal.timeout(COMMAND_TIMEOUT_MS) });
        return Array.isArray(data) ? data : [];
      } catch (err) {
        if (err?.status === 404 || err?.status === 405) return [];
        throw err;
      }
    },
    async getThreadTimeline(threadId) {
      try {
        // A change that comes now waits for this answer, so this request must end.
        return await requestJson(`/api/threads/${encodeURIComponent(threadId)}/timeline`, { signal: AbortSignal.timeout(COMMAND_TIMEOUT_MS) });
      } catch (err) {
        if (err?.status === 404 || err?.status === 405) {
          const messages = await this.listMessages(threadId);
          return { thread_id: threadId, viewer_handle: null, messages, events: [], reads: [], participants: [] };
        }
        throw err;
      }
    },
    async toggleReaction(threadId, messageId, emoji) {
      return requestCommand(
        `/api/threads/${encodeURIComponent(threadId)}/messages/${encodeURIComponent(messageId)}/reactions`, "POST", { emoji });
    },
    async markArtifactRead(artifactId, rev) {
      return requestCommand(`/api/artifacts/${encodeURIComponent(artifactId)}/read`, 'POST', { artifact_rev: rev });
    },
    async markThreadRead(threadId, lastReadMessageId = null) {
      const body = lastReadMessageId ? { last_read_message_id: lastReadMessageId } : {};
      return requestCommand(`/api/threads/${encodeURIComponent(threadId)}/read`, "POST", body);
    },
    async postMessage(threadId, body, kind = "comment", notify) {
      const to = [notify ?? []].flat(); // One address, or a list of them.
      return requestJson(`/api/threads/${encodeURIComponent(threadId)}/messages`, {
        method: "POST",
        body: JSON.stringify({ kind, body, ...(to.length > 1 ? { notify_peers: to } : { notify_peer: to[0] }) }),
      });
    },
    async reviewHunk(artifactId, hunkId, action, artifactRev) {
      const body = { action: normalizeHunkAction(action) };
      if (artifactRev != null) {
        body.artifact_rev = artifactRev;
      }
      return requestCommand(
        `/api/artifacts/${encodeURIComponent(artifactId)}/hunks/${encodeURIComponent(hunkId)}/review`, "POST", body);
    },
    async decideGalleryItem(artifactId, itemId, action, artifactRev) {
      const body = { action: normalizeGalleryAction(action) };
      if (artifactRev != null) {
        body.artifact_rev = artifactRev;
      }
      return requestCommand(
        `/api/artifacts/${encodeURIComponent(artifactId)}/gallery/${encodeURIComponent(itemId)}/decide`, "POST", body);
    },
    async addArtifactComment(artifactId, anchorKind, anchorTarget, body) {
      return requestCommand(`/api/artifacts/${encodeURIComponent(artifactId)}/comments`, "POST", {
        anchor_kind: anchorKind,
        anchor_target: anchorTarget,
        body,
      });
    },
    async submitArtifactAnswers(artifactId, payload) {
      const expectedRev = payload.expected_rev ?? payload.server_rev ?? 0;
      const body = {
        expected_rev: expectedRev,
        answers: payload.answers ?? {},
      };
      if (payload.artifact_rev != null) {
        body.artifact_rev = payload.artifact_rev;
      }
      if (payload.feedback?.trim()) body.feedback = payload.feedback;
      if (payload.allow_partial === true) body.allow_partial = true;
      const res = await fetchWithSession(`/api/artifacts/${encodeURIComponent(artifactId)}/answers`, {
        method: "POST",
        signal: AbortSignal.timeout(COMMAND_TIMEOUT_MS),
        body: JSON.stringify(body),
      });
      notifyUiVersionFromResponse(res);
      if (res.status === 409) {
        const data = await readJsonOrEmpty(res);
        return {
          conflict: true,
          server_rev: data.server_rev ?? data.current_rev ?? null,
        };
      }
      if (!res.ok) {
        throw await errorOf(res);
      }
      const data = await readJsonOrEmpty(res);
      return {
        conflict: false,
        server_rev: data.server_rev ?? data.current_rev ?? expectedRev + 1,
        answer: data,
        thread: data.thread || null,
        delivery: data.delivery || null,
      };
    },
    requestEventTicket,
    async search(query) {
      const q = String(query || "").trim();
      if (!q) return [];
      return requestJson(`/api/search?q=${encodeURIComponent(q)}`);
    },
    subscribeEvents({
      onConnecting,
      onReconnecting,
      onLive,
      onStable,
      onEvent,
      onOffline,
      onAuthRequired,
      retryBaseMs = 600,
      retryMaxMs = 15000,
      offlineAfterFailures = 3,
      stableAfterMs = 4000,
      // The server beats every 15 s. Three missed beats mean the stream is dead even if
      // it never errors: a suspended phone or an expired NAT entry leaves it open.
      staleAfterMs = 45000,
    }) {
      const EventSourceCtor = EventSourceImpl ?? globalThis.EventSource;
      if (typeof EventSourceCtor !== "function") {
        onOffline?.("EventSource unavailable");
        const noop = () => {};
        noop.retryNow = () => {};
        noop.isStable = () => false;
        return noop;
      }

      const safeBaseMs = Math.max(10, Number(retryBaseMs) || 600);
      const safeMaxMs = Math.max(safeBaseMs, Number(retryMaxMs) || 15000);
      const safeOfflineThreshold = Math.max(1, Number(offlineAfterFailures) || 3);
      const safeStableMs = Math.max(0, Number(stableAfterMs ?? 4000));
      const safeStaleMs = Math.max(20, Number(staleAfterMs) || 45000);

      const ticketTimeoutMs = 15000;
      let connection = { tag: 'Idle' };
      let cursor = 0;
      let failures = 0;
      let attempts = 0;
      let lastFrameAt = Date.now();

      // Each attempt owns its resources. A late fetch, frame or timer must still
      // belong to the current attempt before it can change the connection.
      function transition(event, data) {
        const prev = connection;
        if (prev.tag === 'Stopped') return;
        switch (event) {
          case 'Stop':
          case 'Auth':
            connection = { tag: 'Stopped' };
            clearInterval(watchdog);
            release(prev);
            if (event === 'Auth') onAuthRequired?.(data);
            return;
          case 'Retry':
            if (prev.tag !== 'Idle' && prev.tag !== 'Waiting') return;
            if (data === 'manual') failures = 0;
            break;
          case 'Check':
            if (prev.tag === 'FetchingTicket' && Date.now() >= prev.deadline) {
              transition('Failed', 'Event ticket timed out');
              return;
            }
            if (!prev.source || Date.now() - lastFrameAt <= safeStaleMs) return;
            // A silent source counts as a failure, so repeated silence reaches
            // Reconnecting and Offline like any other drop.
            transition('Failed', 'Event stream went silent');
            return;
          case 'Failed': {
            if (prev.tag === 'Waiting') return;
            failures++;
            const delay = Math.min(safeMaxMs, safeBaseMs * 2 ** Math.min(failures - 1, 5));
            const waiting = { tag: 'Waiting', timer: setTimeout(() => {
              if (connection === waiting) transition('Retry');
            }, delay) };
            connection = waiting;
            release(prev);
            if (failures >= safeOfflineThreshold) onOffline?.(data);
            else if (failures >= 2) onReconnecting?.(data, failures);
            return;
          }
          case 'Ticket': {
            if (prev.tag !== 'FetchingTicket') return;
            let source;
            try {
              const query = data ? `ticket=${encodeURIComponent(data)}&` : '';
              source = new EventSourceCtor(`${baseUrl}/api/events?${query}heartbeat=true`);
            } catch {
              transition('Failed', 'Cannot open event stream');
              return;
            }
            clearTimeout(prev.timer);
            connection = { tag: 'Connecting', source };
            lastFrameAt = Date.now();
            listen(source);
            return;
          }
          case 'Opened': {
            if (prev.tag !== 'Connecting') return;
            lastFrameAt = Date.now();
            cursor++;
            const open = { tag: 'Open', source: prev.source, phase: safeStableMs ? 'Probing' : 'Due' };
            connection = open;
            // Zero dwell skips the timer, not the need for a second heartbeat.
            if (safeStableMs) open.timer = setTimeout(() => transition('Due', open), safeStableMs);
            // After repeated flaps, wait for a stable stream or a domain event.
            if (failures < 2) onLive?.(cursor, { opened: true, reconnected: attempts > 1 });
            return;
          }
          case 'Due':
            if (prev === data && prev.phase === 'Probing') prev.phase = 'Due';
            return;
          case 'Stable': {
            if (prev.tag !== 'Open' || prev.phase === 'Stable') return;
            const recovering = failures >= 2;
            prev.phase = 'Stable';
            failures = 0;
            clearTimeout(prev.timer);
            if (recovering) onLive?.(cursor, { opened: true, reconnected: true });
            if (connection === prev) onStable?.(cursor);
            return;
          }
          default: throw new Error('Unknown connection transition');
        }
        release(prev);
        attempts++;
        const controller = new AbortController();
        const attempt = { tag: 'FetchingTicket', controller, deadline: Date.now() + ticketTimeoutMs,
          timer: setTimeout(() => {
            if (connection === attempt) transition('Failed', 'Event ticket timed out');
          }, ticketTimeoutMs) };
        connection = attempt;
        requestEventTicket(controller.signal).then(ticket => {
          if (connection === attempt) transition('Ticket', ticket);
        }, err => {
          if (connection !== attempt) return;
          transition(err?.sessionEnded ? 'Auth' : 'Failed', err?.message || 'Event stream unreachable');
        });
      }

      function release(previous) {
        clearTimeout(previous.timer);
        previous.controller?.abort();
        // Do not let the browser retry a stale ticket.
        previous.source?.close();
      }

      function listen(source) {
        source.onopen = () => {
          if (connection.source === source) transition('Opened');
        };
        source.onerror = () => {
          if (connection.source === source) transition('Failed', 'Stream disconnected');
        };
        const frame = ev => {
          if (connection.source !== source || connection.tag !== 'Open') return;
          lastFrameAt = Date.now();
          if (ev.type === 'heartbeat') {
            // The hub beats once at connect, even on a stream that then dies. Only a
            // later beat after the dwell proves the stream.
            connection.beats = (connection.beats || 0) + 1;
            if (connection.phase === 'Due' && connection.beats >= 2) transition('Stable');
            return;
          }
          let payload;
          try {
            payload = JSON.parse(ev.data);
          } catch {
            console.warn('Invalid event stream data');
            return;
          }
          if (ev.type === 'hello') {
            if (typeof payload?.ui_version === 'string') onServerUiVersion?.(payload.ui_version);
            return;
          }
          transition('Stable');
          if (connection.source !== source) return;
          onLive?.(++cursor, { reconnected: false });
          if (connection.source === source) onEvent?.(payload, ev.type || 'message');
        };
        source.onmessage = frame;
        for (const name of ['heartbeat', 'hello', ...SSE_EVENT_NAMES]) source.addEventListener(name, frame);
      }

      const checkLiveness = () => {
        transition('Check');
        return connection.tag === 'Open';
      };
      const watchdog = setInterval(checkLiveness, Math.min(5000, Math.max(10, Math.floor(safeStaleMs / 4))));
      onConnecting?.();
      transition('Retry');
      const unsubscribe = () => transition('Stop');
      unsubscribe.checkLiveness = checkLiveness;
      unsubscribe.lastFrameAgeMs = () => Date.now() - lastFrameAt;
      // retryNow is for a reader's request and starts the backoff again. Automatic
      // callers (a list refresh, online, resume) use retry, which keeps the failure count.
      unsubscribe.retryNow = () => transition('Retry', 'manual');
      unsubscribe.retry = () => transition('Retry');
      unsubscribe.offline = () => transition('Failed', 'Browser offline');
      unsubscribe.isOpen = () => connection.tag === 'Open';
      unsubscribe.isStable = () => connection.tag === 'Open' && connection.phase === 'Stable';
      return unsubscribe;
    },
  };
}

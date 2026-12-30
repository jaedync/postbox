/**
 * The `postbox-reply` message in Pi's transcript: what reached this session
 * from Postbox (a direct message, an ask, a thread reply, a handoff, a form
 * answer, a review, an ask's reply or failure). Each event is one block: a
 * header line with `⇠`, the kind, the sender and the thread or artifact,
 * the time on the right; under it, in a gutter, the body as Markdown, the
 * answer fields side by side, and the thread's attachments with their type
 * and size. Collapsed, a block shows a few body lines; ctrl+o shows all, with
 * the full ids and the address of each attachment.
 *
 * Peer text is untrusted: it loses every terminal control sequence, and only
 * a verified human event says "human".
 */
import { createMarkdownBudget, isBlankRow, isRawRow, markdownRows, rowPlainText } from "./markdown_host.mjs";
import { eventSender, peerDisplayName } from "./peer_names.mjs";
import {
  agentName,
  capText,
  createPaint,
  displayPath,
  flatText,
  formatBytes,
  formatClock,
  lineComponent,
  padText,
  renderSegs,
  renderSplit,
  sanitizeText,
  segsWidth,
  shortId,
  textWidth,
  truncateText,
  wrapSegs,
} from "./render_text.mjs";

export const REPLY_TYPE = "postbox-reply";
export const FEEDBACK_GLYPH = "⇠";
/** Body lines shown under a collapsed block before `… N more lines`. */
export const BODY_PREVIEW = 6;
/** Blocks shown in a collapsed message; the rest fold into one line. */
export const BLOCK_PREVIEW = 3;
/** Field rows shown in a collapsed answer. */
export const FIELD_PREVIEW = 6;
/** Attachments a folded block lists. */
export const ATTACHMENT_PREVIEW = 4;
const MAX_TEXT = 16_000;
const MAX_FIELDS = 64;
const MARGIN = "  ";
const GUTTER = "│";
const KEY_WIDTH = 20;

const HUMAN_KINDS = new Set(["form_answered", "thread_reply", "artifact_reviewed"]);
const TEXT_FIELDS = [
  "kind", "thread_id", "artifact_id", "ask_id", "message_id", "via", "from", "to", "actor", "actor_handle",
  "from_handle", "from_label", "principal_id", "body", "text", "reply", "summary", "action", "phase", "feedback",
  "gate_decision", "reason", "target", "message_kind", "asker", "notify_peer",
];

function cap(text) {
  return text.length > MAX_TEXT ? `${text.slice(0, MAX_TEXT)}…` : text;
}

function answerValue(value) {
  if (typeof value === "string") return cap(value);
  if (typeof value === "number" || typeof value === "boolean" || value === null) return value;
  if (Array.isArray(value) && value.every((v) => typeof v === "string")) return value.slice(0, MAX_FIELDS).map(cap);
  try {
    return cap(JSON.stringify(value) ?? "");
  } catch {
    return "";
  }
}

/**
 * The part of an event the transcript draws, as plain capped data. It goes
 * into the message's details, so a resumed session draws the same block.
 * @param {Record<string, unknown>} ev
 */
export function eventForDisplay(ev) {
  if (!ev || typeof ev !== "object") return null;
  const out = {};
  for (const key of TEXT_FIELDS) {
    if (typeof ev[key] === "string") out[key] = cap(ev[key]);
  }
  for (const key of ["seq", "artifact_rev", "server_rev"]) {
    if (Number.isSafeInteger(ev[key])) out[key] = ev[key];
  }
  if (ev.answers && typeof ev.answers === "object" && !Array.isArray(ev.answers)) {
    out.answers = Object.fromEntries(Object.entries(ev.answers).slice(0, MAX_FIELDS).map(([k, v]) => [cap(String(k)), answerValue(v)]));
  }
  if (Array.isArray(ev.unanswered)) out.unanswered = ev.unanswered.filter((v) => typeof v === "string").slice(0, MAX_FIELDS).map(cap);
  if (Array.isArray(ev.cycle)) out.cycle = ev.cycle.filter((v) => typeof v === "string").slice(0, 16).map(cap);
  return out;
}

function shortPeer(raw) {
  const text = flatText(raw);
  const sep = text.lastIndexOf("::");
  return sep >= 0 && text.slice(sep + 2) ? text.slice(sep + 2) : text;
}

/** A peer's name by the label rule (peer_names.mjs), never one that could pass for the owner. */
function senderName(ev, lookup) {
  // null while the list loads: the rule then adds the handle.
  const peers = typeof lookup.peers === "function" ? lookup.peers() : [];
  return peerDisplayName(eventSender(ev, peers), peers);
}

function isHuman(ev) {
  return ev.via === "human" && HUMAN_KINDS.has(ev.kind);
}

function valueText(value) {
  if (typeof value === "string") return flatText(value);
  if (Array.isArray(value) && value.every((v) => typeof v === "string")) return value.map(flatText).join(", ");
  if (value === null || value === undefined) return "";
  return flatText(typeof value === "object" ? JSON.stringify(value) : String(value));
}

const REVIEW_ACTIONS = Object.freeze({ gallery_decided: "gallery choice", hunk_reviewed: "diff review", comment_added: "comment" });

/**
 * The hub writes a review as "item <id> <Decision>" or "hunk <id> <State>".
 * Show the decision first and the item's title; other text stays as it is.
 */
function reviewText(ev, artifactInfo) {
  const summary = flatText(ev.summary ?? "");
  if (ev.action === "gallery_decided") {
    const m = /^item (.+) (Unreviewed|Picked|Removed)$/.exec(summary);
    if (m) {
      const item = Array.isArray(artifactInfo?.items) ? artifactInfo.items.find((i) => i?.id === m[1]) : null;
      return `${m[2]}: ${flatText(item?.title) || m[1]}`;
    }
  }
  if (ev.action === "hunk_reviewed") {
    const m = /^hunk (.+) ([A-Za-z]+)$/.exec(summary);
    if (m) return `${m[2]}: hunk ${m[1]}`;
  }
  return sanitizeText(ev.summary ?? "");
}

function words(text) {
  return flatText(text).replace(/_/g, " ");
}

/**
 * One event as the parts of a block.
 * @param {Record<string, unknown>} ev
 * @param {ReturnType<typeof emptyLookup>} lookup
 */
export function eventView(ev, lookup = emptyLookup()) {
  const kind = typeof ev?.kind === "string" ? ev.kind : "event";
  const human = isHuman(ev);
  const sender = human ? { name: "owner", tag: "human" } : { name: senderName(ev, lookup), tag: "agent" };
  const thread = typeof ev.thread_id === "string" ? ev.thread_id : null;
  const artifact = typeof ev.artifact_id === "string" ? ev.artifact_id : null;
  const threadInfo = thread ? lookup.thread(thread) : undefined;
  const artifactInfo = artifact ? lookup.artifact(artifact) : undefined;
  const threadSubject = thread ? flatText(threadInfo?.title) || `thread ${shortId(thread)}` : null;
  const view = {
    kind,
    verb: kind,
    tone: "normal",
    sender,
    subject: threadSubject,
    body: "",
    bodyColor: "customMessageText",
    fields: [],
    fieldsFirst: false,
    notes: [],
    attachments: [],
    ids: [],
    seq: Number.isSafeInteger(ev.seq) ? ev.seq : null,
  };
  if (thread) view.ids.push(["thread", thread]);
  if (artifact) view.ids.push(["artifact", artifact]);
  const threadAttachments = () => (thread ? lookup.attachments(thread) ?? [] : []);
  switch (kind) {
    case "peer_message":
      view.verb = ev.ask_id ? "ask" : "message";
      view.body = sanitizeText(ev.text);
      view.attachments = threadAttachments();
      if (ev.ask_id) {
        view.ids.push(["ask", ev.ask_id]);
        view.notes.push(`waits for a reply (ask ${shortId(ev.ask_id)})`);
      }
      break;
    case "thread_reply": {
      const mk = flatText(ev.message_kind).toLowerCase();
      view.verb = !mk || ["message", "reply", "note", "comment"].includes(mk) ? "reply" : truncateText(mk, 16);
      view.body = sanitizeText(ev.body);
      view.attachments = threadAttachments();
      break;
    }
    case "thread_state_changed":
      view.verb = "handoff";
      // The event has no text: the body is the thread's latest post now, which can be by someone else.
      view.body = sanitizeText(threadInfo?.last_message_preview ?? "");
      if (view.body) view.notes.push("latest post in the thread");
      view.bodyColor = "toolOutput";
      view.attachments = threadAttachments();
      break;
    case "form_answered": {
      view.verb = "answer";
      view.subject = flatText(artifactInfo?.title) || threadSubject || `form ${shortId(artifact ?? "")}`;
      const answers = ev.answers && typeof ev.answers === "object" ? Object.entries(ev.answers) : [];
      view.fields = answers.map(([k, v]) => [flatText(k), valueText(v)]);
      view.fieldsFirst = true;
      if (Array.isArray(ev.unanswered) && ev.unanswered.length) view.notes.push(`unanswered: ${ev.unanswered.map(flatText).join(", ")}`);
      if (human && typeof ev.gate_decision === "string" && ev.gate_decision !== "unchanged") view.notes.push(`gate ${words(ev.gate_decision)}`);
      // One-line feedback reads as one more field; longer feedback is the body.
      if (typeof ev.feedback === "string" && ev.feedback.trim() && !ev.feedback.includes("\n")) view.fields.push(["feedback", flatText(ev.feedback)]);
      else view.body = sanitizeText(ev.feedback ?? "");
      view.attachments = artifact ? [artifactInfo ?? { id: artifact, title: "", kind: "form" }] : [];
      break;
    }
    case "artifact_reviewed":
      view.verb = "review";
      view.subject = flatText(artifactInfo?.title) || threadSubject || `artifact ${shortId(artifact ?? "")}`;
      view.body = reviewText(ev, artifactInfo);
      if (typeof ev.action === "string") view.notes.push(Object.hasOwn(REVIEW_ACTIONS, ev.action) ? REVIEW_ACTIONS[ev.action] : words(ev.action));
      view.attachments = artifact ? [artifactInfo ?? { id: artifact, title: "", kind: "" }] : [];
      break;
    case "ask_replied":
      view.verb = "ask reply";
      view.subject = ev.ask_id ? `ask ${shortId(ev.ask_id)}` : null;
      if (ev.ask_id) view.ids.push(["ask", ev.ask_id]);
      view.body = sanitizeText(ev.reply ?? "");
      break;
    case "ask_failed":
      view.verb = "ask failed";
      view.tone = "warning";
      view.sender = { name: agentName(shortPeer(ev.target)), tag: "agent" };
      view.subject = ev.ask_id ? `ask ${shortId(ev.ask_id)}` : null;
      if (ev.ask_id) view.ids.push(["ask", ev.ask_id]);
      view.body = words(ev.reason || "unknown reason");
      view.bodyColor = "warning";
      if (Array.isArray(ev.cycle) && ev.cycle.length) view.notes.push(`cycle: ${ev.cycle.map(shortPeer).join(" → ")}`);
      break;
    default:
      view.verb = truncateText(words(kind) || "event", 20);
      break;
  }
  // A failed lookup says so, rather than showing a block with no attachments.
  const failed = thread ? lookup.failure?.("attachments", thread) : null;
  if (failed) view.notes.push(`attachments not loaded: ${flatText(failed)}`);
  return view;
}

export function emptyLookup() {
  return { thread: () => undefined, attachments: () => undefined, artifact: () => undefined, failure: () => null, webUrl: () => null, peers: () => [], version: 0 };
}

function attachmentType(att) {
  return flatText(att.kind) || "artifact";
}

function attachmentSize(att) {
  if (Array.isArray(att.items) && att.items.length) return att.items.length === 1 ? "1 item" : `${att.items.length} items`;
  if (Number.isFinite(att.fields)) return att.fields === 1 ? "1 field" : `${att.fields} fields`;
  return Number.isFinite(att.size) ? formatBytes(att.size) : "";
}

/**
 * Gutter rows for attachments: name, type and size in columns. The name links
 * to the attachment's page in the hub. Expanded rows add the address, the
 * saved file and each image.
 */
export function attachmentRows(attachments, room, lookup, expanded) {
  if (!attachments.length) return [];
  const label = "attached  ";
  // A whole thread can exceed the engine's argument limit for Math.max(...rows).
  const widest = field => attachments.reduce((max, row) => Math.max(max, textWidth(field(row))), 0);
  const typeWidth = Math.min(10, widest(attachmentType));
  const sizeWidth = widest(attachmentSize);
  const longest = widest(a => flatText(a.title) || shortId(a.id));
  const nameWidth = Math.max(8, Math.min(32, longest, room - label.length - typeWidth - sizeWidth - 4));
  const rows = [];
  attachments.forEach((att, i) => {
    const url = lookup.webUrl?.(`/a/${encodeURIComponent(att.id)}`) ?? null;
    const name = flatText(att.title) || shortId(att.id);
    const segs = [
      { text: i === 0 ? label : " ".repeat(label.length), color: "muted" },
      { text: padText(name, nameWidth), color: "customMessageText", ...(url ? { link: url } : {}) },
      { text: "  " + padText(attachmentType(att), typeWidth), color: "dim" },
      { text: "  " + attachmentSize(att), color: "dim" },
    ];
    rows.push(segs);
    if (!expanded) return;
    const pad = { text: " ".repeat(label.length + 2) };
    // An address stays whole on screen: it wraps, and each piece links to all of it.
    if (url) rows.push(...wrapSegs([{ text: url, color: "mdLinkUrl", link: url }], room, { first: [pad] }));
    rows.push([pad, { text: `id ${flatText(att.id)}`, color: "dim" }]);
    if (att.detailError) rows.push([pad, { text: `details not read: ${flatText(att.detailError)}`, color: "warning" }]);
    if (att.savedPath) rows.push([pad, { text: `saved ${displayPath(att.savedPath, lookup.home)}`, color: "dim" }]);
    for (const item of (att.items ?? []).slice(0, 12)) {
      const size = Number.isFinite(item.width) && Number.isFinite(item.height) ? `  ${item.width}×${item.height}` : "";
      const src = flatText(item.src);
      rows.push([pad, { text: "· ", color: "dim" }, { text: flatText(item.title) || flatText(item.id), color: "toolOutput" },
        { text: size, color: "dim" }, { text: src ? `  ${src}` : "", color: "mdLinkUrl", ...(/^https?:/i.test(src) ? { link: src } : {}) }]);
    }
  });
  return rows;
}

function fieldRows(fields, room, expanded) {
  if (!fields.length) return [];
  const keyWidth = Math.min(KEY_WIDTH, Math.max(...fields.map(([k]) => textWidth(k))));
  const pad = { text: " ".repeat(keyWidth + 2) };
  const rows = [];
  for (const [key, value] of fields) {
    const keySeg = { text: padText(key, keyWidth) + "  ", color: "muted" };
    if (value === "") {
      rows.push([keySeg, { text: "(empty)", color: "dim" }]);
      continue;
    }
    if (!expanded) {
      rows.push([keySeg, { text: value, color: "toolOutput" }]);
      continue;
    }
    const wrapped = wrapSegs([{ text: value, color: "toolOutput" }], room, { first: [keySeg], rest: [pad] });
    rows.push(...wrapped);
  }
  return rows;
}

function header(view, time, paint, width) {
  const left = [
    { text: `${FEEDBACK_GLYPH} `, color: "accent" },
    { text: view.verb, color: view.tone === "warning" ? "warning" : "accent", bold: true },
    { text: "  " },
    { text: view.sender.name, color: "customMessageLabel", bold: true },
    ...(view.sender.tag ? [{ text: ` (${view.sender.tag})`, color: "dim" }] : []),
    ...(view.subject ? [{ text: "  " }, { text: view.subject, color: "customMessageText" }] : []),
  ];
  const right = time ? [{ text: time, color: "dim" }] : [];
  return renderSplit(left, right, width, paint);
}

function gutterLine(segs, width, paint) {
  // A line from Pi's Markdown component is painted and fits the room after the gutter.
  if (isRawRow(segs)) return `${MARGIN}${paint.fg("border", GUTTER)} ${segs.raw}`;
  return renderSegs([{ text: MARGIN }, { text: GUTTER, color: "border" }, { text: " " }, ...segs], width, paint);
}

function moreRow(text, hint) {
  return [{ text: `… ${text} (`, color: "muted" }, { text: hint, color: "dim" }, { text: ")", color: "muted" }];
}

const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;

/**
 * The painted lines of one block.
 */
const FENCE_OPEN = /^\s*(`{3,}|~{3,})/;
const FENCE_CLOSE = /^\s*(`{3,}|~{3,})\s*$/;
const TABLE_TOP = /^\s*┌[─┬]+┐\s*$/;
const TABLE_MID = /^\s*[│├┌]/;
const TABLE_BOT = /^\s*└[─┴]+┘\s*$/;

function isPlainCodeRow(row) {
  return Array.isArray(row) && row.some((seg) => seg?.color === "mdCodeBlock");
}

/**
 * Closed block-scanner transition for folded previews:
 *   Outside | Fence { start, char, len } | Table { start } | PlainCode { start }
 */
function transitionPreviewBlock(state, row, index) {
  const line = rowPlainText(row);
  switch (state.kind) {
    case "Fence": {
      const m = FENCE_CLOSE.exec(line);
      if (m && m[1][0] === state.char && m[1].length >= state.len) return { kind: "Outside" };
      return state;
    }
    case "Table":
      if (TABLE_BOT.test(line)) return { kind: "Outside" };
      if (TABLE_MID.test(line)) return state;
      return transitionPreviewBlock({ kind: "Outside" }, row, index);
    case "PlainCode":
      if (isPlainCodeRow(row)) return state;
      return transitionPreviewBlock({ kind: "Outside" }, row, index);
    case "Outside": {
      const m = FENCE_OPEN.exec(line);
      if (m) return { kind: "Fence", start: index, char: m[1][0], len: m[1].length };
      if (TABLE_TOP.test(line)) return { kind: "Table", start: index };
      if (isPlainCodeRow(row)) return { kind: "PlainCode", start: index };
      return state;
    }
  }
}

/**
 * How many body rows a folded block shows: at most BODY_PREVIEW, cut at a
 * block boundary. Never leaves a lone table border, half-table, or unclosed
 * code fence; stops before that block instead.
 */
function previewCut(body, limit = BODY_PREVIEW) {
  const end = Math.min(body.length, limit);
  const trimBlanks = (cut) => {
    let n = cut;
    while (n > 0 && isBlankRow(body[n - 1])) n -= 1;
    return n;
  };
  let state = { kind: "Outside" };
  let lastBreak = -1;
  for (let i = 0; i < end; i += 1) {
    if (state.kind === "Outside" && i >= 2 && isBlankRow(body[i])) lastBreak = i;
    state = transitionPreviewBlock(state, body[i], i);
  }
  if (state.kind === "Fence" || state.kind === "Table") return trimBlanks(state.start);
  if (state.kind === "PlainCode" && end < body.length && isPlainCodeRow(body[end])) return trimBlanks(state.start);
  if (end < body.length && isBlankRow(body[end])) return trimBlanks(end);
  if (lastBreak >= 2) return trimBlanks(lastBreak);
  return trimBlanks(end);
}

export function blockLines(view, { width, expanded, paint, time, lookup, hint, markdown }) {
  const room = Math.max(1, width - MARGIN.length - 2);
  const rows = [];
  const fields = () => {
    if (!view.fields.length) return;
    const all = fieldRows(view.fields, room, expanded);
    if (expanded || view.fields.length <= FIELD_PREVIEW + 1) rows.push(...all);
    else rows.push(...all.slice(0, FIELD_PREVIEW), moreRow(plural(view.fields.length - FIELD_PREVIEW, "more field"), hint));
  };
  if (view.fieldsFirst) fields();
  if (view.body) {
    const body = markdownRows(capText(view.body), room, { host: markdown, paint, budget: createMarkdownBudget(), color: view.bodyColor });
    if (expanded || body.length <= BODY_PREVIEW + 1) rows.push(...body);
    else {
      const cut = previewCut(body);
      rows.push(...body.slice(0, cut), moreRow(plural(body.length - cut, "more line"), hint));
    }
  }
  if (!view.fieldsFirst) fields();
  for (const note of view.notes) rows.push([{ text: note, color: "muted" }]);
  // Folded, a block lists a few attachments; ctrl+o shows all of them.
  const shown = expanded || view.attachments.length <= ATTACHMENT_PREVIEW + 1 ? view.attachments : view.attachments.slice(0, ATTACHMENT_PREVIEW);
  rows.push(...attachmentRows(shown, room, lookup, expanded));
  if (shown.length < view.attachments.length) rows.push(moreRow(plural(view.attachments.length - shown.length, "more attachment"), hint));
  if (expanded) {
    const ids = [...view.ids.map(([k, v]) => `${k} ${flatText(v)}`), ...(view.seq !== null ? [`event #${view.seq}`] : [])];
    for (const line of ids) rows.push([{ text: line, color: "dim" }]);
  }
  return [header(view, time, paint, width), ...rows.map((segs) => gutterLine(segs, width, paint))];
}

function textOf(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.filter((p) => p && p.type === "text" && typeof p.text === "string").map((p) => p.text).join("\n");
}

/**
 * Every line of a `postbox-reply` message.
 * @param {{ content?: unknown, details?: any, timestamp?: number }} message
 * @param {{ width: number, expanded: boolean, paint: ReturnType<typeof createPaint>, lookup?: ReturnType<typeof emptyLookup>, timeZone?: string, hint?: string }} opts
 */
export function messageLines(message, opts) {
  const width = Math.max(1, Math.floor(opts.width));
  const lookup = opts.lookup ?? emptyLookup();
  const hint = opts.hint ?? "ctrl+o to expand";
  const time = formatClock(message?.timestamp, opts.timeZone);
  const events = Array.isArray(message?.details?.events) ? message.details.events.filter((e) => e && typeof e === "object") : [];
  const base = { width, expanded: opts.expanded, paint: opts.paint, time, lookup, hint, markdown: opts.markdown ?? null };
  if (events.length === 0) {
    const view = { ...eventView({ kind: "postbox" }, lookup), verb: "postbox", sender: { name: "Postbox", tag: "" }, subject: null,
      body: sanitizeText(textOf(message?.content)), bodyColor: "toolOutput" };
    return blockLines(view, base);
  }
  const shown = opts.expanded || events.length <= BLOCK_PREVIEW + 1 ? events : events.slice(0, BLOCK_PREVIEW);
  const lines = shown.flatMap((ev, i) => {
    const view = eventView(ev, lookup);
    // A batch from one thread lists the thread's attachments once, under its last message.
    const next = shown[i + 1];
    if (next && next.thread_id && next.thread_id === ev.thread_id && ["thread_reply", "peer_message", "thread_state_changed"].includes(view.kind)) {
      view.attachments = [];
    }
    return blockLines(view, base);
  });
  if (shown.length < events.length) {
    lines.push(gutterLine(moreRow(plural(events.length - shown.length, "more message"), hint), width, opts.paint));
  }
  return lines;
}

/**
 * Pi message renderer for `postbox-reply`.
 * @param {{ lookup?: () => ReturnType<typeof emptyLookup>, timeZone?: string, markdown?: { kind: string, lines: Function } | null }} [deps]
 */
export function createReplyRenderer(deps = {}) {
  return (message, options, theme) => {
    const paint = createPaint(theme);
    let hint = "ctrl+o to expand";
    try {
      hint = options?.keyHint?.("app.tools.expand", "to expand") || hint;
    } catch {
      hint = "ctrl+o to expand";
    }
    hint = flatText(hint.replace(/\x1b\[[0-9;]*m/g, "")) || "ctrl+o to expand";
    const lookup = () => deps.lookup?.() ?? emptyLookup();
    return lineComponent(
      (width) => messageLines(message, { width, expanded: options?.expanded === true, paint, lookup: lookup(), timeZone: deps.timeZone, hint, markdown: deps.markdown ?? null }),
      () => `${options?.expanded === true}:${lookup().version ?? 0}`,
    );
  };
}

export { segsWidth };

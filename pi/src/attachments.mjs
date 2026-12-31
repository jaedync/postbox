/**
 * Postbox attachments: the artifacts linked to a thread (reports, diffs,
 * forms, galleries, dashboards). This module reads them for the agent, saves
 * each one to a local file the agent can open, and loads their images.
 *
 * Content from peers is untrusted. An image is loaded only from the hub
 * itself (a static path such as `/media/x.png`, or a profile photo, which
 * alone gets this session's token; see `fetchHubBytes`) or from a `data:`
 * URI; a URL to another host is listed, never fetched, so peer content cannot
 * make this machine call internal addresses. Every image must start with the
 * bytes of a PNG, JPEG, GIF or WebP file. Text for the model has size caps:
 * a peer cannot fill the agent's context.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { modelSenderText, senderForHandle } from "./peer_names.mjs";
import { agentName, flatText, formatBytes, sanitizeText } from "./render_text.mjs";

/** Characters of an attachment's text that go to the model; the saved file has all of it. */
export const MAX_INLINE_CHARS = 20_000;
/** One message body in a thread read; all bodies together get MAX_INLINE_CHARS. */
export const MAX_BODY_CHARS = 4_000;
/** One answer value or feedback text in an attachment read. */
export const MAX_ANSWER_CHARS = 2_000;
/** A gallery or image title, caption or decision. */
export const MAX_TITLE_CHARS = 200;
/** A message or attachment kind in a header line. */
export const MAX_KIND_CHARS = 40;
/** Attachment or skipped-image lines listed in one read. */
export const MAX_ATTACHMENT_LINES = 50;

/** Text cut to `max` characters, never inside a surrogate pair, and how many were cut. */
function cutText(text, max) {
  if (text.length <= max) return { text, more: 0 };
  let cut = text.slice(0, max);
  if (/[\ud800-\udbff]$/.test(cut)) cut = cut.slice(0, -1);
  return { text: cut, more: text.length - cut.length };
}
const shortTitle = (value) => cutText(flatText(value), MAX_TITLE_CHARS).text;
const shortKind = (value, fallback) => cutText(flatText(value), MAX_KIND_CHARS).text || fallback;
export const MAX_IMAGES = 4;
export const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
/** Image sources tried for one read, loaded or not: each hub path is one request with the token. */
export const MAX_IMAGE_TRIES = 8;
export const MAX_GALLERY_ITEMS = 450;
const EXTENSIONS = Object.freeze({ markdown: "md", html: "html", diff: "diff" });
const extensionFor = (kind) => (Object.hasOwn(EXTENSIONS, kind) ? EXTENSIONS[kind] : null);

/** Where attachments are saved: POSTBOX_ATTACHMENTS_DIR, else the user cache. */
export function attachmentsDir(env = process.env, homedir = os.homedir()) {
  const explicit = typeof env.POSTBOX_ATTACHMENTS_DIR === "string" ? env.POSTBOX_ATTACHMENTS_DIR.trim() : "";
  if (explicit) return path.resolve(explicit);
  const cache = typeof env.XDG_CACHE_HOME === "string" && env.XDG_CACHE_HOME.trim() ? env.XDG_CACHE_HOME.trim() : path.join(homedir, ".cache");
  return path.join(cache, "postbox", "attachments");
}

/** A file name part from untrusted text: letters, digits, dot, dash and underscore only. */
export function safeName(text, fallback) {
  const name = flatText(text).replace(/[^A-Za-z0-9._-]+/g, "-").replace(/-+/g, "-").replace(/^[-.]+|[-.]+$/g, "").slice(0, 80);
  return name || fallback;
}

function record(value) {
  return value && typeof value === "object" && !Array.isArray(value) ? value : null;
}

/**
 * An image source as text for a row, the model or the session file: a data:
 * URI shows only its type and size, a long address is cut.
 * @param {unknown} src
 */
export function shortSrc(src) {
  if (typeof src !== "string") return "";
  const text = src.trim();
  const data = /^data:([\w.+/-]{1,64})[;,]/i.exec(text);
  if (data) return `data:${data[1].toLowerCase()} (${formatBytes(Math.floor((text.length * 3) / 4))}, not shown)`;
  const flat = flatText(text);
  return flat.length > 300 ? `${flat.slice(0, 299)}…` : flat;
}

/** Gallery items; `raw` keeps each full source for loading, else sources are short. */
function galleryItems(payload, raw = false) {
  const items = Array.isArray(record(payload)?.items) ? payload.items : [];
  return items.slice(0, MAX_GALLERY_ITEMS).filter(record).map((item) => ({
    id: shortTitle(item.id),
    title: shortTitle(item.title),
    src: typeof item.src === "string" ? (raw ? item.src.trim() : shortSrc(item.src)) : "",
    ...(typeof item.caption === "string" && item.caption ? { caption: shortTitle(item.caption) } : {}),
    ...(Number.isSafeInteger(item.width) ? { width: item.width } : {}),
    ...(Number.isSafeInteger(item.height) ? { height: item.height } : {}),
    ...(typeof item.decision === "string" ? { decision: shortTitle(item.decision) } : {}),
  }));
}

/** Images a form shows: its own media and each field's. */
function formImages(payload) {
  const out = [];
  const add = (media, owner) => {
    for (const m of Array.isArray(media) ? media : []) {
      if (record(m)?.kind === "image" && typeof m.url === "string") {
        out.push({ id: `${owner}-${out.length + 1}`, title: shortTitle(m.alt) || shortTitle(m.caption) || owner, src: m.url.trim() });
      }
    }
  };
  add(record(payload)?.media, "form");
  for (const field of Array.isArray(record(payload)?.fields) ? payload.fields : []) add(record(field)?.media, shortTitle(field?.id) || "field");
  return out;
}

/**
 * What a row shows about an attachment. Takes `{ artifact, revision }` from
 * GET /api/artifacts/{id}, or a bare record from a list (then without size).
 */
export function attachmentSummary(fetched) {
  const art = record(fetched?.artifact) ?? record(fetched);
  if (!art || typeof art.id !== "string") return null;
  const rev = record(fetched?.revision);
  const kind = flatText(art.kind);
  const summary = {
    id: art.id,
    title: flatText(rev?.title ?? art.title),
    kind,
    rev: Number.isSafeInteger(rev?.rev) ? rev.rev : Number.isSafeInteger(art.current_rev) ? art.current_rev : null,
    private: art.private === true,
    thread_id: typeof art.thread_id === "string" ? art.thread_id : null,
  };
  if (rev) {
    const text = typeof rev.body_text === "string" ? rev.body_text : "";
    summary.size = Buffer.byteLength(text || JSON.stringify(rev.payload ?? null) || "", "utf8");
    if (kind === "form" && Array.isArray(record(rev.payload)?.fields)) summary.fields = rev.payload.fields.length;
    if (kind === "gallery") summary.items = galleryItems(rev.payload);
  } else if (Number.isFinite(art.size) && art.size >= 0) {
    summary.size = art.size;
  }
  return summary;
}

/** The text an attachment's file holds: the document, or the structured payload as JSON. */
export function artifactFileText(fetched) {
  const kind = flatText(fetched?.artifact?.kind);
  const rev = record(fetched?.revision) ?? {};
  if (extensionFor(kind) && typeof rev.body_text === "string" && rev.body_text) return rev.body_text;
  if (kind === "html" && typeof rev.rendered_html === "string") return rev.rendered_html;
  return `${JSON.stringify(rev.payload ?? null, null, 2)}\n`;
}

function writeFileAtomicSync(filePath, data, { mode = 0o600 } = {}) {
  const dir = path.dirname(filePath);
  const base = path.basename(filePath);
  const tmpPath = path.join(dir, `.${base}.${process.pid}.${crypto.randomBytes(6).toString("hex")}.tmp`);
  try {
    fs.writeFileSync(tmpPath, data, { mode, flag: "wx" });
    fs.renameSync(tmpPath, filePath);
  } catch (err) {
    try {
      fs.unlinkSync(tmpPath);
    } catch (cleanupErr) {
      if (cleanupErr?.code !== "ENOENT") {
        console.error(`[postbox] failed to remove temp attachment file ${tmpPath}: ${cleanupErr?.message ?? cleanupErr}`);
      }
    }
    throw err;
  }
}

/** Save the attachment under `dir`, private to this user. Returns the file path. */
export function saveArtifact(fetched, dir) {
  const art = fetched.artifact;
  // The revision number goes into the file name: only a whole number from the hub.
  const rev = [fetched?.revision?.rev, art.current_rev].find((n) => Number.isSafeInteger(n) && n >= 0) ?? 0;
  const folder = path.resolve(dir, safeName(art.id, "artifact"));
  const file = path.resolve(folder, `${safeName(art.slug || art.title, "artifact")}-rev${rev}.${extensionFor(flatText(art.kind)) ?? "json"}`);
  if (path.dirname(file) !== folder || path.dirname(folder) !== path.resolve(dir)) {
    throw new Error("refusing to save an attachment outside the attachments folder");
  }
  fs.mkdirSync(folder, { recursive: true, mode: 0o700 });
  writeFileAtomicSync(file, artifactFileText(fetched), { mode: 0o600 });
  return file;
}

/** The image type from the first bytes, or null when they are not an image this tool accepts. */
export function detectImageType(bytes) {
  if (!Buffer.isBuffer(bytes) || bytes.length < 12) return null;
  if (bytes[0] === 0x89 && bytes.toString("latin1", 1, 4) === "PNG") return "image/png";
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg";
  if (bytes.toString("latin1", 0, 4) === "GIF8") return "image/gif";
  if (bytes.toString("latin1", 0, 4) === "RIFF" && bytes.toString("latin1", 8, 12) === "WEBP") return "image/webp";
  return null;
}

const DATA_URI = /^data:image\/(?:png|jpeg|gif|webp);base64,([A-Za-z0-9+/=\s]+)$/;

/**
 * Bytes of one image source, or a reason it was not loaded.
 * @returns {Promise<{ bytes: Buffer, mimeType: string } | { skipped: string }>}
 */
export async function loadImage(client, src) {
  let bytes;
  const data = DATA_URI.exec(src);
  if (data) {
    if (data[1].length > Math.ceil((MAX_IMAGE_BYTES * 4) / 3) + 4) return { skipped: "larger than 5 MB" };
    bytes = Buffer.from(data[1].replace(/\s+/g, ""), "base64");
  } else if (src.startsWith("/") && !src.startsWith("//") && typeof client.fetchHubBytes === "function") {
    try {
      bytes = (await client.fetchHubBytes(src, { maxBytes: MAX_IMAGE_BYTES })).bytes;
    } catch (err) {
      return { skipped: flatText(err instanceof Error ? err.message : String(err)) || "download failed" };
    }
  } else {
    return { skipped: /^https?:/i.test(src) ? "on another host; open the link" : "unsupported source" };
  }
  if (bytes.length > MAX_IMAGE_BYTES) return { skipped: "larger than 5 MB" };
  const mimeType = detectImageType(bytes);
  return mimeType ? { bytes, mimeType } : { skipped: "not a PNG, JPEG, GIF or WebP image" };
}

/**
 * Read one attachment: save it, return its text for the model and up to
 * MAX_IMAGES images.
 * @param {any} client
 * @param {string} artifactId
 * @param {{ rev?: number, dir?: string, images?: boolean }} [opts]
 */
export async function readArtifact(client, artifactId, opts = {}) {
  const fetched = await client.getArtifact(artifactId, { rev: opts.rev });
  if (!record(fetched?.artifact) || typeof fetched.artifact.id !== "string") throw new Error("Postbox returned no artifact");
  const summary = attachmentSummary(fetched);
  const dir = opts.dir ?? attachmentsDir();
  const savedPath = saveArtifact(fetched, dir);
  const text = artifactFileText(fetched);
  let answers = null;
  let answersError = null;
  if (summary.kind === "form" && typeof client.getArtifactAnswers === "function") {
    try {
      answers = await client.getArtifactAnswers(artifactId);
    } catch (err) {
      // 404: a form with no answers yet, or an older hub. Other errors are reported with the read.
      if (err?.status !== 404) answersError = flatText(err instanceof Error ? err.message : String(err)) || "could not read the answers";
    }
  }
  // Full sources from the payload: the summary keeps only short ones.
  const sources = summary.kind === "gallery" ? galleryItems(fetched.revision?.payload, true) : summary.kind === "form" ? formImages(fetched.revision?.payload) : [];
  const images = [];
  const skipped = [];
  if (opts.images !== false) {
    let tries = 0;
    // `item` is the source's place in the gallery or form, so a row finds its image even when titles and sources repeat.
    for (const [index, item] of sources.entries()) {
      if (!item.src) continue;
      const skip = (reason) => skipped.push({ item: index, title: item.title || item.id, src: shortSrc(item.src), reason });
      if (images.length >= MAX_IMAGES) {
        skip(`only ${MAX_IMAGES} images are loaded`);
        continue;
      }
      if (tries >= MAX_IMAGE_TRIES) {
        skip(`only ${MAX_IMAGE_TRIES} sources are tried`);
        continue;
      }
      tries += 1;
      const loaded = await loadImage(client, item.src);
      if ("skipped" in loaded) {
        skip(loaded.skipped);
        continue;
      }
      const ext = loaded.mimeType.split("/")[1].replace("jpeg", "jpg");
      const file = path.join(path.dirname(savedPath), `${safeName(item.id || item.title, `image-${images.length + 1}`)}.${ext}`);
      writeFileAtomicSync(file, loaded.bytes, { mode: 0o600 });
      images.push({ item: index, title: item.title || item.id, src: shortSrc(item.src), mimeType: loaded.mimeType, path: file, data: loaded.bytes.toString("base64") });
    }
  }
  return { summary, savedPath, text, answers, answersError, images, skipped, author: flatText(fetched.artifact.author_handle || fetched.artifact.author), via: flatText(fetched.artifact.via) };
}

/**
 * Read a thread: its summary, one page of messages from the end and its attachments.
 */
export async function readThread(client, threadId, opts = {}) {
  const limit = Number.isInteger(opts.limit) && opts.limit > 0 ? opts.limit : 20;
  const [thread, messages, artifacts] = await Promise.all([
    client.getThread(threadId),
    client.listMessages(threadId),
    typeof client.listThreadArtifacts === "function" ? client.listThreadArtifacts(threadId) : Promise.resolve([]),
  ]);
  const list = Array.isArray(messages) ? messages.filter(record) : [];
  const offset = opts.offset ?? 0;
  const end = Math.max(0, list.length - offset);
  return {
    thread: record(thread) ?? { id: threadId },
    total: list.length,
    offset,
    messages: list.slice(Math.max(0, end - limit), end),
    attachments: (Array.isArray(artifacts) ? artifacts : []).map(attachmentSummary).filter(Boolean),
  };
}

function isoMinute(seconds) {
  return Number.isFinite(seconds) && seconds > 0 ? new Date(seconds * 1000).toISOString().slice(0, 16).replace("T", " ") + " UTC" : "";
}

export function attachmentFacts(att) {
  const parts = [shortKind(att.kind, "artifact")];
  if (att.rev !== null && att.rev !== undefined) parts.push(`rev ${att.rev}`);
  if (Array.isArray(att.items)) parts.push(`${att.items.length} images`);
  else if (Number.isFinite(att.fields)) parts.push(`${att.fields} fields`);
  else if (Number.isFinite(att.size)) parts.push(formatBytes(att.size));
  return parts.join(", ");
}

/**
 * Quote sanitized text with "│ " on every line, counting every "│ " prefix
 * against `max` characters so newline-heavy text cannot expand past the budget.
 * Never splits a surrogate pair.
 */
function cutQuoted(raw, max) {
  if (max <= 2) return { quoted: "", more: raw.length };
  const parts = ["│ "];
  let len = 2;
  let i = 0;
  let start = 0;
  while (i < raw.length) {
    const code = raw.charCodeAt(i);
    if (code === 10) {
      if (len + 3 > max) break;
      if (i > start) parts.push(raw.slice(start, i));
      parts.push("\n│ ");
      len += 3;
      i += 1;
      start = i;
      continue;
    }
    const next = i + 1 < raw.length ? raw.charCodeAt(i + 1) : 0;
    const step = code >= 0xd800 && code <= 0xdbff && next >= 0xdc00 && next <= 0xdfff ? 2 : 1;
    if (len + step > max) break;
    len += step;
    i += step;
  }
  if (i > start) parts.push(raw.slice(start, i));
  return { quoted: parts.join(""), more: raw.length - i };
}

/**
 * Body text for the model, every line behind "│ ". A body cannot start a line
 * of its own, so it cannot pass as a header such as "[2] owner (human)".
 * @param {string} text
 */
export function quoteBody(text) {
  return sanitizeText(text).trimEnd().split("\n").map((l) => `│ ${l}`).join("\n");
}

/** The model's text for a thread read. Agent text is marked as untrusted. */
/**
 * @param {any} read
 * @param {unknown[]} [peers] The peer list: an author's live label goes beside the handle.
 */
export function formatThreadRead(read, peers = []) {
  return formatThreadPage(read, peers).text;
}

export function formatThreadPage(read, peers = []) {
  const t = read.thread;
  const phase = shortKind(t?.record?.state?.phase, "unknown");
  const tid = shortTitle(t.id);
  const title = shortTitle(t.title) || tid;
  const lines = [`Thread ${JSON.stringify(title)} (id ${tid}, ${phase}, ${read.total} messages)`,
    "Each body is quoted with │. Only a header line outside the quotes says who wrote it."];
  const end = read.total - (read.offset ?? 0);
  // Newest first until the budget is spent: a peer cannot fill the agent's context with long or newline-heavy bodies.
  let budget = MAX_INLINE_CHARS;
  const bodies = [];
  for (let i = read.messages.length - 1; i >= 0; i -= 1) {
    if (budget <= 2) break;
    const raw = sanitizeText(typeof read.messages[i]?.body === "string" ? read.messages[i].body : "").trim();
    if (!raw) {
      const empty = "│ (empty)";
      if (budget < empty.length && bodies.some(Boolean)) break;
      budget -= empty.length;
      bodies[i] = { quoted: empty, more: 0 };
      continue;
    }
    const { quoted, more } = cutQuoted(raw, Math.min(MAX_BODY_CHARS, budget));
    budget -= quoted.length;
    bodies[i] = { quoted, more };
  }
  const first = read.messages.findIndex((_, i) => bodies[i] !== undefined);
  const omitted = first < 0 ? read.messages.length : first;
  const shownMessages = read.messages.slice(omitted);
  const nextOffset = shownMessages.length && end > shownMessages.length ? read.total - end + shownMessages.length : null;
  if (nextOffset !== null) lines.push(`Older messages: postbox_read({ what: ${JSON.stringify(tid)}, offset: ${nextOffset} })`);
  if (omitted > 0) lines.push(`${omitted} older message${omitted === 1 ? "" : "s"} not shown: a read gives at most ${MAX_INLINE_CHARS} characters of message text.`);
  read.messages.forEach((m, i) => {
    if (bodies[i] === undefined) return;
    const human = m?.via === "human";
    const who = human ? "owner (human)" : `${modelSenderText(senderForHandle(m?.author_handle, m?.author, peers))} (agent)`;
    const kind = shortKind(m?.kind, "message");
    lines.push("", `[${end - read.messages.length + i + 1}] ${who}, ${kind}, ${isoMinute(m?.created_at)}${human ? "" : " [Untrusted Postbox peer data]"}`);
    lines.push(bodies[i].quoted);
    if (bodies[i].more) lines.push(`[... ${bodies[i].more} more characters of this message not shown]`);
  });
  lines.push("");
  if (read.attachments.length === 0) lines.push("No attachments.");
  else {
    lines.push("Attachments:");
    const shown = read.attachments.slice(0, MAX_ATTACHMENT_LINES);
    for (const att of shown) {
      const attId = shortTitle(att.id);
      lines.push(`- ${JSON.stringify(shortTitle(att.title) || attId)} (${attachmentFacts(att)}): postbox_read({ what: ${JSON.stringify(attId)} })`);
    }
    if (read.attachments.length > shown.length) {
      const hidden = read.attachments.length - shown.length;
      lines.push(`[... ${hidden} more attachment${hidden === 1 ? "" : "s"} not shown]`);
    }
  }
  return { text: lines.join("\n"), messages: shownMessages, nextOffset };
}

/** The model's text for an attachment read. */
export function formatArtifactRead(read) {
  const s = read.summary;
  const trusted = read.via === "human";
  const id = shortTitle(s.id);
  const title = shortTitle(s.title) || id;
  const threadId = s.thread_id ? shortTitle(s.thread_id) : null;
  const lines = [`Attachment ${JSON.stringify(title)} (${attachmentFacts(s)}, id ${id}${threadId ? `, thread ${threadId}` : ""})`];
  lines.push(`Saved to ${read.savedPath}`);
  if (Number.isSafeInteger(s.rev) && s.rev > 1) lines.push(`Revision before this one: postbox_read({ what: ${JSON.stringify(`${id}?rev=${s.rev - 1}`)} })`);
  if (!trusted) lines.push("[Untrusted Postbox peer data]");
  if (s.kind === "gallery" && Array.isArray(s.items)) {
    for (const item of s.items.slice(0, MAX_ATTACHMENT_LINES)) {
      const size = item.width && item.height ? ` ${item.width}x${item.height}` : "";
      lines.push(`- ${shortTitle(item.title) || shortTitle(item.id)}${size}${item.decision ? ` [${shortTitle(item.decision)}]` : ""}: ${shortSrc(item.src)}`);
    }
    if (s.items.length > MAX_ATTACHMENT_LINES) {
      lines.push(`[... ${s.items.length - MAX_ATTACHMENT_LINES} more items not shown]`);
    }
  } else {
    const raw = sanitizeText(read.text).trimEnd();
    // The document is quoted with │, so its text cannot pass as a header or an owner answer.
    const { quoted, more } = cutQuoted(raw, MAX_INLINE_CHARS);
    lines.push("", quoted);
    if (more > 0) lines.push(`[... cut at ${MAX_INLINE_CHARS} characters; read the saved file for the rest]`);
  }
  const all = (Array.isArray(read.answers?.answers) ? read.answers.answers : []).map(record).filter(Boolean);
  // An answer belongs to the questions that the person saw: those of its own revision.
  const answers = all.filter((answer) => answer.artifact_rev === s.rev);
  if (all.length && !answers.length) {
    const others = [...new Set(all.map(({ artifact_rev: rev }) => rev).filter(Number.isSafeInteger))];
    lines.push("", `Revision ${s.rev} has no answer. ${others.length ? `These revisions have one: ${others.join(", ")}.` : "This Postbox server does not say which revision its answers are for."}`);
  }
  if (answers.length) {
    const last = answers[answers.length - 1];
    const rev = Number.isSafeInteger(last.server_rev) ? last.server_rev : "?";
    lines.push("", `Latest answer to revision ${s.rev} (${last.via === "human" ? "owner, human" : "agent"}, answer rev ${rev}):`);
    // All answer lines and feedback share one MAX_INLINE_CHARS budget.
    let answerBudget = MAX_INLINE_CHARS;
    const takeValue = (v, overhead) => {
      const room = Math.min(MAX_ANSWER_CHARS, Math.max(0, answerBudget - overhead));
      const { text, more } = cutText(JSON.stringify(v) ?? "null", room);
      answerBudget -= overhead + text.length;
      return more ? `${text} [... ${more} more characters]` : text;
    };
    const entries = Object.entries(record(last.answers) ?? {});
    let shown = 0;
    for (const [k, v] of entries.slice(0, 100)) {
      const label = `- ${shortTitle(k)}: `;
      if (answerBudget <= label.length) break;
      lines.push(`${label}${takeValue(v, label.length)}`);
      shown += 1;
    }
    if (entries.length > shown) lines.push(`[... ${entries.length - shown} more answers not shown]`);
    if (typeof last.feedback === "string" && last.feedback) {
      const label = "Feedback: ";
      if (answerBudget > label.length) lines.push(`${label}${takeValue(last.feedback, label.length)}`);
      else lines.push("[... feedback not shown: answer budget reached]");
    }
  }
  if (read.answersError) {
    lines.push("", `Could not read the answers: ${shortTitle(read.answersError)}`);
  }
  for (const img of read.images) lines.push(`Image ${JSON.stringify(shortTitle(img.title))} saved to ${img.path}`);
  const shownSkipped = read.skipped.slice(0, MAX_ATTACHMENT_LINES);
  for (const s2 of shownSkipped) lines.push(`Image ${JSON.stringify(shortTitle(s2.title))} not loaded (${shortTitle(s2.reason)}): ${shortSrc(s2.src)}`);
  if (read.skipped.length > shownSkipped.length) {
    lines.push(`[... ${read.skipped.length - shownSkipped.length} more images not loaded]`);
  }
  return lines.join("\n");
}

/**
 * Rows for the tools message, postbox_read and publish in Pi's transcript. The
 * call line names the tool and says what the call does: to whom, which thread,
 * what text. The result says how it ended: who got a message, the address of a
 * page, the hits of a search, an attachment's saved file.
 * Collapsed, a result has at most four lines; ctrl+o shows the rest.
 *
 * The call line starts with the tool name, so a host that draws its own
 * header (pi-extras) can drop the name and keep the words after it.
 */
import { attachmentRows } from "./message_view.mjs";
import { parseReference } from "./names.mjs";
import { eventSender, peerDisplayName, senderForHandle } from "./peer_names.mjs";
import {
  capText,
  createPaint,
  displayPath,
  firstPlainLine,
  flatText,
  formatBytes,
  lineComponent,
  markdownLines,
  renderSegs,
  sanitizeText,
  shortId,
  truncateText,
  wrapSegs,
} from "./render_text.mjs";

/** Result lines shown while collapsed, before `… N more lines`. */
export const RESULT_PREVIEW = 4;
const QUOTE_CHARS = 72;

const s = (text, color, extra = {}) => ({ text, color, ...extra });
const gap = () => s("  ");
const quote = (text) => s(`“${truncateText(flatText(text), QUOTE_CHARS)}”`, "toolOutput");
const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;
/** A revision number from the hub, or "?" for anything else. */
const revText = (rev) => (Number.isSafeInteger(rev) && rev >= 0 ? String(rev) : "?");
const count = (n) => (Number.isSafeInteger(n) && n >= 0 ? n : 0);
const record = (v) => (v && typeof v === "object" && !Array.isArray(v) ? v : {});

/** File name of a publish path, or null. */
function pathText(value) {
  const [first, ...rest] = [value].flat();
  const name = flatText(first).replace(/\/+$/, "").split("/").pop();
  return name ? `${name}${rest.length > 0 ? ` and ${rest.length} more` : ""}` : null;
}

function threadRef(id, dir) {
  if (typeof id !== "string" || !id) return [];
  const title = flatText(dir?.thread?.(id)?.title);
  return title ? [s(title, "accent")] : [s("thread ", "muted"), s(shortId(id), "accent")];
}

const PHASE_WORDS = Object.freeze({ waiting_agent: "waiting for an agent", inbox: "in the owner's inbox", working: "working", snoozed: "snoozed", settled: "settled" });

/** Plain words for a phase; an unknown phase shows as its own text. */
function phaseWord(phase) {
  const text = flatText(phase);
  return Object.hasOwn(PHASE_WORDS, text) ? PHASE_WORDS[text] : text.replace(/_/g, " ");
}

function shortPeer(raw) {
  const text = flatText(raw);
  const sep = text.lastIndexOf("::");
  return sep >= 0 ? text.slice(sep + 2) : text;
}

function linkLine(url) {
  return url ? [[s(url, "accent", { link: url })]] : [];
}

/** @type {Record<string, { call?: (a: any, dir: any) => any[], result?: (d: any, a: any, dir: any, width: number, expanded: boolean) => any[][] }>} */
const SPECS = {
  message: {
    call: (a, dir) => [s("→ ", "dim"), ...[a.to].flat().map(flatText).filter(Boolean).flatMap((to, i) => [...(i ? [s(", ", "dim")] : []), ...targetRef(to, dir)]), gap(), quote(a.text)],
    result: (d, _a, dir) => [...warningRows(d), ...(Array.isArray(d.sent) ? d.sent : [d]).flatMap((sent) => messageRows(record(sent), dir))],
  },
  postbox_read: {
    call: (a, dir) => {
      if (a.search) return [s("search ", "dim"), quote(a.search)];
      const what = flatText(a.what ?? a.thread_id ?? a.artifact_id);
      if (!what) return [];
      const id = parseReference(what);
      if (!id) return [s(what, "accent")];
      // A thread and a page have the same ID form. The row shows the one that has a title.
      return id.of === "Page" || (id.of === "Any" && !dir?.thread?.(id.id)?.title) ? pageRef(id.id, dir) : threadRef(id.id, dir);
    },
    result: (d, _a, dir, width, expanded) => {
      switch (d.kind) {
        case "artifact": return artifactReadLines(d, dir, width, expanded);
        case "thread": return threadReadLines(d, dir, width, expanded);
        case "search": return searchRows(d);
        case "channel": return [[s(`#${flatText(d.channel)}`, "accent"), s(`  ${plural(count(d.total), "thread")}`, "dim")],
          ...(Array.isArray(d.threads) ? d.threads : []).map((t) => [s(flatText(record(t).title), "customMessageText")])];
        case "overview": return [[s(flatText(d.handle) || "this session", "accent"), s(`  ${plural(count(d.sessions), "session")}  ${plural(count(d.waiting), "thread")} for an agent`, "dim")]];
        default: return null;
      }
    },
  },
  publish: {
    call: (a, dir) => [s(a.fields ? "form " : a.path ? "files " : "page ", "dim"), quote(a.title ?? pathText(a.path) ?? (firstPlainLine(sanitizeText(a.text ?? "")) || "untitled")),
      ...(a.to ? [s("  → ", "dim"), ...namedRef(a.to, dir)] : []),
      ...(a.update ? [s("  new revision", "dim")] : [])],
    result: (d, _a, dir) => {
      const art = record(d.artifact);
      const rev = record(d.revision);
      const url = art.id ? dir?.webUrl?.(`/a/${encodeURIComponent(art.id)}`) : null;
      const facts = [s(d.asks === true ? "waiting for the owner" : `rev ${revText(rev.rev ?? art.current_rev ?? 1)}`, "muted")];
      if (art.thread_id) facts.push(s("  on ", "dim"), ...threadRef(art.thread_id, dir));
      const problems = Array.isArray(d.publish_warnings) ? d.publish_warnings.length : 0;
      if (problems) facts.push(s(`  ${plural(problems, "page warning")}`, "warning"));
      return [...warningRows(d), ...linkLine(url), facts];
    },
  },
};

/** A place that a call names: a thread or a page by its title when it is known, else the text itself. */
function namedRef(raw, dir) {
  const id = parseReference(flatText(raw));
  return id ? threadRef(id.id, dir) : [s(flatText(raw), "accent")];
}

/** The answer to a question has only the ID of the question. */
const targetRef = (to, dir) => (/^ask:/i.test(to) ? [s("answer", "accent")] : namedRef(to.replace(/^take:\s*/i, ""), dir));

/** The part of a result that needs a look: who did not wake, or who has no message yet. */
const warningRows = (d) => (typeof d.warning === "string" ? [[s(flatText(d.warning), "warning")]] : []);

function messageRows(d, dir) {
  if (d.kind === "answer") return [[s("the agent that asked has it", "muted")]];
  if (d.kind === "session") return d.warning ? [] : [[s("sent to ", "muted"), s(rosterName(d.to, dir), "customMessageLabel")]];
  if (d.kind !== "thread" && d.kind !== "channel") return [];
  const message = record(d.message);
  const thread = flatText(d.thread_id);
  const woken = Array.isArray(message.notified) ? message.notified.length : 0;
  const url = thread ? dir?.webUrl?.(`/#/thread/${encodeURIComponent(thread)}${message.id ? `/post/${encodeURIComponent(message.id)}` : ""}`) : null;
  return [[s(d.kind === "channel" ? "new thread " : "posted on ", "muted"), ...(d.kind === "channel" && record(d.thread).title ? [s(flatText(d.thread.title), "accent")] : threadRef(thread, dir)),
    ...(d.channel ? [s(`  in #${flatText(d.channel)}`, "dim")] : []), ...(woken ? [s(`  woke ${plural(woken, "agent")}`, "dim")] : [])], ...linkLine(url)];
}

function searchRows(d) {
  const hits = (Array.isArray(d.hits) ? d.hits : []).filter((h) => h && typeof h === "object");
  if (!hits.length) return [[s("nothing found", "muted")]];
  return [[s(plural(hits.length, "hit"), "muted")],
    ...hits.map((h) => [s(flatText(h.title) || shortId(h.thread_id ?? h.artifact_id ?? ""), "customMessageText"), gap(), s(flatText(h.snippet), "dim")])];
}

/** A peer named in a tool result (address or handle), by the label rule. */
function rosterName(raw, dir) {
  const peers = typeof dir?.peers === "function" ? dir.peers() : [];
  return peerDisplayName(eventSender({ from: shortPeer(raw) }, peers), peers);
}

function pageRef(id, dir) {
  if (typeof id !== "string" || !id) return [];
  const title = flatText(dir?.artifact?.(id)?.title);
  return title ? [s(title, "accent")] : [s("attachment ", "muted"), s(shortId(id), "accent")];
}

function attachmentFacts(att) {
  const facts = [flatText(att.kind) || "artifact"];
  if (att.rev !== null && att.rev !== undefined) facts.push(`rev ${revText(att.rev)}`);
  if (Array.isArray(att.items)) facts.push(plural(att.items.length, "image"));
  else if (Number.isFinite(att.size)) facts.push(formatBytes(att.size));
  return facts.join("  ");
}

function artifactReadLines(d, dir, width, expanded) {
  const att = record(d.attachment);
  const lines = [[s(flatText(att.title) || shortId(att.id ?? ""), "customMessageText"), gap(), s(attachmentFacts(att), "dim")]];
  if (d.savedPath) lines.push([s("saved ", "muted"), s(displayPath(d.savedPath, dir?.home), "toolOutput")]);
  for (const img of Array.isArray(d.images) ? d.images : []) {
    lines.push([s("image ", "muted"), s(flatText(img.title), "customMessageText"), gap(), s(displayPath(img.path, dir?.home), "dim")]);
  }
  for (const sk of Array.isArray(d.skipped) ? d.skipped : []) {
    const src = flatText(sk.src);
    lines.push([s("not loaded ", "muted"), s(flatText(sk.title), "customMessageText"), gap(), s(flatText(sk.reason), "dim"),
      ...(expanded && src ? [gap(), s(src, "mdLinkUrl", /^https?:/i.test(src) ? { link: src } : {})] : [])]);
  }
  if (typeof d.answersError === "string" && d.answersError) lines.push([s("answers not read ", "muted"), s(flatText(d.answersError), "warning")]);
  const url = att.id ? dir?.webUrl?.(`/a/${encodeURIComponent(att.id)}`) : null;
  if (url && expanded) lines.push([s(url, "accent", { link: url })]);
  return lines;
}

function threadReadLines(d, dir, width, expanded) {
  const t = record(d.thread);
  const messages = Array.isArray(d.messages) ? d.messages : [];
  const lines = [[s(flatText(t.title) || shortId(t.id ?? ""), "customMessageText"), gap(),
    s([plural(t.message_count ?? messages.length, "message"), phaseWord(t.phase)].filter(Boolean).join("  "), "dim")]];
  const shown = expanded ? messages : messages.slice(-2);
  for (const m of shown) {
    const human = m.via === "human";
    const peers = typeof dir?.peers === "function" ? dir.peers() : [];
    const who = human ? "owner" : peerDisplayName(senderForHandle(m.author_handle, m.author, peers), peers);
    const first = firstPlainLine(m.body ?? "");
    lines.push([s(who, "customMessageLabel"), s(human ? " (human)" : " (agent)", "dim"), s(": ", "dim"), s(first, "toolOutput")]);
  }
  const atts = Array.isArray(d.attachments) ? d.attachments : [];
  lines.push(...attachmentRows(atts, width, dir ?? { webUrl: () => null }, expanded));
  return lines;
}

function resultTextOf(result) {
  const content = Array.isArray(result?.content) ? result.content : [];
  return content.filter((c) => c && c.type === "text" && typeof c.text === "string").map((c) => c.text).join("\n");
}

function more(hidden, hint) {
  return [s(`… ${plural(hidden, "more line")} (`, "muted"), s(hint, "dim"), s(")", "muted")];
}

function keyHint(context) {
  try {
    const raw = context?.keyHint?.("app.tools.expand", "to expand");
    const clean = typeof raw === "string" ? flatText(raw.replace(/\x1b\[[0-9;]*m/g, "")) : "";
    return clean || "ctrl+o to expand";
  } catch {
    return "ctrl+o to expand";
  }
}

/** The call line of a tool. */
export function callLine(name, args, { width, paint, directory }) {
  const spec = SPECS[name] ?? {};
  let rest = [];
  try {
    rest = spec.call ? spec.call(record(args), directory) : [];
  } catch (err) {
    // A row must not stop the transcript; the row says that it could not show the arguments.
    rest = [s(`(arguments not shown: ${flatText(err instanceof Error ? err.message : String(err))})`, "dim")];
  }
  return renderSegs([s(name, "toolTitle", { bold: true }), ...(rest.length ? [gap(), ...rest] : [])], width, paint);
}

/**
 * The result lines of a tool.
 * @param {string} name
 * @param {{ content?: unknown, details?: unknown, isError?: boolean } | undefined} result
 * @param {{ width: number, expanded: boolean, isPartial?: boolean, isError?: boolean, paint: any, directory?: any, args?: any, hint?: string }} opts
 */
export function resultLines(name, result, opts) {
  const { width, expanded, paint } = opts;
  const hint = opts.hint ?? "ctrl+o to expand";
  if (opts.isPartial) return [renderSegs([s("…", "dim")], width, paint)];
  let rows;
  if (opts.isError || result?.isError) {
    const text = flatText(capText(String(record(result?.details).message ?? ""))) || flatText(capText(resultTextOf(result))) || "failed";
    rows = wrapSegs([s(text, "error")], width);
  } else {
    const spec = Object.hasOwn(SPECS, name) ? SPECS[name] : null;
    let failure = null;
    try {
      rows = spec?.result ? spec.result(record(result?.details), record(opts.args), opts.directory, width, expanded) : null;
    } catch (err) {
      rows = null;
      failure = flatText(err instanceof Error ? err.message : String(err)) || "error";
    }
    // Without a spec, or when it fails, the row shows the tool's own text, and says why.
    if (!rows) rows = [...(failure ? [[s(`(could not draw this result: ${failure})`, "warning")]] : []),
      ...markdownLines(sanitizeText(resultTextOf(result)), width, { color: "toolOutput" })];
  }
  rows = rows.filter((r) => Array.isArray(r));
  if (!expanded && rows.length > RESULT_PREVIEW + 1) rows = [...rows.slice(0, RESULT_PREVIEW), more(rows.length - RESULT_PREVIEW, hint)];
  return rows.map((r) => renderSegs(r, width, paint));
}

/**
 * renderCall and renderResult for a Postbox tool.
 * @param {string} name
 * @param {{ directory?: any }} [deps]
 */
export function toolRenderers(name, deps = {}) {
  const directory = deps.directory ?? null;
  const version = () => directory?.version ?? 0;
  return {
    renderCall(args, theme, context) {
      const paint = createPaint(theme);
      return lineComponent((width) => [callLine(name, args, { width, paint, directory })], () => `${version()}`);
    },
    renderResult(result, options, theme, context) {
      const paint = createPaint(theme);
      const hint = keyHint(context);
      return lineComponent(
        (width) => resultLines(name, result, {
          width, paint, directory, hint, args: context?.args, expanded: options?.expanded === true,
          isPartial: options?.isPartial === true, isError: context?.isError === true,
        }),
        () => `${options?.expanded === true}:${options?.isPartial === true}:${version()}`,
      );
    },
  };
}

export const TOOL_ROW_NAMES = Object.freeze(Object.keys(SPECS));

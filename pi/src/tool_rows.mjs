/**
 * Rows for the postbox_* tools in Pi's transcript. The call line names the
 * tool and says what the call does: to whom, which thread, what text. The
 * result says how it ended: the new thread phase, the address of a published
 * page, the reply of an ask, the peers, the hits, an attachment's saved file.
 * Collapsed, a result has at most four lines; ctrl+o shows the rest.
 *
 * The call line starts with the tool name, so a host that draws its own
 * header (pi-extras) can drop the name and keep the words after it.
 */
import { attachmentRows } from "./message_view.mjs";
import { eventSender, fitDisplayName, peerDisplayName, senderForHandle } from "./peer_names.mjs";
import {
  agentName,
  capText,
  createPaint,
  displayPath,
  firstPlainLine,
  flatText,
  formatBytes,
  formatClock,
  lineComponent,
  markdownLines,
  padText,
  renderSegs,
  sanitizeText,
  shortId,
  textWidth,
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

function targetText(target) {
  if (target === "any") return "any agent";
  if (typeof target === "string") return flatText(target);
  if (target && typeof target.agent === "string") return flatText(target.agent);
  return "";
}

function phaseOf(outcome) {
  const o = record(outcome);
  return record(record(o.next).state).phase ?? record(o.state).phase ?? record(record(o.record).state).phase ?? null;
}

const PHASE_WORDS = Object.freeze({ waiting_agent: "waiting for an agent", inbox: "in the owner's inbox", working: "working", snoozed: "snoozed", settled: "settled" });

function phaseLine(outcome, timeZone) {
  const state = record(record(record(outcome).next).state);
  const phase = phaseOf(outcome);
  if (!phase) return [[s("done", "muted")]];
  const segs = [s("thread is now ", "muted"), s(phaseWord(phase), "toolOutput")];
  if (state.owner) segs.push(s(`  owner ${shortPeer(state.owner)}`, "dim"));
  if (Number.isFinite(state.lease_until)) segs.push(s(`  lease until ${formatClock(state.lease_until * 1000, timeZone)}`, "dim"));
  if (Number.isFinite(state.wake_at)) segs.push(s(`  until ${formatClock(state.wake_at * 1000, timeZone)}`, "dim"));
  const target = targetText(state.target);
  if (phase === "waiting_agent" && target) segs.push(s(`  for ${shortPeer(target)}`, "dim"));
  return [segs];
}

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

function bodyLines(text, width, color = "toolOutput") {
  return markdownLines(sanitizeText(text), width, { color });
}

function linkLine(url) {
  return url ? [[s(url, "accent", { link: url })]] : [];
}

/** Columns of the name in the postbox_peers list. */
const MAX_PEER_NAME = 36;

/** @type {Record<string, { call?: (a: any, dir: any) => any[], result?: (d: any, a: any, dir: any, width: number, expanded: boolean) => any[][] }>} */
const SPECS = {
  postbox_send: {
    call: (a, dir) => [s("→ ", "dim"), s(flatText(a.to), "accent"), gap(), quote(a.text),
      ...(a.thread_id ? [s("  on ", "dim"), ...threadRef(a.thread_id, dir)] : [])],
    result: (d) => [[s("sent", "muted"), ...(d.message_id ? [s(`  message ${shortId(d.message_id)}`, "dim")] : [])]],
  },
  postbox_ask: {
    call: (a) => [s("? ", "dim"), s(flatText(a.to), "accent"), gap(), quote(a.text),
      ...(Number.isInteger(a.timeout_ms) ? [s(`  wait ${Math.round(a.timeout_ms / 1000)}s`, "dim")] : [])],
    result: (d, a, dir, width) => [[s("reply from ", "muted"), s(rosterName(d.from ?? a.to, dir), "customMessageLabel"), s(" (agent)", "dim")],
      ...bodyLines(typeof d.reply === "string" ? d.reply : "", width, "customMessageText")],
  },
  postbox_reply: {
    call: (a) => [s("↩ ask ", "dim"), s(shortId(a.ask_id), "accent"), gap(), quote(a.text)],
    result: () => [[s("replied", "muted")]],
  },
  postbox_peers: {
    call: () => [],
    result: (d, _a, _dir, _width, expanded) => {
      const peers = Array.isArray(d.peers) ? d.peers.filter((p) => p && typeof p === "object") : [];
      if (!peers.length) return [[s("no peers registered", "muted")]];
      const address = (p) => flatText(p.address ?? (p.name && p.machine ? `${p.name}@${p.machine}` : p.name ?? p.id));
      // A socket peer is "idle" until its first heartbeat: it is online.
      const roster = peers.map((p) => ({ address: address(p), handle: p.handle, label: p.label, status: p.status === "idle" ? "online" : p.status }));
      // The label rule: a peer cannot show as the owner, and a shared label shows with its handle.
      const names = roster.map((p) => fitDisplayName(peerDisplayName(p, roster), MAX_PEER_NAME));
      const name = (p) => names[peers.indexOf(p)];
      const nameWidth = Math.min(MAX_PEER_NAME, Math.max(...peers.map((p) => textWidth(name(p)))));
      const statusWidth = Math.max(...peers.map((p) => textWidth(flatText(p.status))));
      return [[s(plural(peers.length, "peer"), "muted")], ...peers.map((p) => {
        const status = flatText(p.status);
        const handle = flatText(p.handle);
        const extra = [name(p).split(" · ").includes(handle) ? "" : handle, flatText(p.harness), flatText(p.model),
          expanded && agentName(address(p)) === address(p) && name(p) !== address(p) ? address(p) : ""].filter(Boolean).join("  ");
        return [s(padText(name(p), nameWidth), "customMessageText"), gap(),
          s(extra ? padText(status, statusWidth) : status, status === "online" ? "success" : "dim"), ...(extra ? [gap(), s(extra, "dim")] : [])];
      })];
    },
  },
  postbox_post: {
    call: (a, dir) => (a.thread_id
      ? [s("→ ", "dim"), ...threadRef(a.thread_id, dir), gap(), quote(a.body)]
      : [s("new thread ", "dim"), quote(a.title), ...(a.slug ? [s(`  ${flatText(a.slug)}`, "dim")] : []),
        ...(a.target && a.target !== "any" ? [s(`  for ${targetText(a.target)}`, "dim")] : [])]),
    result: (d, _a, dir) => {
      if (d.thread) {
        const url = dir?.webUrl?.(`/#/thread/${encodeURIComponent(d.thread.id)}`);
        return [[s("created thread ", "muted"), s(flatText(d.thread.title) || shortId(d.thread.id), "accent"),
          s(`  ${flatText(d.thread.slug)}`, "dim"), ...(d.message ? [s("  with first post", "dim")] : [])], ...linkLine(url)];
      }
      const m = record(d.message);
      const url = m.thread_id && m.id ? dir?.webUrl?.(`/#/thread/${encodeURIComponent(m.thread_id)}/post/${encodeURIComponent(m.id)}`) : null;
      return [[s("posted ", "muted"), s(flatText(m.kind) || "message", "toolOutput"), s(`  ${shortId(m.id ?? "")}`, "dim")], ...linkLine(url)];
    },
  },
  postbox_claim: { call: (a, dir) => threadRef(a.thread_id, dir), result: (d, _a, dir) => phaseLine(d, dir?.timeZone) },
  postbox_settle: { call: (a, dir) => threadRef(a.thread_id, dir), result: (d, _a, dir) => phaseLine(d, dir?.timeZone) },
  postbox_snooze: {
    call: (a, dir) => [...threadRef(a.thread_id, dir),
      ...(Number.isInteger(a.duration_seconds) ? [s(`  for ${Math.round(a.duration_seconds / 60)} min`, "dim")] : []),
      ...(Number.isInteger(a.wake_at) ? [s(`  until ${formatClock(a.wake_at * 1000, dir?.timeZone)}`, "dim")] : [])],
    result: (d, _a, dir) => phaseLine(d, dir?.timeZone),
  },
  postbox_handoff: {
    call: (a, dir) => [...threadRef(a.thread_id, dir), s("  → ", "dim"), s(targetText(a.next_target) || "?", "accent")],
    result: (d, _a, dir) => phaseLine(d, dir?.timeZone),
  },
  postbox_subscribe: {
    call: (a, dir) => [...threadRef(a.thread_id, dir), s(`  ${flatText(a.mode)}`, "toolOutput"), ...(a.agent ? [s(`  for ${shortPeer(a.agent)}`, "dim")] : [])],
    result: () => [[s("subscription set", "muted")]],
  },
  postbox_search: {
    call: (a) => [quote(a.query), ...(Number.isInteger(a.limit) ? [s(`  limit ${a.limit}`, "dim")] : [])],
    result: (d) => {
      const hits = Array.isArray(d.hits) ? d.hits.filter((h) => h && typeof h === "object") : [];
      if (!hits.length) return [[s("no matching threads", "muted")]];
      return [[s(plural(hits.length, "hit"), "muted")],
        ...hits.map((h) => [s(flatText(h.title) || shortId(h.thread_id ?? ""), "customMessageText"), gap(), s(flatText(h.snippet), "dim")])];
    },
  },
  postbox_ask_human: {
    call: (a, dir) => [...threadRef(a.thread_id, dir), ...(a.prompt || a.body ? [gap(), quote(a.prompt ?? a.body)] : [])],
    result: (d) => [[s("waiting for the owner", "muted"), ...(d.subscription ? [s("  you get the reply as a message", "dim")] : [])]],
  },
  postbox_subscribe_reply: {
    call: (a, dir) => [
      ...(a.thread_id ? threadRef(a.thread_id, dir) : a.artifact_id ? artifactRef(a.artifact_id, dir) : a.ask_id ? [s("ask ", "muted"), s(shortId(a.ask_id), "accent")] : [s("peer ", "muted"), s(flatText(a.peer), "accent")]),
      s(a.once === false ? "  every reply" : "  next reply", "dim"),
    ],
    result: (d) => {
      const sub = record(d.subscription);
      return [[s("watching", "muted"), s(sub.once === false ? " for every reply" : " for the next reply", "muted"), ...(sub.id ? [s(`  ${flatText(sub.id)}`, "dim")] : [])]];
    },
  },
  postbox_publish: {
    call: (a, dir) => [s(`${flatText(a.kind) || (a.path ? "files" : "markdown")} `, "dim"), quote(a.title ?? a.slug ?? pathText(a.path) ?? "untitled"),
      ...(a.private === false ? [s("  public", "warning")] : []),
      ...(a.thread_id ? [s("  on ", "dim"), ...threadRef(a.thread_id, dir)] : []),
      ...(a.artifact_id ? [s("  new revision", "dim")] : [])],
    result: (d, _a, dir) => {
      const art = record(d.artifact);
      const rev = record(d.revision);
      const url = art.id ? dir?.webUrl?.(`/a/${encodeURIComponent(art.id)}`) : null;
      const warnings = Array.isArray(d.warnings) ? d.warnings.length : 0;
      const facts = [s(`rev ${revText(rev.rev ?? art.current_rev ?? 1)}`, "muted"), s(art.private === false ? "  public" : "  private", "dim")];
      if (art.thread_id) facts.push(s("  on ", "dim"), ...threadRef(art.thread_id, dir));
      if (warnings) facts.push(s(`  ${plural(warnings, "scanner warning")}`, "warning"));
      const problems = Array.isArray(d.publish_warnings) ? d.publish_warnings.length : 0;
      if (problems) facts.push(s(`  ${plural(problems, "page warning")}`, "warning"));
      return [...linkLine(url), facts];
    },
  },
  postbox_status: {
    call: () => [],
    result: (d, _a, dir) => {
      const health = flatText(record(d.health).status) || "ok";
      return [[s(health === "ok" ? "connected" : health, health === "ok" ? "muted" : "warning"),
        ...(d.handle ? [s(" as ", "muted"), s(flatText(d.handle), "accent")] : []), s(`  ${plural(Number.isSafeInteger(d.peer_count) && d.peer_count >= 0 ? d.peer_count : 0, "peer")}`, "dim")],
      [s("peer ", "dim"), s(flatText(d.peer), "toolOutput")],
      ...(d.server_url ? [[s("hub ", "dim"), s(flatText(d.server_url), "toolOutput", dir?.webUrl?.("/") ? { link: dir.webUrl("/") } : {})]] : [])];
    },
  },
  postbox_whoami: {
    call: () => [],
    result: (d) => [[s(flatText(d.handle) || "no handle", "accent"), gap(), s(flatText(d.principal_id), "dim")]],
  },
  postbox_react: {
    call: (a) => [s(flatText(a.emoji), "toolOutput"), s("  on message ", "dim"), s(shortId(a.message_id), "accent")],
    result: (d) => [[s(d?.toggled === false ? "removed" : "added", "muted")]],
  },
  postbox_mark_read: {
    call: (a, dir) => threadRef(a.thread_id, dir),
    result: (_d, a) => [[s("marked read", "muted"), ...(a.last_read_message_id ? [s(`  up to ${shortId(a.last_read_message_id)}`, "dim")] : [])]],
  },
  postbox_read: {
    call: (a, dir) => (a.thread_id ? threadRef(a.thread_id, dir) : artifactRef(a.artifact_id, dir)),
    result: (d, _a, dir, width, expanded) => (d.kind === "artifact" ? artifactReadLines(d, dir, width, expanded) : threadReadLines(d, dir, width, expanded)),
  },
};

/** A peer named in a tool result (address or handle), by the label rule. */
function rosterName(raw, dir) {
  const peers = typeof dir?.peers === "function" ? dir.peers() : [];
  return peerDisplayName(eventSender({ from: shortPeer(raw) }, peers), peers);
}

function artifactRef(id, dir) {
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
 * renderCall and renderResult for a postbox_* tool.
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

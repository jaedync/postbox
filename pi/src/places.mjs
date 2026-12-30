/**
 * Finds what an agent names: a session, a channel, a thread or a page, by its plain name, its ID or its link. A wrong
 * name gives the names that are near it, so an agent has no need of a list first.
 */
import { channelNameFrom } from "./channels.mjs";
import { isWirePeer } from "./client.mjs";
import { findSession, nearNames, parseReference, sessionLine, toSession } from "./names.mjs";
import { flatText } from "./render_text.mjs";

const MAX_TITLE = 80;
const UNLISTED = "not on the list";
/** The hub keeps a message for a session in one of these states. */
export const WAITS = ["offline", UNLISTED];
/** Names in an error when nothing is near. */
const MAX_LISTED = 8;

export class NameError extends Error {
  constructor(message) {
    super(message);
    this.name = "NameError";
    this.code = "unknown_name";
  }
}

export const threadTitle = (thread) => flatText(thread?.title).slice(0, MAX_TITLE) || flatText(thread?.slug) || flatText(thread?.id);
const list = (texts) => texts.join("; ");

/**
 * One call of a tool: each list loads one time, and only when a name needs it.
 * @param {any} client
 * @param {{ handle?: string | null }} [me]
 */
export function createPlaces(client, me = {}) {
  const loads = new Map();
  const once = (key, load) => {
    if (!loads.has(key)) loads.set(key, load());
    return loads.get(key);
  };
  const identity = { address: client.peer ?? client.principal ?? null, handle: me.handle ?? client.handle ?? null };

  const sessions = () => once("sessions", async () => (await client.listPeers()).map(toSession).filter(Boolean));
  const board = () => once("channels", async () => {
    try {
      const { channels, placements } = await client.httpJson("GET", "/api/channels");
      return { names: (Array.isArray(channels) ? channels : []).filter((c) => c?.state !== "archived").map((c) => flatText(c?.name)).filter(Boolean), placements: placements ?? {} };
    } catch (err) {
      if (err?.status !== 404) throw err;
      return { names: [], placements: {} }; // A hub from before channels.
    }
  });
  const threads = () => once("threads", async () => (await client.listThreads()).filter((t) => t && typeof t.id === "string"));

  /** Every name that this call can reach. A list that did not load is left out, and the text says so. */
  async function near(raw, kinds, extra) {
    const loaded = await Promise.allSettled([sessions(), board(), kinds === "All" ? threads() : []]);
    const [peers, { names }, topics] = loaded.map((result, i) => (result.status === "fulfilled" ? result.value : [[], { names: [] }, []][i]));
    const live = peers.filter((s) => s.status !== "offline" && s.address !== identity.address);
    const sessionNames = kinds === "Channel" ? [] : [...live, ...peers.filter((s) => s.status === "offline")];
    const candidates = [
      ...extra.map((name) => ({ names: [name], text: name })),
      ...sessionNames.map((s) => ({ names: [s.handle, s.label, s.name], text: (nearest) => `${sessionLine(s)}${nearest === s.name && s.handle ? `, address ${s.address}` : ""}` })),
      ...["general", ...names].map((name) => ({ names: [name], text: `#${name}` })),
      ...topics.map((t) => ({ names: [t.slug, t.title], text: `"${threadTitle(t)}" (thread ${t.id})` })),
    ];
    const found = nearNames(raw, candidates);
    const missing = loaded.find((result) => result.status === "rejected");
    const partial = missing ? ` A part of the names did not load (${flatText(missing.reason?.message ?? missing.reason).slice(0, 120)}).` : "";
    if (found.length) return `Names near it: ${list(found)}.${partial}`;
    const more = live.length > MAX_LISTED ? ` and ${live.length - MAX_LISTED} more: postbox_read() lists them` : "";
    const who = kinds === "Channel" ? "" : ` Sessions: ${list([...extra, ...live.slice(0, MAX_LISTED).map(sessionLine)]) || "none"}${more}.`;
    return `Nothing has a name near it.${who} Channels: ${["general", ...names].map((name) => `#${name}`).join(" ")}.${partial}`;
  }

  async function byReference({ kind, id, rev }) {
    const missing = (err) => {
      if (err?.status !== 404) throw err;
      return null;
    };
    const thread = kind === "Page" ? null : await client.getThread(id).catch(missing);
    if (thread) return { kind: "Thread", id, thread };
    const page = kind === "Thread" ? null : await client.getArtifact(id, { rev }).catch(missing);
    if (page?.artifact) return { kind: "Page", id, page, rev };
    throw new NameError(`Postbox has no thread and no page with the ID ${id}.`);
  }

  return {
    sessions,
    board,
    threads,
    identity,
    /**
     * @param {string} raw
     * @param {string[]} [extra] More names for the list of near names: the subagents of this session.
     * @returns {Promise<{ kind: "Session", session: import("./names.mjs").Session } | { kind: "Yourself" } | { kind: "Channel", name: string }
     *   | { kind: "Thread", id: string, thread: any } | { kind: "Page", id: string, page: any, rev?: number }>}
     */
    async resolve(raw, extra = []) {
      const text = raw.trim();
      const reference = parseReference(text);
      if (reference) return byReference(reference);
      const channel = channelNameFrom(text);
      const isChannel = async () => channel !== null && (channel === "general" || (await board()).names.includes(channel));
      if (text.startsWith("#")) {
        if (await isChannel()) return { kind: "Channel", name: channel };
        throw new NameError(`Postbox has no channel "${flatText(text).slice(0, MAX_TITLE)}". ${await near(text, "Channel", [])}`);
      }
      const found = findSession(await sessions(), text, identity);
      if (found.kind === "Found") return { kind: "Session", session: found.session };
      if (found.kind === "Yourself") return { kind: "Yourself" };
      // The hub keeps a message for a session that is not on the list, for example after its own restart, and says if nobody has the name.
      if (found.kind === "Unknown" && isWirePeer(text)) return { kind: "Session", session: toSession({ address: text, status: UNLISTED }) };
      if (found.kind === "Several") {
        throw new NameError(`${found.sessions.length} sessions have the name "${flatText(text)}". Use the first word of one: ${list(found.sessions.slice(0, MAX_LISTED).map(sessionLine))}.`);
      }
      if (await isChannel()) return { kind: "Channel", name: channel };
      const wanted = flatText(text).toLowerCase();
      const titled = (await threads()).filter((t) => [t.slug, t.title].some((name) => flatText(name).toLowerCase() === wanted));
      if (titled.length === 1) return { kind: "Thread", id: titled[0].id, thread: titled[0] };
      if (titled.length) throw new NameError(`${titled.length} threads have this title. Use the ID of one: ${list(titled.slice(0, MAX_LISTED).map((t) => t.id))}.`);
      throw new NameError(`No session, channel or thread has the name "${flatText(text).slice(0, MAX_TITLE)}". ${await near(text, "All", extra)}`);
    },
  };
}

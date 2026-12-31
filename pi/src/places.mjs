/**
 * Finds the place that a text names (see parseDestination). A send takes only the exact place. A wrong name gives the
 * names that are near it, in the form that works, so an agent has no need of a list first.
 */
import { findSessions, nearNames, NameError, parseDestination, parseReference, sessionLine, toSession } from "./names.mjs";
import { flatText } from "./render_text.mjs";

const MAX_TITLE = 80;
/** Names in an error when nothing is near. */
const MAX_LISTED = 8;

export const threadTitle = (thread) => flatText(thread?.title).slice(0, MAX_TITLE) || flatText(thread?.slug) || flatText(thread?.id);
const list = (texts) => texts.join("; ");

/**
 * One call of a tool: each list loads one time, and only when a name needs it.
 * @param {any} client
 * @param {readonly string[]} [team] The subagents of this session, for the near names.
 */
export function createPlaces(client, team = []) {
  const loads = new Map();
  const once = (key, load) => {
    if (!loads.has(key)) loads.set(key, load());
    return loads.get(key);
  };
  const identity = { address: client.peer ?? client.principal ?? null, handle: client.handle ?? null };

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
  async function near(raw, kinds) {
    const loaded = await Promise.allSettled([sessions(), board(), kinds === "All" ? threads() : []]);
    const [peers, { names }, topics] = loaded.map((result, i) => (result.status === "fulfilled" ? result.value : [[], { names: [] }, []][i]));
    const live = peers.filter((s) => s.status !== "offline" && s.address !== identity.address);
    const sessionNames = kinds === "Channel" ? [] : [...live, ...peers.filter((s) => s.status === "offline")];
    const candidates = [
      ...team.map((name) => ({ names: [name], text: name })),
      ...sessionNames.map((s) => ({ names: [s.handle, s.label, s.name], text: sessionLine(s) })),
      ...["general", ...names].map((name) => ({ names: [name], text: `#${name}` })),
      ...topics.map((t) => ({ names: [t.slug, t.title], text: `${t.id} (the thread "${threadTitle(t)}")` })),
    ];
    const found = nearNames(raw, candidates);
    const missing = loaded.find((result) => result.status === "rejected");
    const partial = missing ? ` A part of the names did not load (${flatText(missing.reason?.message ?? missing.reason).slice(0, 120)}).` : "";
    if (found.length) return `Names near it: ${list(found)}.${partial}`;
    const more = live.length > MAX_LISTED ? ` and ${live.length - MAX_LISTED} more: postbox_read() lists them` : "";
    const who = kinds === "Channel" ? "" : ` Sessions: ${list([...team, ...live.slice(0, MAX_LISTED).map(sessionLine)]) || "none"}${more}.`;
    return `Nothing has a name near it.${who} Channels: ${["general", ...names].map((name) => `#${name}`).join(" ")}.${partial}`;
  }

  async function byReference({ of, id, rev, take }) {
    const missing = (err) => {
      if (err?.status !== 404) throw err;
      return null;
    };
    const thread = of === "Page" || rev ? null : await client.getThread(id).catch(missing);
    if (thread) return { kind: "Thread", id, thread, take };
    const page = of === "Thread" ? null : await client.getArtifact(id, { rev }).catch(missing);
    if (page?.artifact) return { kind: "Page", id, page, rev, take };
    throw new NameError(`Postbox has no thread and no page with the ID ${id}.`);
  }

  const isChannel = async (name) => name === "general" || (await board()).names.includes(name);

  /** The addresses of the sessions with this plain name, without this one. */
  async function sessionsNamed(name) {
    const { kind } = parseDestination(name);
    return kind === "Name" ? findSessions(await sessions(), name.trim()).map(({ address }) => address).filter((address) => address !== identity.address) : [];
  }

  /**
   * The place that a send names, with nothing else in its place.
   * @param {string} raw
   * @returns {Promise<{ kind: "Session", session: import("./names.mjs").Session } | { kind: "Yourself" } | { kind: "Channel", name: string }
   *   | { kind: "Thread", id: string, thread: any, take?: true } | { kind: "Page", id: string, page: any, rev?: number, take?: true }
   *   | { kind: "Answer", id: string } | { kind: "Owner" } | { kind: "Nowhere" }>}
   */
  async function resolve(raw) {
    const named = parseDestination(raw);
    switch (named.kind) {
      case "Reference": return byReference(named);
      // The hub knows more addresses than its list shows, for example after its own restart. It says if nobody has this one.
      case "Address": return named.address === identity.address ? { kind: "Yourself" } : { kind: "Session", session: toSession(named) };
      case "Channel":
        if (await isChannel(named.name)) return named;
        throw new NameError(`Postbox has no channel "#${flatText(named.name).slice(0, MAX_TITLE)}". ${await near(raw, "Channel")}`);
      case "Name": {
        const found = findSessions(await sessions(), named.name);
        const others = found.filter((s) => s.address !== identity.address);
        if (named.name === identity.handle || (found.length && !others.length)) return { kind: "Yourself" };
        if (others.length === 1) return { kind: "Session", session: others[0] };
        if (others.length) throw new NameError(`${others.length} sessions have the name "${flatText(named.name)}". Use the address of one: ${list(others.slice(0, MAX_LISTED).map(sessionLine))}.`);
        throw new NameError(`No session has the name "${flatText(named.name).slice(0, MAX_TITLE)}". ${await near(named.name, "All")}`);
      }
      default: return named;
    }
  }

  /** The place that a read names. A wrong read harms nothing, so a title, or a channel without its "#", is enough. */
  async function look(raw) {
    const reference = parseReference(raw);
    if (reference) return byReference(reference);
    const wanted = flatText(raw).toLowerCase();
    const channel = wanted.replace(/^#/, "");
    if (await isChannel(channel)) return { kind: "Channel", name: channel };
    const titled = (await threads()).filter((t) => [t.slug, t.title].some((name) => flatText(name).toLowerCase() === wanted));
    if (titled.length > 1) throw new NameError(`${titled.length} threads have this title. Use the ID of one: ${list(titled.slice(0, MAX_LISTED).map((t) => t.id))}.`);
    return titled.length ? { kind: "Thread", id: titled[0].id, thread: titled[0] } : resolve(raw);
  }

  return { sessions, board, threads, identity, sessionsNamed, resolve, look };
}

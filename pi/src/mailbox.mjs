/**
 * The `message` tool: one way to talk to a session, a thread or a channel. The text of the agent goes to the place
 * that it names. This module does the rest: it answers an open ask, wakes the agent that waits for the answer, takes
 * the thread that a handoff gave, and starts a thread in a channel.
 */
import { randomBytes } from "node:crypto";

import { putInChannel } from "./channels.mjs";
import { sessionLine, sessionName, toSession } from "./names.mjs";
import { createObligations } from "./obligations.mjs";
import { createPlaces, NameError, threadTitle } from "./places.mjs";
import { flatText } from "./render_text.mjs";
import { sendOneTime } from "./retry.mjs";

const MAX_TARGETS = 16;
const MAX_TITLE = 100;
/** One line such as "3/8 Run the tests" is a step: the thread shows only the newest one, and it wakes nobody. */
const STEP = /^\s*\d{1,4}\s*\/\s*\d{1,4}\b[^\n]{0,200}$/;
const OWNER = /^@?(?:the )?(?:owner|human|user|operator)$/i;
const NOT_WOKEN = {
  unknown: "no agent has this name now",
  ambiguous: "several agents have this name",
  away: "it does not listen now",
  yourself: "this is you",
  limit: "this thread has used its agent wakes for now",
};
/** The hub no longer waits for this answer: another one came, or the time is over. */
const askEnded = (err) => [404, 409, 410].includes(err?.status) || err?.code === "ask_not_found";

/** The first line of a text without its Markdown marks, as a title. */
export function titleOf(text) {
  const line = flatText(text.split("\n").find((part) => part.trim()) ?? "").replace(/^(?:#+|[-*>]) +/, "").replace(/\*\*|`/g, "");
  if (line.length <= MAX_TITLE) return line;
  const cut = line.slice(0, MAX_TITLE - 1);
  return `${cut.slice(0, cut.lastIndexOf(" ") > MAX_TITLE / 2 ? cut.lastIndexOf(" ") : undefined)}…`;
}

const slugOf = (title) => `${title.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 48).replace(/-+$/, "") || "thread"}-${randomBytes(3).toString("hex")}`;

/**
 * @param {any} client
 * @param {{ directory?: any, subscribeReply?: (watch: { target: Record<string, unknown>, since?: number | null, once?: boolean }) => unknown,
 *   listening?: () => boolean }} [options] `listening`: this session receives messages. A one-shot run does not.
 */
export function createMailbox(client, options = {}) {
  const directory = options.directory ?? null;
  const listening = options.listening ?? (() => true);
  const obligations = createObligations();
  const answers = () => (listening() ? "An answer comes to you as a message." : "This run cannot receive an answer.");
  const link = (threadId) => `${client.baseUrl}/#/thread/${encodeURIComponent(threadId)}`;

  function targetsOf(to) {
    const names = [to].flat();
    if (!names.length || names.some((name) => typeof name !== "string" || !name.trim())) throw new NameError('"to" must be a name, or a list of names');
    if (names.length > MAX_TARGETS) throw new NameError(`"to" takes up to ${MAX_TARGETS} names. For more readers, post in a channel.`);
    return names;
  }

  /** @returns {Promise<{ kind: "Asks", asks: any[] } | { kind: "Session", session: any } | { kind: "Thread", id: string, title: string } | { kind: "Channel", name: string }>} */
  async function target(places, raw, extra) {
    const asks = obligations.asksNamed(raw);
    if (asks.length) return { kind: "Asks", asks };
    if (OWNER.test(raw.trim())) {
      throw new NameError("The owner answers forms: ask with publish({ title, fields }). To tell the owner something, write it in your reply, or post in a channel or a thread.");
    }
    const place = await places.resolve(raw, extra);
    if (place.kind === "Yourself") throw new NameError(`"${flatText(raw)}" is this session.`);
    if (place.kind === "Thread") return { kind: "Thread", id: place.id, title: threadTitle(place.thread) };
    if (place.kind !== "Page") return place;
    const { thread_id: id, title } = place.page.artifact;
    if (!id) throw new NameError("This page has no thread to post on. Start one in a channel, with the link of the page in the text.");
    return { kind: "Thread", id, title: flatText(title) };
  }

  /** The text answers each open ask of one agent. The hub still waits for the newest one at most, and gets the answer. */
  async function answer(asks, text) {
    let reply = null;
    for (const { id } of asks) {
      try {
        reply = await client.reply({ askId: id, text });
      } catch (err) {
        if (!askEnded(err)) throw err;
      }
      obligations.closeAsk(id);
    }
    return reply;
  }

  async function toAgent({ address, name, line, offline }, asks, text) {
    const reply = await answer(asks, text);
    const details = { kind: "session", to: address, name, answered: reply !== null };
    if (reply) return { text: `Answered ${line}.`, details: { ...details, message_id: reply.message_id ?? null } };
    const sent = await client.send({ to: address, text });
    const later = offline ? " It reads the message when it starts again." : "";
    return { text: `Sent to ${line}.${later} ${answers()}`, details: { ...details, message_id: sent?.message_id ?? null } };
  }

  const toSessionPeer = (session, text) =>
    toAgent({ address: session.address, name: sessionName(session), line: sessionLine(session), offline: session.status === "offline" }, obligations.asksOf(session), text);

  // The agent that asked can be one that does not register, such as a script with the client.
  const toAsker = (asks, text) => {
    const { address, handle } = asks[0];
    return toAgent({ address, name: handle ?? address, line: handle ?? address, offline: false }, asks, text);
  };

  /** The thread of a handoff, or of a post for several agents, goes to the first agent that posts on it. */
  async function takeThread(threadId) {
    const work = obligations.work(threadId);
    if (work !== "Offered" && work !== "Mine") return "";
    try {
      await client.sendCommand(threadId, { action: work === "Offered" ? "claim" : "renew" });
      obligations.claimed(threadId, "taken");
      return work === "Offered" ? " You have this thread now: do its work." : "";
    } catch (err) {
      if (![403, 404, 409].includes(err?.status)) throw err;
      obligations.claimed(threadId, "refused");
      if (err.status !== 409) return "";
      const thread = await client.getThread(threadId);
      const owner = flatText(thread?.owner_handle);
      return thread?.record?.state?.phase === "working" && owner && owner !== client.handle ? ` ${owner} has this thread and does its work.` : "";
    }
  }

  function wakeText(wake, message) {
    if (wake && !message?.notified && !message?.not_woken) return " Nobody was woken: this Postbox server is too old for it.";
    const peers = (directory?.peers?.() ?? []).map(toSession).filter(Boolean);
    const name = (address) => {
      const session = peers.find((peer) => peer.address === address);
      return session ? sessionName(session) : address.split("@")[0];
    };
    const woken = (message?.notified ?? []).map(({ notify_peer: peer }) => name(peer));
    const missed = (message?.not_woken ?? []).filter(({ reason }) => reason !== "yourself").map(({ name: who, reason }) => `${flatText(who)} (${NOT_WOKEN[reason] ?? flatText(reason)})`);
    return `${woken.length ? ` Woke ${woken.join(", ")}.` : ""}${missed.length ? ` Not woken: ${missed.join(", ")}.` : ""}`;
  }

  const wakeList = (sessions, owed = []) => {
    const named = new Set(sessions.flatMap((s) => [s.address, s.handle, s.name]));
    const wake = [...sessions.map((s) => s.address), ...owed.filter((name) => !named.has(name))].slice(0, MAX_TARGETS);
    return wake.length ? wake : undefined;
  };

  async function toThread(threadId, title, text, sessions) {
    const step = STEP.test(text);
    const taken = await takeThread(threadId);
    const wake = wakeList(sessions, step ? [] : obligations.owedOn(threadId));
    const message = await sendOneTime((key) => client.postMessage(threadId, { kind: step ? "progress" : "message", body: text, wake, key }));
    if (!step) obligations.pay(threadId);
    directory?.touchThread?.(threadId);
    return { text: `Posted on "${title}".${wakeText(wake, message)}${taken}`, details: { kind: "thread", thread_id: threadId, message } };
  }

  async function toChannel(channel, text, sessions) {
    const title = titleOf(text);
    const thread = await sendOneTime((key) => client.createThread({ slug: slugOf(title), title, key }));
    directory?.seedThread?.(thread);
    // Before the first post, so no answer can come before the watch.
    if (listening()) options.subscribeReply?.({ target: { kind: "thread", thread_id: thread.id }, once: false });
    const placed = channel === "general" ? { channel } : await putInChannel(client, thread.id, channel);
    const wake = wakeList(sessions);
    const message = await sendOneTime((key) => client.postMessage(thread.id, { kind: "message", body: text, wake, key }));
    const where = placed.channel ? `in #${placed.channel}` : `(${placed.channel_note})`;
    return {
      text: `Started the thread "${title}" ${where}: ${link(thread.id)}${wakeText(wake, message)} ${answers()}`,
      details: { kind: "channel", channel: placed.channel ?? null, thread_id: thread.id, thread, message },
    };
  }

  return {
    note: obligations.note,
    /** The start of a session: what it owes comes from the events that it has not read yet. */
    restore(events) {
      obligations.clear();
      for (const event of events) obligations.note(event);
    },

    /**
     * @param {{ to: string | string[], text: string }} input
     * @param {{ extra?: string[] }} [context] Names that the caller already looked for, such as subagents.
     */
    async send({ to, text }, { extra = [] } = {}) {
      if (typeof text !== "string" || !text.trim()) throw new NameError('"text" must have the message');
      const places = createPlaces(client);
      // Every name first: a wrong name in a list sends nothing.
      const targets = [];
      for (const name of targetsOf(to)) targets.push(await target(places, name, extra));
      const boards = targets.filter(({ kind }) => kind === "Thread" || kind === "Channel");
      if (boards.length > 1) throw new NameError("One message goes to one thread or channel. Send a message for each.");
      const sessions = [...new Map(targets.filter(({ kind }) => kind === "Session").map(({ session }) => [session.address, session])).values()];
      const [board] = boards;
      const posts = !board ? sessions.map((session) => () => toSessionPeer(session, text))
        : [() => (board.kind === "Channel" ? toChannel(board.name, text, sessions) : toThread(board.id, board.title, text, sessions))];
      const results = [];
      for (const post of [...targets.filter(({ kind }) => kind === "Asks").map(({ asks }) => () => toAsker(asks, text)), ...posts]) {
        try {
          results.push(await post());
        } catch (err) {
          if (!results.length) throw err;
          // Without the names that have it, the agent sends all of them again.
          throw Object.assign(new Error(`${results.map((result) => result.text).join("\n")}\nThe rest was not sent: ${err?.message ?? err}`, { cause: err }), { code: "sent_in_part" });
        }
      }
      return { text: results.map((result) => result.text).join("\n"), details: results.length === 1 ? results[0].details : { kind: "several", sent: results.map((result) => result.details) } };
    },
  };
}

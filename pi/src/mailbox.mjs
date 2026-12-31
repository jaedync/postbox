/**
 * The `message` tool: one way to talk to a session, a thread or a channel. The text of the agent goes to the place that
 * it names (see parseDestination), and only there. The hub knows which question is open and whose a thread is, so this
 * module keeps no state. `take:<thread>` is a post that also takes the thread, so one agent does its work.
 */
import { randomBytes } from "node:crypto";

import { putInChannel } from "./channels.mjs";
import { NameError, toSession } from "./names.mjs";
import { createPlaces, threadTitle } from "./places.mjs";
import { flatText } from "./render_text.mjs";
import { certain, sendOneTime, why } from "./retry.mjs";

const MAX_TARGETS = 16;
const MAX_TITLE = 100;
/** One line such as "3/8 Run the tests" is a step: the thread shows only the newest one, and it wakes only the agents that `to` names. */
const STEP = /^\s*\d{1,4}\s*\/\s*\d{1,4}\b[^\n]{0,200}$/;
const NOT_WOKEN = {
  unknown: "no agent has this name now",
  ambiguous: "several agents have this name",
  away: "it does not listen now",
  yourself: "this is you",
  limit: "this thread has used its agent wakes for now",
};
/** The hub no longer waits for this answer: another one came, or the time is over. */
const isClosed = (err) => [404, 409, 410].includes(err?.status) || err?.code === "ask_not_found";

/** The first line of a text without its Markdown marks, as a title. */
export function titleOf(text) {
  const line = flatText(text.split("\n").find((part) => part.trim()) ?? "").replace(/^(?:#+|[-*>]) +/, "").replace(/\*\*|`/g, "");
  if (line.length <= MAX_TITLE) return line;
  const cut = line.slice(0, MAX_TITLE - 1);
  return `${cut.slice(0, cut.lastIndexOf(" ") > MAX_TITLE / 2 ? cut.lastIndexOf(" ") : undefined)}…`;
}

const slugOf = (title) => `${title.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 48).replace(/-+$/, "") || "thread"}-${randomBytes(3).toString("hex")}`;

/** One message to one session. The `message` and `publish` tools send with it. A `note` in the result says that no session has the name. */
export const sendToSession = (client, line, address, text, listening = true) => certain(`The message to ${line}`, () => client.send({ to: address, text }), {
  because: (err) => err?.status === 403 && !listening && 'this run has no address on Postbox, so it cannot message a session. Name the session with a channel or a thread, and it gets the post: message({ to: ["#channel", "mira"], text })',
});

/**
 * @param {any} client
 * @param {{ directory?: any, subscribeReply?: (watch: { target: Record<string, unknown>, since?: number | null, once?: boolean }) => unknown,
 *   listening?: () => boolean }} [options] `listening`: this session receives messages. A one-shot run does not.
 */
export function createMailbox(client, options = {}) {
  const directory = options.directory ?? null;
  const listening = options.listening ?? (() => true);
  const answers = () => (listening() ? "An answer comes to you as a message." : "This run cannot receive an answer.");
  const link = (threadId) => `${client.baseUrl}/#/thread/${encodeURIComponent(threadId)}`;

  async function answer(id, text) {
    const reply = await certain("Your answer", () => client.reply({ askId: id, text }), {
      because: (err) => isClosed(err) && "this question is closed. It has an answer, or its time is over. To say it anyway, send a message to the agent that asked",
    });
    return { text: "The agent that asked has your answer.", details: { kind: "answer", ask_id: id, message_id: reply?.message_id ?? null } };
  }

  /** @returns {Promise<{ kind: "Answer", id: string } | { kind: "Session", session: any } | { kind: "Channel", name: string } | { kind: "Thread", id: string, title: string, thread: any, take?: true }>} */
  async function target(places, raw) {
    const place = await places.resolve(raw);
    switch (place.kind) {
      case "Owner": throw new NameError("The owner answers forms: ask with publish({ title, fields }). To tell the owner something, write it in your reply, or post in a channel or a thread.");
      case "Nowhere": throw new NameError('"none" is no place for a message.');
      case "Yourself": throw new NameError(`"${flatText(raw)}" is this session.`);
      case "Thread": return { ...place, title: threadTitle(place.thread) };
      case "Page": {
        const { thread_id: id, title } = place.page.artifact;
        if (!id) throw new NameError("This page has no thread to post on. Start one in a channel, with the link of the page in the text.");
        return { kind: "Thread", id, title: flatText(title), thread: await client.getThread(id), take: place.take };
      }
      default: return place;
    }
  }

  async function toSessionPeer(places, session, text) {
    const line = places.line(session);
    const { message_id = null, note } = await sendToSession(client, line, session.address, text, listening());
    const waits = note || session.status === "offline";
    return {
      text: note ? `${session.address}: ${note}` : `Sent to ${line}.${waits ? " The message waits for it." : ""} ${answers()}`,
      details: { kind: "session", to: session.address, name: places.name(session), message_id, ...(note && { note }), ...(waits && { warning: `waits for ${session.address}` }) },
    };
  }

  /** A handoff to this session waits for its claim, and the first post makes it. Only one agent can have a thread. */
  async function takeThread({ id, thread, take }) {
    const { phase, target: next } = thread?.record?.state ?? {};
    if (!take && (phase !== "waiting_agent" || !next || next === "any")) return "";
    try {
      await client.sendCommand(id, { action: "claim" });
      return " You have this thread now: do its work.";
    } catch (err) {
      if (![403, 409].includes(err?.status)) throw new Error(`Not posted: ${why(err)}`, { cause: err });
      if (!take) return ""; // The handoff is for another agent.
      const now = await client.getThread(id);
      const owner = now?.record?.state?.phase === "working" ? flatText(now.owner_handle) : "";
      if (owner && owner === client.handle) return " You have this thread already.";
      throw new Error(owner ? `Not posted: ${owner} has this thread and does its work.` : "Not posted: no agent can take this thread now.", { cause: err });
    }
  }

  /** Who has the post now. The `warning` is for the row of the call: it names each one that did not wake. */
  function wakeResult(places, wake, message) {
    if (wake && !message?.notified && !message?.not_woken) return { said: " Nobody was woken: this Postbox server is too old for it.", warning: "nobody was woken" };
    const peers = (directory?.peers?.() ?? []).map(toSession).filter(Boolean);
    const name = (address) => {
      const session = peers.find((peer) => peer.address === address);
      return session ? places.name(session) : address;
    };
    const woken = (message?.notified ?? []).map(({ notify_peer: peer }) => name(peer));
    const missed = (message?.not_woken ?? []).filter(({ reason }) => reason !== "yourself").map(({ name: who, reason }) => ({ who: flatText(who), reason: NOT_WOKEN[reason] ?? flatText(reason) }));
    const reasons = missed.map(({ who, reason }) => `${who} (${reason})`).join(", ");
    return {
      said: `${woken.length ? ` Woke ${woken.join(", ")}.` : ""}${missed.length ? ` Not woken: ${reasons}.` : ""}`,
      ...(missed.length && { warning: `not woken: ${missed.map(({ who }) => who).join(", ")}` }),
    };
  }

  const wakeList = (sessions) => (sessions.length ? sessions.map(({ address }) => address) : undefined);

  async function toThread(places, board, text, sessions) {
    const { id, title } = board;
    const taken = await takeThread(board);
    const wake = wakeList(sessions);
    const message = await certain(`The post on "${title}"`, () => sendOneTime((key) => client.postMessage(id, { kind: STEP.test(text) ? "progress" : "message", body: text, wake, key })), { after: taken });
    directory?.touchThread?.(id);
    const { said, ...warning } = wakeResult(places, wake, message);
    return { text: `Posted on "${title}".${said}${taken}`, details: { kind: "thread", thread_id: id, message, ...warning } };
  }

  async function toChannel(places, channel, text, sessions) {
    const title = titleOf(text);
    const thread = await certain(`The thread "${title}"`, () => sendOneTime((key) => client.createThread({ slug: slugOf(title), title, key })));
    directory?.seedThread?.(thread);
    // The thread is on the hub now, so each error from here has its link.
    let coming = answers();
    try {
      // Before the first post, so no answer can come before the watch. The answers to a form go to the agent that asked.
      if (listening()) options.subscribeReply?.({ target: { kind: "thread", thread_id: thread.id, posts_only: true }, once: false });
    } catch (err) {
      coming = `No answer comes to you by itself (${why(err)}). Read the thread later with postbox_read.`;
    }
    const placed = channel === "general" ? { channel } : await putInChannel(client, thread.id, channel);
    const wake = wakeList(sessions);
    const message = await certain("The first post", () => sendOneTime((key) => client.postMessage(thread.id, { kind: "message", body: text, wake, key })),
      { after: ` Its thread is there: ${link(thread.id)}. Read it, and send the text to "${thread.id}" if it is empty. ${coming}` });
    const { said, ...warning } = wakeResult(places, wake, message);
    const where = placed.channel ? `in #${placed.channel}` : `(${placed.channel_note})`;
    return {
      text: `Started the thread "${title}" ${where}: ${link(thread.id)}${said} ${coming}`,
      details: { kind: "channel", channel: placed.channel ?? null, thread_id: thread.id, thread, message, ...warning },
    };
  }

  return {
    /**
     * @param {{ to: string | string[], text: string }} input
     * @param {{ extra?: string[] }} [context] Names that the caller already looked for, such as subagents.
     */
    async send({ to, text }, { extra = [] } = {}) {
      const names = [to].flat();
      if (typeof text !== "string" || !text.trim()) throw new NameError('"text" must have the message');
      if (!names.length || names.some((name) => typeof name !== "string" || !name.trim())) throw new NameError('"to" must be a name, or a list of names');
      if (names.length > MAX_TARGETS) throw new NameError(`"to" takes up to ${MAX_TARGETS} names. For more readers, post in a channel.`);
      const places = createPlaces(client, extra);
      // Every name first: a wrong name in a list sends nothing.
      const targets = [];
      for (const name of names) targets.push(await target(places, name));
      const question = targets.find(({ kind }) => kind === "Answer");
      if (question && targets.length > 1) throw new NameError("An answer goes to one question. Send the other names a message of their own.");
      if (question) return answer(question.id, text);
      const [board, second] = targets.filter(({ kind }) => kind !== "Session");
      if (second) throw new NameError("One message goes to one thread or channel. Send a message for each.");
      const sessions = [...new Map(targets.filter(({ kind }) => kind === "Session").map(({ session }) => [session.address, session])).values()];
      if (board) return board.kind === "Channel" ? toChannel(places, board.name, text, sessions) : toThread(places, board, text, sessions);
      if (sessions.length === 1) return toSessionPeer(places, sessions[0], text);

      const sent = [];
      const failed = [];
      for (const session of sessions) {
        try {
          sent.push(await toSessionPeer(places, session, text));
        } catch (err) {
          failed.push(why(err));
        }
      }
      const said = [...sent.map((result) => result.text), ...failed].join("\n");
      if (failed.length) throw Object.assign(new Error(said), { code: "not_sent_to_all" });
      const warning = sent.map(({ details }) => details.warning).filter(Boolean).join(", ");
      return { text: said, details: { kind: "several", sent: sent.map(({ details }) => details), ...(warning && { warning }) } };
    },
  };
}

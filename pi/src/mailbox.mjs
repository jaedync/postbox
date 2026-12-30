/**
 * The `message` tool: one way to talk to a session, a thread or a channel. The text of the agent goes to the place that
 * it names, and only there. The hub knows which question is open and whose a thread is, so this module keeps no state.
 *
 * Two exact destinations come from the messages that an agent gets, and no other name can hide them:
 *   ask:<id>       the answer to one question
 *   take:<thread>  a post that also takes the thread, so one agent does its work
 */
import { randomBytes } from "node:crypto";

import { putInChannel } from "./channels.mjs";
import { PostboxRpcError } from "./client.mjs";
import { sessionLine, sessionName, toSession } from "./names.mjs";
import { createPlaces, NameError, threadTitle, UNLISTED } from "./places.mjs";
import { flatText } from "./render_text.mjs";
import { sendOneTime } from "./retry.mjs";

const MAX_TARGETS = 16;
const MAX_TITLE = 100;
/** One line such as "3/8 Run the tests" is a step: the thread shows only the newest one, and it wakes nobody. */
const STEP = /^\s*\d{1,4}\s*\/\s*\d{1,4}\b[^\n]{0,200}$/;
const OWNER = /^@?(?:the )?(?:owner|human|user|operator)$/i;
const ANSWER = /^\s*ask:\s*(\S+)\s*$/i;
const TAKE = /^\s*take:/i;
const NOT_WOKEN = {
  unknown: "no agent has this name now",
  ambiguous: "several agents have this name",
  away: "it does not listen now",
  yourself: "this is you",
  limit: "this thread has used its agent wakes for now",
};
/** The hub no longer waits for this answer: another one came, or the time is over. */
const isClosed = (err) => [404, 409, 410].includes(err?.status) || err?.code === "ask_not_found";
/** The message can be on the hub, and only its receipt is lost. The hub has no key for a message, so a repeat is a second one. */
const isLost = (err) => (err instanceof PostboxRpcError ? ["client_timeout", "invalid_json", "socket_closed"].includes(err.code) : !Number.isInteger(err?.status) || err.status >= 500);
const why = (err) => (err instanceof Error ? err.message : String(err));

/** The first line of a text without its Markdown marks, as a title. */
export function titleOf(text) {
  const line = flatText(text.split("\n").find((part) => part.trim()) ?? "").replace(/^(?:#+|[-*>]) +/, "").replace(/\*\*|`/g, "");
  if (line.length <= MAX_TITLE) return line;
  const cut = line.slice(0, MAX_TITLE - 1);
  return `${cut.slice(0, cut.lastIndexOf(" ") > MAX_TITLE / 2 ? cut.lastIndexOf(" ") : undefined)}…`;
}

const slugOf = (title) => `${title.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 48).replace(/-+$/, "") || "thread"}-${randomBytes(3).toString("hex")}`;

/** One message to one session. The `message` and `publish` tools send with it. */
export async function sendToSession(client, session, text, { listening = true, near } = {}) {
  const line = sessionLine(session);
  try {
    return await client.send({ to: session.address, text });
  } catch (err) {
    if (err?.status === 404) throw new NameError(`Not sent: the hub knows no session "${session.address}". ${await near()}`);
    if (err?.status === 403 && !listening) throw new Error("Not sent: this run has no address on Postbox, so it cannot message a session. Name the session with a channel or a thread, and it gets the post: message({ to: [\"#channel\", \"mira\"], text })", { cause: err });
    if (isLost(err)) throw new Error(`No receipt for the message to ${line}, so it can be there already: ${why(err)}`, { cause: err });
    throw new Error(`Not sent to ${line}: ${why(err)}`, { cause: err });
  }
}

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
    try {
      const reply = await client.reply({ askId: id, text });
      return { text: "The agent that asked has your answer.", details: { kind: "answer", ask_id: id, message_id: reply?.message_id ?? null } };
    } catch (err) {
      if (!isClosed(err)) throw err;
      throw new Error("Not sent: this question is closed. It has an answer, or its time is over. To say it anyway, send a message to the agent that asked.", { cause: err });
    }
  }

  /** @returns {Promise<{ kind: "Session", session: any } | { kind: "Thread", id: string, title: string, thread: any, take: boolean } | { kind: "Channel", name: string }>} */
  async function target(places, raw, extra) {
    if (ANSWER.test(raw)) throw new NameError("An answer goes to one question. Send the other names a message of their own.");
    if (OWNER.test(raw.trim())) {
      throw new NameError("The owner answers forms: ask with publish({ title, fields }). To tell the owner something, write it in your reply, or post in a channel or a thread.");
    }
    const take = TAKE.test(raw);
    const place = await places.resolve(raw.replace(TAKE, ""), extra);
    if (take && place.kind !== "Thread") throw new NameError(`"take:" goes with a thread, and "${flatText(raw.replace(TAKE, ""))}" is none.`);
    if (place.kind === "Yourself") throw new NameError(`"${flatText(raw)}" is this session.`);
    if (place.kind === "Thread") return { ...place, title: threadTitle(place.thread), take };
    if (place.kind !== "Page") return place;
    const { thread_id: id, title } = place.page.artifact;
    if (!id) throw new NameError("This page has no thread to post on. Start one in a channel, with the link of the page in the text.");
    return { kind: "Thread", id, title: flatText(title), thread: await client.getThread(id), take };
  }

  async function toSessionPeer(places, session, text) {
    const sent = await sendToSession(client, session, text, { listening: listening(), near: () => places.near(session.address) });
    const later = session.status === UNLISTED ? ` No session with this address is on the list now. ${await places.near(session.address)}`
      : session.status === "offline" ? " It reads the message when it starts again." : "";
    return { text: `Sent to ${sessionLine(session)}.${later} ${answers()}`, details: { kind: "session", to: session.address, name: sessionName(session), message_id: sent?.message_id ?? null } };
  }

  /** A handoff to this session waits for its claim, and the first post makes it. Only one agent can have a thread. */
  async function takeThread({ id, thread, take }) {
    const { phase, target: next } = thread?.record?.state ?? {};
    if (!take && (phase !== "waiting_agent" || !next || next === "any")) return "";
    try {
      await client.sendCommand(id, { action: "claim" });
      return " You have this thread now: do its work.";
    } catch (err) {
      if (![403, 409].includes(err?.status)) throw err;
      if (!take) return ""; // The handoff is for another agent.
      const now = await client.getThread(id);
      const owner = now?.record?.state?.phase === "working" ? flatText(now.owner_handle) : "";
      if (owner && owner === client.handle) return " You have this thread already.";
      throw new Error(owner ? `Not posted: ${owner} has this thread and does its work.` : "Not posted: no agent can take this thread now.", { cause: err });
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

  const wakeList = (sessions) => (sessions.length ? sessions.map(({ address }) => address) : undefined);

  async function toThread(board, text, sessions) {
    const { id, title } = board;
    const taken = await takeThread(board);
    const wake = wakeList(sessions);
    const message = await sendOneTime((key) => client.postMessage(id, { kind: STEP.test(text) ? "progress" : "message", body: text, wake, key }));
    directory?.touchThread?.(id);
    return { text: `Posted on "${title}".${wakeText(wake, message)}${taken}`, details: { kind: "thread", thread_id: id, message } };
  }

  async function toChannel(channel, text, sessions) {
    const title = titleOf(text);
    const thread = await sendOneTime((key) => client.createThread({ slug: slugOf(title), title, key }));
    directory?.seedThread?.(thread);
    // Before the first post, so no answer can come before the watch. The answers to a form go to the agent that asked.
    if (listening()) options.subscribeReply?.({ target: { kind: "thread", thread_id: thread.id, posts_only: true }, once: false });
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
    /**
     * @param {{ to: string | string[], text: string }} input
     * @param {{ extra?: string[] }} [context] Names that the caller already looked for, such as subagents.
     */
    async send({ to, text }, { extra = [] } = {}) {
      const names = [to].flat();
      if (typeof text !== "string" || !text.trim()) throw new NameError('"text" must have the message');
      if (!names.length || names.some((name) => typeof name !== "string" || !name.trim())) throw new NameError('"to" must be a name, or a list of names');
      if (names.length > MAX_TARGETS) throw new NameError(`"to" takes up to ${MAX_TARGETS} names. For more readers, post in a channel.`);
      const [, question] = (names.length === 1 && ANSWER.exec(names[0])) || [];
      if (question) return answer(question, text);

      const places = createPlaces(client);
      // Every name first: a wrong name in a list sends nothing.
      const targets = [];
      for (const name of names) targets.push(await target(places, name, extra));
      const [board, second] = targets.filter(({ kind }) => kind !== "Session");
      if (second) throw new NameError("One message goes to one thread or channel. Send a message for each.");
      const sessions = [...new Map(targets.filter(({ kind }) => kind === "Session").map(({ session }) => [session.address, session])).values()];
      if (board) return board.kind === "Channel" ? toChannel(board.name, text, sessions) : toThread(board, text, sessions);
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
      return { text: said, details: { kind: "several", sent: sent.map((result) => result.details) } };
    },
  };
}

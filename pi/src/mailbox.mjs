/**
 * The `message` tool: one way to talk to a session, a thread or a channel. The text of the agent goes to the place that
 * it names (see parseDestination), and only there. The hub knows which question is open and whose a thread is, so this
 * module keeps no state. `take:<thread>` is a post that also takes the thread, so one agent does its work.
 */
import { randomBytes } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";

import { NameError, sessionLine } from "./names.mjs";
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
export const sendToSession = (client, session, text, { listening, messageTool }) => certain(`The message to ${sessionLine(session)}`, () => client.send({ to: session.address, text }), {
  because: (err) => err?.status === 403 && !listening() && `this run has no address on Postbox, so it cannot message a session. Name the session with a channel or a thread, and it gets the post: ${messageTool()}({ to: ["#channel", "mira"], text })`,
});

/**
 * A new thread in a channel. The hub starts it there or writes nothing, so a channel that refuses shows no text of it, and
 * neither does another one. Each thread without a channel is in #general.
 */
export function startThread(client, channel, title, inbox = false) {
  const thread = { slug: slugOf(title), title };
  return certain(`The thread "${title}"`, () => sendOneTime((key) => (channel === "general" ? client.createThread({ ...thread, key }) : client.startThreadIn(channel, { ...thread, inbox, key }))), {
    because: (err) => channel !== "general" && (err?.status === 404 || err?.status === 405) && `#${channel} is gone, or this Postbox server is too old to start a thread in a channel. "#general" takes it`,
  });
}

/** What the closed row of a call shows in place of "sent". */
export const warningOf = (...parts) => {
  const warning = parts.flat().filter(Boolean).join(", ");
  return warning ? { warning } : {};
};
export const UNWATCHED = "no answer comes by itself";
const NAME_LIMIT_MS = 2000;

/**
 * @param {any} client
 * @param {{ directory?: any, subscribeReply?: (watch: { target: Record<string, unknown>, since?: number | null, once?: boolean }) => unknown,
 *   listening?: () => boolean, messageTool?: () => string }} [options] `listening`: this session receives messages. A one-shot
 *   run does not. `messageTool`: the name of the tool that sends messages in this session.
 */
export function createMailbox(client, options = {}) {
  const directory = options.directory ?? null;
  const listening = options.listening ?? (() => true);
  const messageTool = options.messageTool ?? (() => "message");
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

  async function toSessionPeer(session, text) {
    const { message_id = null, note } = await sendToSession(client, session, text, { listening, messageTool });
    const waits = note || session.status === "offline";
    return {
      text: note ? `${session.address}: ${note}` : `Sent to ${sessionLine(session)}.${waits ? " The message waits for it." : ""} ${answers()}`,
      details: { kind: "session", to: session.address, message_id, ...(note && { note }), ...warningOf(waits && `waits for ${session.address}`) },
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
  function wakeResult(wake, message) {
    if (wake && !message?.notified && !message?.not_woken) return { said: " Nobody was woken: this Postbox server is too old for it.", warning: "nobody was woken" };
    const woken = (message?.notified ?? []).map(({ notify_peer: peer }) => flatText(peer));
    const missed = (message?.not_woken ?? []).filter(({ reason }) => reason !== "yourself").map(({ name: who, reason }) => ({ who: flatText(who), reason: NOT_WOKEN[reason] ?? flatText(reason) }));
    const reasons = missed.map(({ who, reason }) => `${who} (${reason})`).join(", ");
    return {
      said: `${woken.length ? ` Woke ${woken.join(", ")}.` : ""}${missed.length ? ` Not woken: ${reasons}.` : ""}`,
      ...(missed.length && { warning: `not woken: ${missed.map(({ who }) => who).join(", ")}` }),
    };
  }

  const wakeList = (sessions) => (sessions.length ? sessions.map(({ address }) => address) : undefined);

  async function toThread(board, text, sessions) {
    const { id, title } = board;
    const taken = await takeThread(board);
    const wake = wakeList(sessions);
    const message = await certain(`The post on "${title}"`, () => sendOneTime((key) => client.postMessage(id, { kind: STEP.test(text) ? "progress" : "message", body: text, wake, key })), { after: taken });
    directory?.touchThread?.(id);
    const { said, ...warning } = wakeResult(wake, message);
    return { text: `Posted on "${title}".${said}${taken}`, details: { kind: "thread", thread_id: id, message, ...warning } };
  }

  async function toChannel(channel, text, sessions) {
    const title = titleOf(text);
    const thread = await startThread(client, channel, title);
    directory?.seedThread?.(thread);
    // The thread is on the hub now, so each error from here has its link.
    let coming = answers();
    let unwatched = null;
    try {
      // Before the first post, so no answer can come before the watch. The answers to a form go to the agent that asked.
      if (listening()) options.subscribeReply?.({ target: { kind: "thread", thread_id: thread.id, posts_only: true }, once: false });
    } catch (err) {
      unwatched = UNWATCHED;
      coming = `No answer comes to you by itself (${why(err)}). Read the thread later with postbox_read.`;
    }
    const wake = wakeList(sessions);
    const message = await certain("The first post", () => sendOneTime((key) => client.postMessage(thread.id, { kind: "message", body: text, wake, key })),
      { after: ` Its thread is there: ${link(thread.id)}. Read it, and send the text to "${thread.id}" if it is empty. ${coming}` });
    const { said, warning } = wakeResult(wake, message);
    return {
      text: `Started the thread "${title}" in #${channel}: ${link(thread.id)}${said} ${coming}`,
      details: { kind: "channel", channel, thread_id: thread.id, thread, message, ...warningOf(warning, unwatched) },
    };
  }

  return {
    /** The addresses of the sessions that a plain name reaches here. Nobody waits long for a hub that does not answer. */
    find: (name) => Promise.race([createPlaces(client).sessionsNamed(name), delay(NAME_LIMIT_MS, [], { ref: false })]),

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
      if (board) return board.kind === "Channel" ? toChannel(board.name, text, sessions) : toThread(board, text, sessions);
      if (sessions.length === 1) return toSessionPeer(sessions[0], text);

      const sent = [];
      const failed = [];
      for (const session of sessions) {
        try {
          sent.push(await toSessionPeer(session, text));
        } catch (err) {
          failed.push(why(err));
        }
      }
      const said = [...sent.map((result) => result.text), ...failed].join("\n");
      if (failed.length) throw Object.assign(new Error(said), { code: "not_sent_to_all" });
      return { text: said, details: { kind: "several", sent: sent.map(({ details }) => details), ...warningOf(sent.map(({ details }) => details.warning)) } };
    },
  };
}

// Another extension of this session posts without a client or a token, for example the board of a swarm:
//   pi.events.emit("postbox:post", { run, title, body, as, key, kind, thread, done })
// The first post of a run makes its thread in the channel of the project, and the later ones are replies in it. `thread`
// goes on in a thread of an earlier session. `done(error, { thread_id, path })` tells how it ended.
import { randomUUID } from "node:crypto";

import { projectChannel, putInChannel } from "./channels.mjs";
import { isPassing } from "./retry.mjs";

export const POST_EVENT = "postbox:post";
const RETRY_MS = [1000, 4000, 15_000];
const MAX_RUNS = 100;
const MAX_WAITING = 500;
const CLOSE_MS = 3000;

const text = (value) => (typeof value === "string" && value.trim() ? value.trim() : undefined);

const slugOf = (run) => run.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 60) || "run";

/**
 * Open: takes posts. Closing: sends the ones that wait. Ended: sends nothing.
 * @param {{ createThread: Function, postMessage: Function, httpJson: Function }} client
 * @param {{ cwd?: () => string | undefined, sleep?: (ms: number) => Promise<void>, channelOf?: typeof projectChannel, onError?: (err: Error) => void }} [options]
 */
export function createEventPosts(client, { cwd = () => undefined, sleep, channelOf = projectChannel, onError = console.warn } = {}) {
  const wait = sleep ?? ((ms) => new Promise((done) => setTimeout(done, ms).unref?.()));
  /** @type {Map<string, { key: string, cwd?: string, thread?: string, place?: string, last: Promise<void>, waiting: number }>} */
  const runs = new Map();
  /** The posts whose end nobody knows yet. */
  const open = new Set();
  let state = "Open";
  const endOfSession = () => new Error("The session ended before the hub took this post");

  /** Only a request with a key is safe to send again: the hub does its work one time. */
  async function request(send, hasKey) {
    for (const ms of hasKey ? RETRY_MS : []) {
      if (state === "Ended") throw endOfSession();
      try {
        return await send();
      } catch (err) {
        if (!isPassing(err)) throw err;
        await wait(ms);
      }
    }
    if (state === "Ended") throw endOfSession();
    return send();
  }

  async function deliver(run, id, event) {
    if (event.thread && event.thread !== run.thread) Object.assign(run, { thread: event.thread, place: undefined });
    if (!run.thread) {
      const made = await request(() => client.createThread({ slug: slugOf(id), title: event.title ?? id, key: run.key }), true);
      run.thread = made.id;
      const { channel } = await putInChannel(client, made.id, await channelOf(run.cwd));
      if (channel) run.place = `c/${channel}`;
    }
    await request(() => client.postMessage(run.thread, event.message), event.message.key);
    return { thread_id: run.thread, path: `/channels#/${run.place ?? "you"}/t/${encodeURIComponent(run.thread)}` };
  }

  /** Tells the end of a post one time: to its callback, or without one to the error handler. */
  function endOf(event) {
    const finish = (err, posted) => {
      if (!open.delete(finish)) return;
      try {
        if (typeof event?.done === "function") event.done(err, posted);
        else if (err) onError(err);
      } catch (failure) {
        onError(failure);
      }
    };
    open.add(finish);
    return finish;
  }

  /** Takes one event. The posts of a run stay in their order, and one that fails does not stop the next one. */
  function post(event) {
    const finish = endOf(event);
    const id = text(event?.run);
    const body = text(event?.body);
    if (!id || !body) return finish(new Error(`${POST_EVENT} needs "run" and "body"`));
    if (state !== "Open") return finish(endOfSession());
    let run = runs.get(id);
    if (!run) {
      // The oldest run without a waiting post goes. Its thread stays, and a later post of it needs `thread`.
      const idle = runs.size >= MAX_RUNS ? [...runs].find(([, { waiting }]) => !waiting) : null;
      if (idle) runs.delete(idle[0]);
      runs.set(id, run = { key: randomUUID(), cwd: cwd(), last: Promise.resolve(), waiting: 0 });
    }
    if (run.waiting >= MAX_WAITING) return finish(new Error("Too many posts of this run wait for the hub"));
    run.waiting += 1;
    const message = { kind: text(event.kind) ?? "message", body, as: text(event.as), key: text(event.key) };
    run.last = run.last
      .then(() => deliver(run, id, { thread: text(event.thread), title: text(event.title), message }))
      .then((posted) => finish(null, posted), finish)
      .finally(() => { run.waiting -= 1; });
  }

  /** The session ends: the posts that wait have a short time to go out. */
  async function close(ms = CLOSE_MS) {
    if (state !== "Open") return;
    state = "Closing";
    let timer; // It keeps the program alive until then.
    const limit = new Promise((done) => { timer = setTimeout(done, ms); });
    await Promise.race([Promise.allSettled([...runs.values()].map((run) => run.last)), limit]);
    clearTimeout(timer);
    state = "Ended";
    for (const finish of [...open]) finish(endOfSession());
  }

  return { post, close };
}

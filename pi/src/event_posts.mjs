// Another extension of this session posts without a client or a token, for example the board of a swarm:
//   pi.events.emit("postbox:post", { run, title, body, as, key, kind, thread, done })
// The first post of a run makes its thread in the channel of the project, and the later ones are replies in it. `thread`
// goes on in a thread of an earlier session. `done(error, { thread_id, path })` tells how it ended.
import { projectChannel, putInChannel } from "./channels.mjs";

export const POST_EVENT = "postbox:post";
const RETRY_MS = [1000, 4000, 15_000];
const MAX_RUNS = 100;
const MAX_WAITING = 500;

const text = (value) => (typeof value === "string" && value.trim() ? value.trim() : undefined);

/** The hub gave no answer, or it asks for a later try. */
const isPassing = (err) => !Number.isInteger(err?.status) || err.status === 429 || err.status >= 500;

const slugOf = (run) => run.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 60) || "run";

/**
 * @param {{ createThread: Function, postMessage: Function, httpJson: Function }} client
 * @param {{ cwd?: () => string | undefined, sleep?: (ms: number) => Promise<void>, channelOf?: typeof projectChannel, onError?: (err: Error) => void }} [options]
 */
export function createEventPosts(client, { cwd = () => undefined, sleep, channelOf = projectChannel, onError = console.warn } = {}) {
  const wait = sleep ?? ((ms) => new Promise((done) => setTimeout(done, ms).unref?.()));
  /** @type {Map<string, { thread?: string, place?: string, last: Promise<void>, waiting: number }>} */
  const runs = new Map();

  /** Only a post with a key is safe to send again: the hub makes no second one. */
  async function send(thread, message) {
    for (const ms of message.key ? RETRY_MS : []) {
      try {
        return await client.postMessage(thread, message);
      } catch (err) {
        if (!isPassing(err)) throw err;
        await wait(ms);
      }
    }
    return client.postMessage(thread, message);
  }

  async function deliver(run, id, event) {
    if (!run.thread) {
      const made = await client.createThread({ slug: slugOf(id), title: event.title ?? id });
      run.thread = made.id;
      const { channel } = await putInChannel(client, made.id, await channelOf(cwd()));
      if (channel) run.place = `c/${channel}`;
    }
    await send(run.thread, event.message);
    return { thread_id: run.thread, path: `/channels#/${run.place ?? "you"}/t/${encodeURIComponent(run.thread)}` };
  }

  /** Takes one event. The posts of a run stay in their order, and one that fails does not stop the next one. */
  return function post(event) {
    const id = text(event?.run);
    const body = text(event?.body);
    const done = typeof event?.done === "function" ? event.done : () => {};
    if (!id || !body) return done(new Error(`${POST_EVENT} needs "run" and "body"`));
    let run = runs.get(id);
    if (!run) {
      // The oldest run goes. Its thread stays, and a later post of it needs `thread`.
      if (runs.size >= MAX_RUNS) runs.delete(runs.keys().next().value);
      runs.set(id, run = { last: Promise.resolve(), waiting: 0 });
    }
    run.thread ??= text(event.thread);
    if (run.waiting >= MAX_WAITING) return done(new Error("Too many posts of this run wait for the hub"));
    run.waiting += 1;
    const message = { kind: text(event.kind) ?? "message", body, as: text(event.as), key: text(event.key) };
    run.last = run.last
      .then(() => deliver(run, id, { title: text(event.title), message }))
      .then((posted) => done(null, posted), (err) => done(err))
      .catch(onError) // The callback of the other extension failed.
      .finally(() => { run.waiting -= 1; });
  };
}

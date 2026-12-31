// Where a message goes, on a real hub with names that look alike: another case, one name a part of the other, the ID of
// a thread as a name, a title such as "ask:build id", and sessions that the hub knows and does not list.
// `placeOf` says the rules a second time, in the most simple way. Each message must be at that one place, or nowhere.
import test from "node:test";
import assert from "node:assert/strict";

import { startHub, until } from "./helpers/live_hub.mjs";

const NAMES = ["sally", "Sally", "sal", "mira", "mira-2", "general", "infra", "build", "owner", "none"];
const MACHINES = ["desk", "Desk", "mac", "macbook"];
const CHANNELS = ["infra", "sally"];
const ADDRESS = /^[A-Za-z0-9_.-]{1,64}@[A-Za-z0-9_.-]{1,64}$/;

function random(seed) {
  let state = seed;
  const next = () => {
    state = (state * 1103515245 + 12345) % 2147483648;
    return state / 2147483648;
  };
  return { chance: (p) => next() < p, pick: (list) => list[Math.floor(next() * list.length)], shuffle: (list) => list.map((item) => [next(), item]).sort(([a], [b]) => a - b).map(([, item]) => item) };
}

async function makeWorld(t, seed) {
  const dice = random(seed);
  const hub = await startHub(t);
  for (const name of CHANNELS) await hub.owner.httpJson("POST", "/api/channels", { name });
  const threads = [];
  for (const title of ["ask:build id", "mira", "general", "sally@desk", "#infra"]) threads.push(await hub.owner.createThread({ slug: `t-${threads.length}`, title }));
  const { artifact: page } = await hub.owner.publishArtifact({ title: "sally", kind: "markdown", body: "x", threadId: threads[1].id });

  const addresses = dice.shuffle(NAMES.flatMap((name) => MACHINES.map((machine) => `${name}@${machine}`))).slice(0, 12);
  addresses.push(`${threads[0].id}@mac`, `${threads[2].id}@desk`, `mira@${"m".repeat(60)}`);
  for (const address of addresses) await hub.peer(address, dice.pick(NAMES));
  await hub.restart(); // The hub keeps the owner of each address, and its list is empty.
  for (const address of addresses) if (dice.chance(0.6)) await hub.peer(address, dice.pick(NAMES));
  const session = await hub.session("me@desk");
  const asker = await hub.peer("asker@desk", "asker");
  const asks = new Map();
  for (const id of ["build id", "mira", "#infra", "sally@desk", threads[3].id]) {
    asks.set(id, asker.ask({ to: "me@desk", text: `question ${id}`, correlationId: id, timeoutMs: 60_000 }).then(({ reply }) => reply, (err) => `no answer: ${err.code ?? err.message}`));
    await until("the question", () => session.texts().some((text) => text.includes(`question ${id}`)));
  }
  const listed = (await hub.owner.listPeers()).filter((peer) => peer.address !== "me@desk");
  return { dice, hub, session, threads, page, addresses, asks, listed, open: new Set(asks.keys()) };
}

/** The rules: the form of the text names the kind of place, and only an equal name counts. */
function placeOf(raw, { hub, threads, page, listed, open }) {
  const text = raw.trim();
  if (/^ask:/i.test(text)) return open.delete(text.slice(4).trim()) ? `ask ${text.slice(4).trim()}` : null;
  const named = text.replace(/^take:/i, "").trim();
  const thread = threads.find(({ id }) => [id, id.toUpperCase(), `${hub.baseUrl}/#/thread/${id}`].includes(named) || (id === page.thread_id && [page.id, `${hub.baseUrl}/a/${page.id}`].includes(named)));
  if (thread) return `thread ${thread.id}`;
  if (named !== text || /^https?:/.test(text)) return null;
  if (text.indexOf("@", 1) > 0) return ADDRESS.test(text) && text !== "me@desk" ? `inbox ${text}` : null;
  if (text.startsWith("#")) return ["general", ...CHANNELS].includes(text.slice(1).toLowerCase()) ? `channel ${text.slice(1).toLowerCase()}` : null;
  const name = text;
  if (["owner", "none", ""].includes(name.toLowerCase())) return null;
  const found = listed.filter((peer) => peer.handle === name || peer.name === name || (peer.label ?? peer.display_name)?.toLowerCase() === name.toLowerCase());
  return found.length === 1 ? `inbox ${found[0].address}` : null;
}

function textsFor({ hub, threads, page, addresses, listed, asks }) {
  const swap = (text) => [...text].map((c) => (c === c.toUpperCase() ? c.toLowerCase() : c.toUpperCase())).join("");
  const names = [...NAMES, ...listed.flatMap((peer) => [peer.handle, peer.name]), ...threads.map(({ title }) => title)];
  const ids = [...threads.map(({ id }) => id), page.id];
  return [
    ...addresses, ...addresses.map(swap), ...addresses.map((address) => address.slice(0, -1)), "nobody@mac", "me@desk", "a b@mac", "#infra@desk",
    ...names, ...names.map(swap), ...names.map((name) => name.slice(0, 3)), ...names.map((name) => `#${name}`), "@mira", "@sally@desk",
    ...ids, ids[0].toUpperCase(), ...ids.map((id) => `${id}typo`), ...ids.map((id) => id.slice(0, -1)), `take:${ids[0]}`, "take:mira", "take:", `x ${ids[0]}`,
    `${hub.baseUrl}/#/thread/${ids[1]}`, `${hub.baseUrl}/a/${page.id}`, `${hub.baseUrl}/a/${page.id}x`, `${hub.baseUrl}/?artifact=${page.id}#/thread/${ids[0]}`, `https://hub.example/${ids[0]}`,
    ...[...asks.keys()].flatMap((id) => [`ask:${id}x`, `ask:${id}`, `ask:${id}`]), "ask:", "ask: nobody", "ASK:mira",
  ];
}

/** Every place that has the text of a message: its token is in no other message. */
async function findTokens({ hub, asks }, inboxes) {
  const found = new Map();
  const add = (text, place) => { for (const token of text?.match(/token-\d+-/g) ?? []) found.set(token, [...(found.get(token) ?? []), place]); };
  for (const address of inboxes) for (const text of await (await hub.peer(address)).inbox()) add(text, `inbox ${address}`);
  const { placements } = await hub.owner.httpJson("GET", "/api/channels");
  for (const thread of await hub.owner.listThreads()) {
    // A text to a channel starts a thread with that text as its title. Each other message was sent to the thread.
    for (const { body } of await hub.owner.listMessages(thread.id)) add(body, body === thread.title ? `channel ${placements[thread.id] ?? "general"}` : `thread ${thread.id}`);
  }
  for (const [id, answer] of asks) add(await Promise.race([answer, new Promise((done) => setImmediate(done, ""))]), `ask ${id}`);
  return found;
}

for (const seed of [1, 2, 3, 4]) {
  test(`each text names one place, and a message is there or nowhere (seed ${seed})`, async (t) => {
    const world = await makeWorld(t, seed);
    const sent = [];
    const send = async (to, { threads = world.threads, offered = false } = {}) => {
      const token = `token-${sent.length}-`;
      const place = placeOf(to, { ...world, threads });
      const { error, text } = await world.session.message(to, token);
      sent.push({ to, token, place, error, text, offered });
      return { error, text };
    };
    const offered = new Set();
    for (const to of world.dice.shuffle(textsFor(world))) {
      const { error, text } = await send(to);
      if (error) for (const [, list] of text.matchAll(/(?:Names near it|the address of one): (.*?)\.(?: |$)/g)) for (const entry of list.split("; ")) offered.add(entry.split(" ")[0]);
    }
    assert.ok(offered.size > 5, "errors offer names");
    // An error can offer a thread that a text to a channel started: its slug ends in random letters.
    const threads = await world.hub.owner.listThreads();
    offered.add(threads.find(({ id }) => !world.threads.some((thread) => thread.id === id)).id);
    for (const to of offered) await send(to, { threads, offered: true });

    const inboxes = new Set([...world.addresses, "asker@desk", ...sent.flatMap(({ place }) => (place?.startsWith("inbox ") ? [place.slice(6)] : []))]);
    const found = await findTokens(world, inboxes);
    // A name that an error offers must work.
    const wrong = sent.filter(({ token, place, error, offered }) => error !== (place === null) || (found.get(token) ?? []).join() !== (place ?? "") || (offered && error));
    assert.deepEqual(wrong.map(({ to, token, place, text, offered }) => ({ to, offered, place, found: found.get(token), text })), []);
  });
}

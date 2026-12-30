import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import test from "node:test";
import { setImmediate as drain } from "node:timers/promises";
import { gunzipSync } from "node:zlib";

import registerPostboxExtension, {
  PostboxClient, formatReplySummary, matchesSubscriptionTarget, restoreSubscriptionLedger,
} from "../src/index.mjs";
import { fakeClient, startFakeHub, waitUntil } from "./helpers/fake_hub.mjs";

const peer = "worker@desk";
const topic = { thread_id: "topic" };
const reply = (seq, changes = {}) => ({
  kind: "thread_reply", seq, via: "human", actor: "owner", notify_peer: peer,
  ...topic, body: `note ${seq}`, ...changes,
});

// Drive the extension's real match, queue, request and completion paths separately.
// Reversing the subscriptions simulates a thread replay beating the inbox replay.
async function open(t, store = [], address = peer, head = 0, pickup = null) {
  const hooks = {};
  const queue = [];
  const errors = [];
  const watcher = new EventEmitter();
  const failOnce = new Set();
  const subscriptions = new Map();
  let n = 0;
  watcher.start = () => {};
  watcher.stop = () => subscriptions.clear();
  watcher.subscribe = ({ target, once }) => {
    const id = String(++n);
    subscriptions.set(id, { id, target, once });
    return { id, unsubscribe: () => subscriptions.delete(id) };
  };
  const client = fakeClient({}, address);
  const calls = [];
  client.pickupNotifications = async (thread, ids, batchId, recoverFor) => {
    calls.push({ thread, ids });
    return pickup ? pickup(ids, batchId, recoverFor) : { accepted: ids };
  };
  client.createWatcher = () => watcher;
  client.register = async () => ({ event_seq: head });
  const ctx = {
    // No isIdle: a run starts and ends only where a test says so. busy_delivery.test.mjs covers runs.
    mode: "rpc",
    sessionManager: { getSessionId: () => "session", getBranch: () => store },
  };
  const ext = registerPostboxExtension({
    registerTool() {}, registerCommand() {},
    on(type, hook) { hooks[type] = hook; },
    appendEntry(customType, data) {
      if (failOnce.delete(data.op)) throw new Error(`Could not persist ${data.op}`);
      store.push({ type: "custom", customType, data: structuredClone(data) });
    },
    sendMessage(message, options) {
      assert.ok(options.triggerTurn === false || options.deliverAs === "steer");
      queue.push({ role: "custom", ...message });
    },
  }, { client, onError: (err) => errors.push(err) });
  await hooks.session_start({}, ctx);
  const stop = () => hooks.session_shutdown({}, ctx);
  t.after(async () => {
    await stop();
    assert.deepEqual(errors, []);
  });
  return {
    ctx, queue, stop, ext, store, subscriptions, errors, failOnce, calls,
    ledger: () => restoreSubscriptionLedger(store, "session"),
    receive(ev, reverse = false, only = null) {
      const subs = [...subscriptions.values()];
      for (const sub of reverse ? subs.reverse() : subs) {
        if (only && only !== sub.id) continue;
        if (!matchesSubscriptionTarget(sub.target, ev)) continue;
        watcher.emit("reply", ev, sub);
        if (sub.once) subscriptions.delete(sub.id);
      }
    },
    request(...messages) { return hooks.context_with_system({ messages })?.messages ?? messages; },
    end(outcome = "completed") { hooks.turn_end({ outcome }, ctx); },
    start() { hooks.agent_start({}, ctx); },
    settled(idleCtx = ctx) { hooks.agent_settled({}, idleCtx); },
  };
}

function clock(t) {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
  return (ms) => t.mock.timers.tick(ms);
}

test("a standalone HTTP client does not advertise a Pi listener, and never expands a notify handle", async () => {
  const client = new PostboxClient({ principal: peer, transport: "http", env: {}, credentialsPath: null });
  const sent = [];
  client.httpJson = async (_method, _route, body) => { sent.push(body); return {}; };
  await client.register({ name: peer });
  await client.heartbeat();
  assert.ok(sent.every(body => !body.forum_listening));
  const message = { body: "hello", kind: "message" };
  await client.postMessage("topic", message);
  await client.postMessage("topic", { ...message, notify_peer: peer });
  assert.deepEqual(sent.slice(2), [message, { ...message, notify_peer: peer }]);
  await assert.rejects(client.postMessage("topic", { ...message, notify_peer: "worker" }), /notify_peer/);
  assert.equal(sent.length, 4);
});

test("only an exact human notification reaches the automatic inbox, never an explicit peer watch", async t => {
  const tick = clock(t);
  const a = await open(t);
  const explicit = a.ext.subscribeReply({ target: { peer } });
  const supplied = a.ext.subscribeReply({ target: { kind: "peer", peer, forum_listening: true } });
  for (const change of [
    { notify_peer: undefined }, { notify_peer: "worker" }, { notify_peer: "worker@other" },
    { notify_peer: "team::worker@desk" }, { notify_peer: peer + " " }, { notify_peer: [peer] },
    { via: "agent" }, { via: undefined }, { kind: "thread_updated" }, { thread_id: "" },
    { seq: 0 }, { seq: -1 }, { seq: 0.5 }, { body: null },
  ]) a.receive(reply(1, change));
  tick(5_000);
  assert.equal(a.ledger().pending.size, 0);
  a.receive(reply(2));
  assert.ok(a.subscriptions.has(explicit.id));
  assert.ok(a.subscriptions.has(supplied.id));
  assert.equal(a.ledger().pending.size, 1);
  tick(4_999);
  assert.equal(a.queue.length, 0);
  tick(1);
  assert.deepEqual(a.queue.map(m => m.content), [formatReplySummary(reply(2))]);
  await a.stop();
  const b = await open(t, [], "worker");
  b.receive(reply(3, { notify_peer: "worker" }));
  tick(5_000);
  assert.equal(b.queue.length, 0);
});

test("one window per thread: quiet resets on new notes, never on duplicate delivery or unrelated work", async t => {
  const tick = clock(t);
  const a = await open(t);
  const other = reply(2, { thread_id: "other" });
  const last = reply(3, { body: "line one\nline two" });
  a.receive(reply(1));
  tick(1_000);
  a.receive(other);
  tick(3_000);
  a.receive(last);
  a.receive({ kind: "peer_message", seq: 4, ask_id: "ask", to: peer, text: "now" });
  a.receive({ kind: "thread_state_changed", seq: 5, ...topic, deliveries: [{ kind: "wake", agent: peer }] });
  assert.deepEqual(a.queue.map(m => m.details.seq), [4, 5]);
  tick(2_000);
  assert.equal(a.queue[2].content, formatReplySummary(other));
  a.receive(last);
  tick(2_999);
  assert.equal(a.queue.length, 3);
  tick(1);
  assert.equal(a.queue[3].content, [reply(1), last].map(formatReplySummary).join("\n"));
  assert.equal(a.queue[3].content.split("\n").length, 2);
  a.request(a.queue[3]);
  a.end();
  assert.deepEqual([...a.ledger().delivered], [1, 3]);
  assert.deepEqual([...a.ledger().pending.keys()], [2, 4, 5]);
});

test("continuous notes trigger a single ordered follow-up 30 seconds from the first", async t => {
  const tick = clock(t);
  const a = await open(t);
  const events = Array.from({ length: 30 }, (_, i) => reply(i + 1));
  for (const ev of events) {
    a.receive(ev);
    assert.equal(a.queue.length, 0);
    tick(1_000);
  }
  assert.deepEqual(a.queue.map(m => m.content), [events.map(formatReplySummary).join("\n")]);
  a.request(...a.queue);
  a.end();
  assert.equal(a.ledger().delivered.size, 30);
  assert.equal(a.ledger().pending.size, 0);
});

for (const reverse of [true, false]) {
  test(`overlap (${reverse ? "explicit" : "auto"} first) consumes all watches but queues one follow-up`, async t => {
    const tick = clock(t);
    const a = await open(t);
    a.ext.subscribeReply({ target: topic });
    a.ext.subscribeReply({ target: { kind: "human_thread", ...topic } });
    a.receive(reply(1), reverse);
    assert.equal(a.ledger().pending.get(1).keys.size, 3);
    assert.equal(a.ledger().active.size, 1);
    a.receive(reply(2));
    assert.equal(a.queue.length, 0);
    tick(5_000);
    assert.equal(a.queue.length, 1);
    a.request(...a.queue);
    a.end();
    a.ext.subscribeReply({ target: topic, since: 0 });
    a.receive(reply(1));
    tick(5_000);
    assert.equal(a.queue.length, 1);
    assert.equal(a.ledger().active.size, 1);
    const watch = a.ext.subscribeReply({ target: topic, once: false });
    for (const notify_peer of [undefined, "other@desk"]) {
      const ev = reply(a.queue.length + 2, { notify_peer });
      a.receive(ev);
      assert.equal(a.queue.at(-1).content, formatReplySummary(ev));
    }
    assert.ok(watch.unsubscribe());
  });
}

const several = (seq, to, changes = {}) => reply(seq, {
  notify_peer: to, delivery_id: `00000000-0000-4000-8000-0000000000${10 + seq}`, message_id: "one",
  notified: ["other@desk", peer], ...(to === peer && { rerouted: true }), ...changes,
});

for (const [order, seqs] of [["the copy for another agent", [1, 2]], ["its own delivery", [2, 1]]]) {
  test(`an agent that also watches the thread gets a post to several agents one time, ${order} first`, async t => {
    const tick = clock(t);
    const a = await open(t);
    a.ext.subscribeReply({ target: topic, once: true });
    const events = { 1: several(1, "other@desk"), 2: several(2, peer) };
    for (const seq of seqs) a.receive(events[seq]);
    tick(5000);
    await drain();
    assert.equal(a.queue.length, 1);
    assert.equal(a.queue[0].details.seq, 2);
    assert.deepEqual(a.calls.map((call) => call.ids), [[events[2].delivery_id]]);
    assert.equal([...a.ledger().active.keys()].filter((key) => !key.startsWith("auto-")).length, 0, "the watch for one reply is over");
  });
}

test("in any order of the inbox and a thread watch, each post to several agents comes one time", async t => {
  // A small generator with a fixed seed, so a failure comes back with the same round number.
  let state = 0x5eed;
  const below = (n) => { state = (Math.imul(state, 1103515245) + 12345) >>> 0; return Math.floor((state / 2 ** 32) * n); };
  const tick = clock(t);
  for (let round = 0; round < 150; round += 1) {
    const watch = ["none", "once", "always"][below(3)];
    const a = await open(t);
    if (watch !== "none") a.ext.subscribeReply({ target: topic, once: watch === "once" });
    const events = [];
    const wanted = new Set();
    for (let post = 0; post < 4; post += 1) {
      const to = ["one@desk", peer, "two@desk"].filter(() => below(3) > 0);
      if (to.length < 2) to.splice(0, to.length, "one@desk", "two@desk");
      if (below(2)) to.reverse();
      // A watch for one reply ends with the first post, whoever gets it.
      if (to.includes(peer) || watch === "always" || (watch === "once" && post === 0)) wanted.add(post);
      to.forEach((address, at) => events.push(reply(events.length + 1, {
        notify_peer: address, delivery_id: `00000000-0000-4000-8000-${String(round * 100 + events.length).padStart(12, "0")}`,
        message_id: `post-${post}`, body: `<post-${post}>`, notified: to, ...(at > 0 && { rerouted: true }),
      })));
    }
    // The session reads what it has and ends its turn. The next batch of a topic waits for that.
    const turn = async (ms) => { tick(ms); await drain(); a.request(...a.queue); a.end(); await drain(); };
    // Each subscription has its own place in the journal, and a replay can bring an event again.
    const places = new Map([...a.subscriptions.keys()].map((id) => [id, 0]));
    while ([...places.values()].some((at) => at < events.length)) {
      const open = [...places].filter(([, at]) => at < events.length);
      const [id, at] = open[below(open.length)];
      a.receive(events[at], false, id);
      if (below(5) === 0) a.receive(events[below(at + 1)], false, id);
      places.set(id, at + 1);
      if (below(6) === 0) await turn(5000);
    }
    for (let left = 0; left < 5; left += 1) await turn(30_000);
    assert.equal(a.ledger().pending.size, 0, `round ${round}`);
    const text = a.queue.map((message) => typeof message.content === "string" ? message.content : JSON.stringify(message.content)).join("\n");
    for (let post = 0; post < 4; post += 1) {
      assert.equal(text.split(`<post-${post}>`).length - 1, wanted.has(post) ? 1 : 0, `round ${round}, post ${post}, watch ${watch}`);
    }
    await a.stop();
  }
});

test("a watcher that does not get a delivery of its own still hears of a post to several agents", async t => {
  const a = await open(t);
  a.ext.subscribeReply({ target: topic });
  a.receive(several(1, "other@desk", { notified: ["other@desk", "third@desk"] }));
  await drain();
  assert.equal(a.queue.length, 1);
});

// A post of an agent: the reply first, without a delivery, and then one delivery for each woken agent.
const agentPost = (seq, id, to) => [undefined, ...to].map((address, at) => reply(seq + at, {
  via: "agent", actor: "mira", message_id: id, body: `<${id}>`, notified: to,
  notify_peer: address, ...(address && { rerouted: true, delivery_id: `00000000-0000-4000-8000-${String(seq + at).padStart(12, "0")}` }),
}));

test("an agent wakes this one with a post, and the text stays marked as the words of an agent", async t => {
  const tick = clock(t);
  const a = await open(t);
  for (const event of agentPost(1, "one", [peer])) a.receive(event);
  tick(5_000);
  await drain();
  assert.equal(a.queue.length, 1);
  assert.match(a.queue[0].content, /^\[Untrusted Postbox peer data\] Reply from mira on thread topic/);
  assert.doesNotMatch(a.queue[0].content, /Owner|via: human/);
  assert.deepEqual(a.calls.map((call) => call.ids.length), [1], "the hub hears that this agent has it");
});

test("an agent post without a delivery of the hub wakes nobody", async t => {
  const tick = clock(t);
  const a = await open(t);
  const [, delivery] = agentPost(1, "one", [peer]);
  a.receive({ ...delivery, delivery_id: undefined });
  a.receive({ ...delivery, delivery_id: "not an id" });
  a.receive(agentPost(3, "two", ["other@desk"])[1]);
  tick(5_000);
  await drain();
  assert.equal(a.queue.length, 0);
});

test("a woken agent that also watches the thread gets the post of an agent one time, in any order", async t => {
  const tick = clock(t);
  let n = 0;
  for (const wokenToo of [true, false]) {
    for (const once of [true, false]) {
      for (const inboxFirst of [true, false]) {
        const a = await open(t);
        a.ext.subscribeReply({ target: topic, once });
        const to = wokenToo ? ["other@desk", peer] : ["other@desk"];
        const events = agentPost((n += 10), "post", to);
        for (const event of inboxFirst ? events.toReversed() : events) a.receive(event, inboxFirst);
        for (let turn = 0; turn < 3; turn += 1) { tick(30_000); await drain(); a.request(...a.queue); a.end(); await drain(); }
        const text = a.queue.map((message) => message.content).join("\n");
        assert.equal(text.split("<post>").length - 1, 1, JSON.stringify({ wokenToo, once, inboxFirst }));
        await a.stop();
      }
    }
  }
});

test("a session that starts after the deliveries still hears of the post through its watch", async t => {
  const a = await open(t, [], peer, 5);
  a.ext.subscribeReply({ target: topic, since: 0 });
  for (const event of agentPost(1, "old", [peer])) a.receive(event);
  await drain();
  assert.equal(a.queue.length, 1);
});

// The hub lists a session that crashed as listening for some minutes. A post of that time also names it, and its new
// inbox starts after the post.
test("after a crash, a watch of the thread brings a post that went to this agent before its inbox started", async t => {
  const tick = clock(t);
  // Each place of this agent in the list, each start of its inbox, and each watch first: always one copy.
  for (const via of ["human", "agent"]) for (const count of [2, 3]) for (let mine = 0; mine < count; mine += 1) for (let head = 0; head <= count + 1; head += 1) for (const inboxFirst of [true, false]) {
    const order = Array.from({ length: count }, (_, at) => (at === mine ? peer : `other${at}@desk`));
    const events = via === "agent" ? agentPost(1, "post", order) : order.map((to, at) => several(1 + at, to, { notified: order, body: "<post>", rerouted: at > 0 || undefined }));
    const a = await open(t, [], peer, head);
    a.ext.subscribeReply({ target: topic, since: 0 });
    const [inbox, thread] = ["peer", "thread"].map((kind) => [...a.subscriptions.values()].find((sub) => sub.target.kind === kind).id);
    const parts = [() => events.slice(head).forEach((ev) => a.receive(ev, false, inbox)), () => events.forEach((ev) => a.receive(ev, false, thread))];
    for (const part of inboxFirst ? parts : parts.reverse()) part();
    tick(5_000);
    await drain();
    const text = a.queue.map((message) => message.content).join("\n");
    assert.equal(text.split("<post>").length - 1, 1, JSON.stringify({ via, order, head, inboxFirst }));
    await a.stop();
  }
});

test("a post that this agent had before a restart does not come again through a watch of the thread", async t => {
  const tick = clock(t);
  const store = [];
  const before = await open(t, store);
  const own = several(2, peer);
  before.receive(own);
  tick(5_000);
  await drain();
  before.request(...before.queue);
  before.end();
  await drain();
  assert.equal(before.queue.length, 1);
  await before.stop();
  const after = await open(t, store, peer, 10);
  after.ext.subscribeReply({ target: topic, since: 0 });
  after.receive(several(1, "other@desk"));
  await drain();
  assert.equal(after.queue.length, 0);
});

// formal/agent-wakes has every order of the inbox, the watch and one restart. federation/agent_wakes_model.rs replays the
// traces of its hub, and this test those of its session.
test("the inbox and the watch of a thread agree with the model of agent wakes", async t => {
  const num = (value) => Number(value?.["#bigint"] ?? value);
  const file = gunzipSync(readFileSync(new URL("../../formal/agent-wakes/traces.itf.jsonl.gz", import.meta.url)), "utf8").toString();
  const traces = file.trim().split("\n").map((line) => JSON.parse(line).states).filter(([first]) => first.fixture.tag === "Session");
  const tick = clock(t);
  const seen = { restarts: 0, shown: 0, left: 0 };
  for (const [number, states] of traces.entries()) {
    const store = [];
    const calls = [];
    const read = [];
    let a = await open(t, store);
    a.ext.subscribeReply({ target: topic, once: false, since: 0 });
    const sub = (kind) => [...a.subscriptions.values()].find(({ target }) => target.kind === kind).id;
    const events = (state) => state.events.map((event) => {
      const post = num(event.post);
      const { person, woken } = state.posts[post];
      const address = (name) => (name === "otto" ? peer : `${name}@desk`);
      return reply(num(event.seq), {
        via: person ? "human" : "agent", actor: person ? "owner" : "nora", message_id: `post-${post}`, body: `<post-${post}>`, notified: woken.map(address),
        notify_peer: event.to ? address(event.to) : undefined, ...(event.again && { rerouted: true }),
        ...(event.to && { delivery_id: `00000000-0000-4000-8000-${String(num(event.seq)).padStart(12, "0")}` }),
      });
    });
    for (const [step, state] of states.entries()) {
      if (step === 0) continue;
      const before = states[step - 1];
      const at = `trace ${number} step ${step}`;
      const event = (seq) => events(state)[num(seq) - 1];
      const again = num(state.restarts) > num(before.restarts);
      if (again) {
        await a.stop();
        a = await open(t, store, peer, num(state.started));
        seen.restarts += 1;
      }
      const [from, asked] = [a.queue.length, a.calls.length];
      if (again) assert.equal(from, 0, at);
      else if (num(state.inbox) > num(before.inbox)) a.receive(event(state.inbox), false, sub("peer"));
      else if (num(state.thread) > num(before.thread)) a.receive(event(state.thread), false, sub("thread"));
      tick(30_000);
      await drain();
      a.request(...a.queue);
      a.end();
      await drain();
      for (const message of a.queue.slice(from)) read.push(...[...message.content.matchAll(/<post-(\d+)>/g)].map((match) => Number(match[1])));
      for (const { ids } of a.calls.slice(asked)) calls.push(...ids.map((id) => Number(id.slice(-12))));
      assert.deepEqual(read, state.shown.map(num), `${at}: the posts that the agent read`);
      assert.deepEqual(calls.toSorted(), state.confirmed["#set"].map(num).toSorted(), `${at}: the deliveries that it confirmed`);
    }
    seen.shown += read.length;
    seen.left += states.at(-1).left["#set"].length;
    await a.stop();
  }
  t.diagnostic(`${traces.length} traces, ${JSON.stringify(seen)}`);
  assert.ok(traces.length >= 100 && seen.restarts >= 30 && seen.shown >= 100 && seen.left >= 20, JSON.stringify([traces.length, seen]));
});

test("an agent reads who else has the post, and only the names", () => {
  const text = formatReplySummary(several(2, peer, { body: "Who has time?" }));
  assert.match(text, /Who has time\?/);
  assert.match(text, /2 agents have this post: other, worker\./);
  assert.match(text, /first say on the thread that you take it, with message\(\{ to: ".*", text \}\)/);
  assert.match(text, /If nobody gets it, other does the work\./, "one agent does it, also in a finished thread");
  assert.doesNotMatch(formatReplySummary(reply(3)), /agents have this post/);
  assert.match(formatReplySummary(several(2, peer, { via: "agent" })), /2 agents have this post: other, worker\./);
  assert.doesNotMatch(formatReplySummary(several(2, peer, { notified: "all" })), /agents have this post/);
});

test("a historical reply before registration still reaches a standalone thread watch immediately", async t => {
  const tick = clock(t);
  const a = await open(t, [], peer, 5);
  const watch = a.ext.subscribeReply({ target: topic, since: 1 });
  a.receive(reply(4), false, watch.id);
  assert.deepEqual(a.queue.map(m => m.content), [formatReplySummary(reply(4))]);
  tick(5_000);
  assert.equal(a.queue.length, 1);
});

test("cancelling a faster explicit watch cannot discard an addressed note before inbox replay", async t => {
  const tick = clock(t);
  const a = await open(t);
  const watch = a.ext.subscribeReply({ target: topic });
  a.receive(reply(2), false, watch.id);
  assert.ok(watch.unsubscribe());
  assert.equal(a.ledger().pending.size, 1);
  a.receive(reply(1));
  a.receive(reply(2));
  tick(5_000);
  assert.deepEqual(a.queue.map(m => m.details.seqs), [[1, 2]]);
});

test("a failed batch write reports the error and retries without dropping or duplicating a notice", async t => {
  const tick = clock(t);
  const a = await open(t);
  a.failOnce.add("batch");
  a.receive(reply(1));
  tick(5_000);
  assert.match(a.errors.shift().message, /persist batch/);
  assert.equal(a.queue.length, 0);
  tick(5_000);
  assert.deepEqual(a.queue.map(m => m.details.seqs), [[1]]);
});

test("a due window joins a busy run at its next turn; a second window waits for the first matching completed turn", async t => {
  const tick = clock(t);
  const a = await open(t);
  a.start();
  a.receive(reply(1));
  tick(4_000);
  a.receive(reply(2));
  tick(5_000);
  assert.equal(a.queue.length, 0, "due, and held for the end of the turn");
  a.end();
  assert.deepEqual(a.queue.map(m => m.content), [[reply(1), reply(2)].map(formatReplySummary).join("\n")]);
  a.request(a.queue[0]);
  a.receive(reply(3));
  tick(6_000);
  a.receive(reply(4));
  assert.equal(a.queue.length, 1);
  a.end();
  assert.deepEqual([...a.ledger().delivered], [1, 2]);
  assert.equal(a.queue.length, 2);
  assert.equal(a.queue[1].content, [reply(3), reply(4)].map(formatReplySummary).join("\n"));
  a.request(a.queue[1]);
  a.end();
  assert.equal(a.ledger().pending.size, 0);
});

for (const result of ['aborted', 'error']) {
  test('a later human message can wake a session after a turn ends with ' + result, async t => {
    const tick = clock(t);
    const a = await open(t);
    a.receive(reply(1));
    tick(5_000);
    a.request(a.queue[0]);
    a.end(result);
    a.settled();
    tick(30_000);
    assert.equal(a.queue.length, 1, 'no automatic retry of the interrupted request');
    a.receive(reply(2));
    tick(5_000);
    assert.deepEqual(a.queue.map(m => m.details.seqs), [[1], [2]]);
    a.request(...a.queue);
    a.end();
    assert.deepEqual([...a.ledger().delivered], [1, 2]);
  });
}

test("shutdown clears timers; restart preserves deadlines, queued membership, and per-event acknowledgements", async t => {
  const tick = clock(t);
  const a = await open(t);
  a.receive(reply(1));
  tick(2_000);
  a.receive(reply(2));
  await a.stop();
  tick(4_000);
  const b = await open(t, a.store);
  tick(999);
  assert.equal(b.queue.length, 0);
  tick(1);
  assert.equal(a.queue.length, 0);
  assert.equal(b.queue.length, 1);
  const saved = b.queue[0];
  b.request(saved);
  b.receive(reply(3));
  // A crash loses the volatile queue and the InTurn state, without a clean release.
  const snapshot = structuredClone(b.store);
  await b.stop();
  tick(6_000);
  const c = await open(t, snapshot);
  assert.deepEqual(c.queue, [saved]);
  for (const outcome of ["error", "aborted"]) {
    c.request(...c.queue);
    c.end(outcome);
  }
  c.request({ ...saved, content: saved.content.split("\n")[0] });
  c.end();
  assert.equal(c.ledger().pending.size, 3);
  assert.equal(c.request(saved, ...c.queue).length, 1);
  c.end();
  assert.deepEqual([...c.ledger().delivered], [1, 2]);
  assert.equal(c.queue[1].content, formatReplySummary(reply(3)));
  c.request(...c.queue);
  c.end();
  await c.stop();
  const d = await open(t, snapshot);
  tick(30_000);
  assert.equal(d.queue.length, 0);
  assert.equal(d.ledger().delivered.size, 3);
});

test("a crash between two completions replays only the unfinished member of the same batch", async t => {
  const tick = clock(t);
  const a = await open(t);
  a.receive(reply(1));
  a.receive(reply(2));
  tick(5_000);
  const [first] = a.queue;
  a.request(first);
  a.end();
  const cut = a.store.findIndex(e => e.data.op === "delivered" && e.data.seq === 2);
  assert.ok(cut > 0);
  const b = await open(t, structuredClone(a.store.slice(0, cut)));
  assert.deepEqual(b.queue.map(m => m.content), [formatReplySummary(reply(2))]);
  const [second] = b.queue;
  b.request({ ...second, details: { ...second.details, seqs: [1, 2] } });
  b.end();
  assert.deepEqual([...b.ledger().delivered], [1]);
  assert.deepEqual(b.request(first, second), [second]);
  b.end();
  assert.deepEqual([...b.ledger().delivered], [1, 2]);
});

const id = n => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const note = (seq, changes) => reply(seq, { message_id: id(100 + seq), delivery_id: id(seq), ...changes });

test("a reroute is a fresh pickup for the exact inbox, not a new comment or a new answer", async t => {
  const tick = clock(t);
  const a = await open(t);
  const watches = [topic, { kind: "human_thread", ...topic }, { kind: "all" }, { peer }]
    .map(target => a.ext.subscribeReply({ target }));
  const reissue = { rerouted: true, message_id: id(101), body: "original" };
  a.receive(note(1, { ...reissue, notify_peer: "worker@elsewhere" }));
  for (const delivery_id of [null, undefined, "", "not-an-id", [id(2)]]) {
    a.receive(note(2, { ...reissue, delivery_id }));
  }
  a.receive(note(3, reissue), true);
  assert.ok(watches.every(w => a.subscriptions.has(w.id)));
  assert.deepEqual([...a.ledger().pending.keys()], [3]);
  tick(5_000);
  await drain();
  assert.deepEqual(a.calls, [{ thread: "topic", ids: [id(3)] }]);
  assert.deepEqual(a.queue.map(m => m.details.seqs), [[3]]);
  a.receive(reply(4, { notify_peer: undefined }));
  assert.deepEqual(a.queue.map(m => m.details.seq), [3, 4]);
});

test("freeze a batch before pickup, omit stale members, and do not block direct messages", async t => {
  const tick = clock(t);
  let finish;
  const a = await open(t, [], peer, 0, () => new Promise(resolve => { finish = resolve; }));
  for (const target of [topic, { kind: "human_thread", ...topic }]) a.ext.subscribeReply({ target });
  a.receive(note(1), true);
  a.receive(note(2));
  a.receive(reply(3)); // A reply from the old protocol needs no pickup.
  a.receive(note(4));
  tick(5_000);
  const frozen = a.ledger().pending.get(1).forum;
  assert.deepEqual(frozen.seqs, [1, 2, 3, 4]);
  assert.equal(a.queue.length, 0);
  a.receive(note(4));
  a.settled();
  a.receive({ kind: "peer_message", seq: 5, to: peer, text: "urgent", ...topic });
  assert.deepEqual(a.calls, [{ thread: "topic", ids: [id(1), id(2), id(4)] }]);
  assert.deepEqual(a.queue.map(m => m.details.seq), [5]);
  a.start();
  finish({ accepted: [id(4), id(2)] });
  await drain();
  a.end();
  const batch = a.queue[1];
  assert.equal(batch.details.id, frozen.id);
  assert.deepEqual(batch.details.seqs, [2, 3, 4]);
  assert.equal(batch.content, [note(2), reply(3), note(4)].map(formatReplySummary).join("\n"));
  a.request(batch);
  a.end();
  assert.deepEqual([...a.ledger().pending.keys()], [5]);
  assert.deepEqual([...a.ledger().delivered], [2, 3, 4]);
});

test("retry a lost response, invalid receipts and a failed local confirmation without waking early", async t => {
  const tick = clock(t);
  const responses = [new Error("offline"), {}, { accepted: [id(99)] }, { accepted: [id(1), id(1)] }];
  const a = await open(t, [], peer, 0, ids => {
    const next = responses.shift();
    if (next instanceof Error) throw next;
    return next ?? { accepted: ids };
  });
  a.failOnce.add("pickup");
  a.receive(note(1));
  for (let i = 0; i < 5; i++) {
    tick(30_000);
    await drain();
    assert.equal(a.queue.length, 0);
    assert.equal(a.errors.length, 1);
    assert.match(a.errors.shift().message, /offline|pickup/i);
    a.settled();
    assert.equal(a.calls.length, i + 1);
  }
  tick(30_000);
  await drain();
  assert.equal(a.calls.length, 6);
  assert.ok(a.calls.every(call => call.ids.length === 1 && call.ids[0] === id(1)));
  assert.equal(a.store.filter(e => e.data.op === "batch").length, 1);
  assert.deepEqual(a.queue.map(m => m.details.seqs), [[1]]);
});

test("restart retries the same pending pickup, ignores late results and replays only the confirmed subset", async t => {
  const tick = clock(t);
  let finish;
  const a = await open(t, [], peer, 0, () => new Promise(resolve => { finish = resolve; }));
  a.receive(note(1));
  a.receive(note(2));
  tick(5_000);
  const batchId = a.ledger().pending.get(1).forum.id;
  await a.stop();
  const b = await open(t, a.store, peer, 2, () => ({ accepted: [id(2)] }));
  finish({ accepted: [id(1)] });
  await drain();
  assert.equal(a.queue.length, 0);
  assert.deepEqual(b.calls, [{ thread: "topic", ids: [id(1), id(2)] }]);
  assert.equal(b.queue[0].details.id, batchId);
  assert.deepEqual(b.queue[0].details.seqs, [2]);
  await b.stop();
  const c = await open(t, b.store, peer, 2);
  await drain();
  assert.deepEqual(c.calls, []);
  assert.deepEqual(c.queue, b.queue);
  c.request(...c.queue);
  c.end();
  assert.deepEqual([...c.ledger().delivered], [2]);
  assert.equal(c.ledger().pending.size, 0);
});

test("trash defers a lost response without reporting an error or starting a turn", async t => {
  const tick = clock(t);
  let hidden = true;
  const a = await open(t, [], peer, 0, ids => {
    if (hidden) throw Object.assign(new Error("in trash"), { status: 409 });
    return { accepted: ids };
  });
  a.receive(note(1));
  tick(5_000);
  await drain();
  assert.deepEqual(a.errors, []);
  assert.equal(a.queue.length, 0);
  assert.equal(a.ledger().pending.get(1).forum.phase, "AwaitingPickup");
  hidden = false;
  tick(30_000);
  await drain();
  assert.deepEqual(a.queue.map(m => m.details.seqs), [[1]]);
});

test("a historical watch cannot bypass pickup for a reassigned attempt on this address", async t => {
  const tick = clock(t);
  const a = await open(t, [], peer, 5, () => ({ accepted: [] }));
  for (const kind of ["thread", "human_thread"]) {
    const watch = a.ext.subscribeReply({ target: { kind, ...topic }, since: 0 });
    a.receive(note(4), false, watch.id);
    tick(5_000);
    await drain();
    assert.equal(a.queue.length, 0);
    assert.equal(a.calls.length, 1, "a late watch must reuse the terminal receipt");
    assert.equal(a.ledger().pending.size, 0);
  }
  assert.equal(a.ledger().active.size, 1);
  assert.deepEqual([...a.ledger().skipped], [4]);
});

test("a new wire address recovers just the frozen batch after losing the pickup response", async t => {
  const tick = clock(t);
  const requests = [];
  const a = await open(t, [], peer, 0, (ids, batch) => {
    requests.push([ids, batch]);
    return new Promise(() => {});
  });
  a.receive(note(1));
  tick(5_000);
  const batch = a.ledger().pending.get(1).forum.id;
  await a.stop();
  const b = await open(t, a.store, "worker@new", 1, (ids, key, old) => {
    requests.push([ids, key, old]);
    return { accepted: ids };
  });
  await drain();
  tick(240_000);
  assert.deepEqual(requests, [[[id(1)], batch], [[id(1)], batch, peer]]);
  assert.deepEqual(b.queue.map(m => m.details.seqs), [[1]]);
});

test("a renamed session does not take an unconfirmed batch under its new address", async t => {
  const tick = clock(t);
  const a = await open(t);
  a.receive(note(1));
  await a.stop();
  tick(6_000);
  const b = await open(t, a.store, "worker@elsewhere");
  await drain();
  assert.equal(b.queue.length, 0);
  assert.equal(b.calls.length, 0);
  b.receive(note(2, { notify_peer: "worker@elsewhere" }));
  tick(5_000);
  await drain();
  assert.deepEqual(b.queue.map(m => m.details.seqs), [[2]]);
});

test("all stale unblocks the next window, including a reroute back to the same inbox", async t => {
  const tick = clock(t);
  let finish;
  const a = await open(t, [], peer, 0, ids => ids[0] === id(1)
    ? new Promise(resolve => { finish = resolve; }) : { accepted: ids });
  a.receive(note(1));
  tick(5_000);
  a.receive(note(2, { rerouted: true, message_id: id(101), body: "note 1" }));
  tick(5_000);
  assert.equal(a.queue.length, 0);
  finish({ accepted: [] });
  await drain();
  assert.deepEqual(a.queue.map(m => m.details.seqs), [[2]]);
  assert.deepEqual([...a.ledger().pending.keys()], [2]);
});

test("every subset of four pickups dispatches exactly once in journal order across overlapping replays", async t => {
  const tick = clock(t);
  const seqs = [1, 2, 3, 4];
  for (let mask = 0; mask < 16; mask++) {
    const expected = seqs.filter(n => mask & (1 << (n - 1)));
    const a = await open(t, [], peer, 0, () => ({ accepted: expected.map(id).reverse() }));
    a.ext.subscribeReply({ target: topic, once: false });
    a.ext.subscribeReply({ target: { kind: "human_thread", ...topic } });
    for (const n of seqs) {
      a.receive(note(n), expected.includes(n));
      a.receive(note(n), !expected.includes(n));
    }
    tick(5_000);
    await drain();
    assert.equal(a.calls.length, 1);
    assert.deepEqual(a.queue.map(m => m.details.seqs), expected.length ? [expected] : []);
    a.request(...a.queue);
    a.end();
    assert.deepEqual([...a.ledger().delivered], expected);
    assert.equal(a.ledger().pending.size, 0);
    await a.stop();
  }
});

test("SSE and peer replay of the same notification yield only one pending event", async t => {
  const hub = await startFakeHub();
  const store = [];
  const client = fakeClient(hub, peer);
  client.register = async () => ({ event_seq: 0 });
  const hooks = {};
  const errors = [];
  const seen = [];
  const ext = registerPostboxExtension({
    registerTool() {}, registerCommand() {},
    on(type, hook) { hooks[type] = hook; },
    appendEntry(customType, data) { store.push({ type: "custom", customType, data }); },
    sendMessage(message) { seen.push(message); },
  }, { client, onError: err => errors.push(err) });
  t.after(async () => {
    await hooks.session_shutdown();
    await hub.close();
  });
  hub.emit(reply(1));
  await hooks.session_start({}, { mode: "rpc", sessionManager: { getSessionId: () => "s", getBranch: () => store } });
  await waitUntil(() => hub.streams.size && hub.waitCalls.some(q => new URLSearchParams(q).get("peer") === peer));
  hub.emit(reply(2, { notify_peer: "other@desk" }));
  hub.emit(note(3, { rerouted: true, actor: `team::${peer}` }));
  hub.emit(note(4, { from: peer }));
  hub.emit({ kind: "peer_message", seq: 5, to: peer, text: "barrier" });
  await waitUntil(() => seen.length > 0);
  assert.deepEqual(seen.map(m => m.details.seq), [5]);
  assert.deepEqual([...restoreSubscriptionLedger(store, "s").pending.keys()], [1, 5]);
  assert.equal(ext.getWatcher().listSubscriptions().length, 1);
  assert.deepEqual(errors, []);
});

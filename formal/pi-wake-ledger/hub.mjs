// Check the two hub contracts with a prebuilt Postbox binary and an isolated test database.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { PostboxClient } from "../../pi/src/client.mjs";
import { peer, address } from "./session.mjs";

const bin = process.env.POSTBOX_BIN;
if (!bin) throw new Error("Set POSTBOX_BIN to the prebuilt Postbox CLI.");
const home = mkdtempSync(join(tmpdir(), "wake-hub-"));
const env = { HOME: home, PATH: process.env.PATH };
const args = ["--data-dir", home];
function bootstrap(scope) {
  const child = spawnSync(bin, [...args, "token", "bootstrap", "--scope", scope], { env, encoding: "utf8" });
  if (child.status !== 0) throw new Error("Test database initialization failed for " + scope);
  return JSON.parse(child.stdout);
}

// The listener chooses an unused loopback port. Wait for its bind notification, not a fixed delay.
async function endpoint(child) {
  const lines = createInterface({ input: child.stdout });
  try {
    for await (const line of lines) {
      const match = line.match(/listening .* on (http:\/\/\S+)/);
      if (match) return match[1];
    }
    throw new Error("Test hub closed before it reported the listening address.");
  } finally { lines.close(); }
}

async function pickup(agent, human, thread) {
  const send = body => human.postMessage(thread.id, { kind: "reply", body, notify_peer: peer });
  const first = await send("first");
  const second = await send("second");
  const ids = [first.delivery_id, second.delivery_id];
  const [a, b, c] = [randomUUID(), randomUUID(), randomUUID()];
  const claim = async (batch, old) => (await agent.pickupNotifications(thread.id, ids, batch, old)).accepted;
  assert.deepEqual((await agent.pickupNotifications(thread.id, [ids[0]], a)).accepted, [ids[0]]);
  await agent.register({ name: address, forum_listening: true });
  // A recovery request accepts the existing result, but never the untouched ID.
  assert.deepEqual(await claim(a, peer), [ids[0]]);
  await agent.register({ name: peer, forum_listening: true });
  assert.deepEqual(await claim(a), [ids[0]], "late request must respect the negative recovery result");
  const contenders = await Promise.all([claim(b), claim(c)]);
  assert.deepEqual(contenders.flat(), [ids[1]]);
  assert.deepEqual(await Promise.all([claim(b), claim(c)]), contenders);
  console.log("Hub pickup: one winner per ID, stable retries, recovery before and after the original request");
}

async function snapshots(agent, human, thread) {
  for (let n = 3; n <= 201; n++) await human.postMessage(thread.id, { kind: "reply", body: "item " + n });
  let since = thread.event_seq;
  for (const count of [100, 100, 1]) {
    const params = new URLSearchParams({ thread_id: thread.id, since, limit: 100, replies_only: true });
    const page = await agent.httpJson("GET", "/api/events/replay?" + params);
    assert.equal(page.events.length, count);
    assert.equal(page.has_more, count === 100);
    for (const event of page.events) {
      assert.ok(event.seq > since);
      since = event.seq;
    }
    if (page.has_more) assert.equal(page.last_seq, since);
    else assert.ok(page.last_seq >= since);
  }
  console.log("Hub replay: 100 + 100 + 1 ordered replies; both full pages report has_more");
}

async function run() {
  const identities = [bootstrap("agent"), bootstrap("human")];
  const child = spawn(bin, [...args, "serve", "--mode", "hub", "--addr", "localhost:0"], {
    env, stdio: ["ignore", "pipe", "ignore"], timeout: 180000,
  });
  const closed = once(child, "close");
  const clients = [];
  try {
    const baseUrl = await endpoint(child);
    for (const { token, principal_id } of identities) {
      clients.push(new PostboxClient({ baseUrl, token, principal: principal_id, transport: "http", env }));
    }
    const [agent, human] = clients;
    await agent.register({ name: peer, forum_listening: true });
    const thread = await agent.createThread({ slug: "receipts", title: "Receipts" });
    await pickup(agent, human, thread);
    await snapshots(agent, human, thread);
  } finally {
    for (const client of clients) client.close();
    child.kill();
    await closed;
  }
}
try { await run(); } finally { rmSync(home, { recursive: true, force: true }); }

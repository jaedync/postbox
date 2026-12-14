import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import test from "node:test";

import registerPostboxExtension, { PostboxClient } from "../src/index.mjs";
import { fakeClient, startFakeHub } from "./helpers/fake_hub.mjs";

const peer = "worker@desk";

test("a Pi host without a recoverable session does not advertise forum pickup", async t => {
  const hub = await startFakeHub();
  t.after(() => hub.close());
  for (const missing of ["appendEntry", "getSessionId", "getBranch", "sessionFile"]) {
    const hooks = {};
    const client = fakeClient(hub, peer);
    let registration;
    client.register = async body => { registration = body; return { event_seq: 0 }; };
    const pi = {
      registerTool() {}, registerCommand() {}, sendMessage() {}, appendEntry() {},
      on(type, hook) { hooks[type] = hook; },
    };
    const sessionManager = { getSessionId: () => "session", getBranch: () => [] };
    delete pi[missing];
    delete sessionManager[missing];
    if (missing === "sessionFile") sessionManager.getSessionFile = () => undefined;
    registerPostboxExtension(pi, { client });
    try {
      await hooks.session_start({}, { mode: "rpc", sessionManager });
      assert.ok(!registration.forum_listening, missing);
    } finally {
      await hooks.session_shutdown();
    }
  }
});

test("forum HTTP routes use exact addresses and delivery IDs, with no form or read fallback", async t => {
  const calls = [];
  let status = 200;
  let result;
  const server = createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    calls.push([req.method, req.url, req.headers["x-postbox-peer"], raw ? JSON.parse(raw) : null]);
    res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(result));
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const client = new PostboxClient({
    transport: "http", principal: peer, env: {}, credentialsPath: null,
    baseUrl: `http://127.0.0.1:${server.address().port}`,
  });
  t.after(() => client.close());
  const ids = [randomUUID(), randomUUID()];
  const batch = randomUUID();
  const thread = "topic/one";
  const path = "/api/threads/topic%2Fone/notifications";
  result = { accepted: [ids[1]] };
  assert.deepEqual(await client.pickupNotifications(thread, ids, batch), result);
  for (status of [202, 404, 503]) {
    await assert.rejects(client.pickupNotifications(thread, ids, batch), { status });
  }
  await assert.rejects(client.pickupNotifications(thread, ids, "bad"), /batch_id/);
  for (const invalid of [[], ["bad"], [ids[1], ids[1]], Array(1), Array.from({ length: 2049 }, () => randomUUID())]) {
    await assert.rejects(client.pickupNotifications(thread, invalid), /delivery_ids/);
  }
  assert.deepEqual(calls, Array.from({ length: 4 }, () => ["POST", `${path}/pickup`, peer, { delivery_ids: ids, batch_id: batch }]));
  status = 200;
  await client.pickupNotifications(thread, ids, batch, "worker@old");
  assert.deepEqual(calls.at(-1).slice(2), [peer, { delivery_ids: ids, batch_id: batch, recover_for: "worker@old" }]);
});

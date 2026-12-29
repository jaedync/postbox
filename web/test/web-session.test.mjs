// The sign-in of a page: one machine in the API client decides when it ends.
import test from "node:test";
import assert from "node:assert/strict";

import * as client from "../src/api.js";

const { createApiClient } = client;
const LAN_SESSION = "/api/auth/lan-session";
const LOGOUT = "/api/auth/logout";
const json = (status, body = {}) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const tick = () => new Promise((done) => setImmediate(done));

/** A hub that holds each request until the test answers it. It refuses each LAN session unless `lan` is true. */
function heldHub({ lan = false, token = "" } = {}) {
  const held = [];
  const ended = [];
  const store = { token };
  const api = createApiClient({
    getToken: () => store.token,
    clearToken: () => { store.token = ""; },
    onSessionEnded: () => ended.push(api.session?.()),
    fetchImpl: (url, options = {}) => {
      if (url === LAN_SESSION) return Promise.resolve(lan ? json(200, { ok: true }) : json(403, { error: "sign in with the password" }));
      return new Promise((resolve, reject) => {
        held.push({ url, options, answer: (status, body) => { resolve(json(status, body)); return tick(); }, drop: () => { reject(new TypeError("Load failed")); return tick(); } });
      });
    },
  });
  return { api, held, ended, store, take: (url) => held.splice(held.findIndex((request) => request.url === url), 1)[0] };
}
const outcome = (promise) => promise.then(() => "ok", (error) => error);

for (const [name, path, call] of [
  ["Snooze", "/api/threads/t-1/command", (api) => api.sendCommand("t-1", "snooze")],
  ["Trash", "/api/threads/t-1/trash", (api) => api.trashThread("t-1")],
  ["permanent delete", "/api/threads/t-1?now=1", (api) => api.purgeThread("t-1")],
  ["a reaction", "/api/threads/t-1/messages/m-1/reactions", (api) => api.toggleReaction("t-1", "m-1", "👍")],
  ["an answer", "/api/artifacts/a-1/answers", (api) => api.submitArtifactAnswers("a-1", { answers: {} })],
  ["the list", "/api/threads", (api) => api.listThreads()],
  ["the event ticket", "/api/events/ticket", (api) => api.requestEventTicket()],
]) {
  test(`${name}: a refused session ends one time, and its error says so`, async () => {
    const hub = heldHub();
    const first = outcome(call(hub.api));
    const second = outcome(hub.api.getMe());
    await hub.take(path).answer(401, { error: "unauthorized" });
    await hub.take("/api/me").answer(401, { error: "unauthorized" });
    const [error, later] = await Promise.all([first, second]);
    assert.equal(hub.ended.length, 1);
    assert.equal(error.status, 401);
    assert.equal(error.sessionEnded, true);
    assert.equal(later.sessionEnded, true);
    assert.equal(hub.api.session().tag, "SignedOut");
  });
}

test("a request that another module sends through withSession also ends a refused session", async () => {
  const hub = heldHub();
  const res = await hub.api.withSession(async () => json(401));
  assert.equal(res.status, 401);
  assert.equal(hub.ended.length, 1);
});

test("a late 401 of the last sign-in does not end the new one", async () => {
  const hub = heldHub();
  const old = outcome(hub.api.sendCommand("t-1", "snooze"));
  const list = outcome(hub.api.listThreads());
  await hub.take("/api/threads").answer(401);
  assert.equal((await list).sessionEnded, true);
  assert.equal(hub.ended.length, 1);

  hub.api.beginSession();
  const fresh = outcome(hub.api.listThreads());
  await hub.take("/api/threads").answer(200, []);
  assert.equal(await fresh, "ok");
  assert.deepEqual(hub.api.session(), { tag: "SignedIn", epoch: 2 });

  await hub.take("/api/threads/t-1/command").answer(401);
  const error = await old;
  assert.equal(error.sessionEnded, true, "the page has no place for this error");
  assert.equal(hub.ended.length, 1);
  assert.equal(hub.api.session().tag, "SignedIn");

  const now = outcome(hub.api.getMe());
  await hub.take("/api/me").answer(401);
  await now;
  assert.equal(hub.ended.length, 2, "a 401 of the new sign-in ends it");
});

test("a request of the last sign-in asks for no LAN session and is not sent again", async () => {
  let release;
  const sent = [];
  const api = createApiClient({
    getToken: () => "",
    fetchImpl: async (url) => {
      sent.push(url);
      if (url === LAN_SESSION) return json(200, { ok: true });
      await new Promise((done) => { release = done; });
      return json(401);
    },
  });
  const old = outcome(api.trashThread("t-1"));
  await tick();
  api.beginSession?.();
  release();
  assert.equal((await old).status, 401);
  assert.deepEqual(sent, ["/api/threads/t-1/trash"], "the command must not run for the next person");
});

test("a sign-in during the LAN session request stops the second attempt of the old request", async () => {
  let grant;
  const sent = [];
  const api = createApiClient({
    getToken: () => "",
    fetchImpl: async (url) => {
      sent.push(url);
      if (url !== LAN_SESSION) return json(401);
      await new Promise((done) => { grant = done; });
      return json(200, { ok: true });
    },
  });
  const old = outcome(api.trashThread("t-1"));
  await tick();
  api.beginSession?.();
  grant();
  assert.equal((await old).status, 401);
  assert.equal(sent.filter((url) => url.endsWith("/trash")).length, 1);
});

test("a request that waits for the first LAN session is not sent after another sign-in", async () => {
  let grant;
  const sent = [];
  const api = createApiClient({
    getToken: () => "",
    sessionMissing: true,
    fetchImpl: async (url) => {
      sent.push(url);
      if (url !== LAN_SESSION) return json(200, { ok: true });
      await new Promise((done) => { grant = done; });
      return json(200, { ok: true });
    },
  });
  const old = outcome(api.trashThread("t-1"));
  await tick();
  api.beginSession();
  grant();
  const error = await old;
  assert.deepEqual(sent, [LAN_SESSION], "the command must not run for the next person");
  assert.equal(error.sessionEnded, true, "the page has no place for this error");
  assert.equal(await outcome(api.trashThread("t-1")), "ok");
});

test("the LAN session that replaces an ended one keeps the page signed in", async () => {
  const hub = heldHub({ lan: true });
  const list = outcome(hub.api.listThreads());
  await hub.take("/api/threads").answer(401);
  await hub.take("/api/threads").answer(200, []);
  assert.equal(await list, "ok");
  assert.equal(hub.ended.length, 0);
});

test("a wrong password never ends the session", async () => {
  const hub = heldHub();
  for (const [path, call] of [
    ["/api/auth/password", () => hub.api.changePassword("wrong", "next-secret")],
    ["/api/auth/password/remove", () => hub.api.removePassword("wrong")],
    ["/api/auth/login", () => hub.api.loginWithPassword("wrong")],
  ]) {
    const refused = outcome(call());
    await hub.take(path).answer(401, { error: "current password is incorrect" });
    const error = await refused;
    assert.equal(error.message, "current password is incorrect");
    assert.ok(!error.sessionEnded);
  }
  assert.equal(hub.ended.length, 0);
  assert.notEqual(hub.api.session().tag, "SignedOut");
});

test("a 401 that a newer request contradicts asks the list, and the list decides", async () => {
  for (const [status, ends] of [[200, 0], [401, 1]]) {
    const hub = heldHub();
    const slow = outcome(hub.api.getArtifact("a-1"));
    const newer = outcome(hub.api.getMe());
    await hub.take("/api/me").answer(200, { handle: "owner" });
    assert.equal(await newer, "ok");
    await hub.take("/api/artifacts/a-1").answer(401);
    await tick();
    assert.equal(hub.ended.length, 0, "the older answer alone decides nothing");
    await hub.take("/api/threads").answer(status, []);
    const error = await slow;
    assert.equal(error.status, 401);
    assert.equal(Boolean(error.sessionEnded), ends === 1);
    assert.equal(hub.ended.length, ends);
  }
});

test("each late failure of an ended session belongs to that session, and a new token keeps its failures", async () => {
  const hub = heldHub();
  const calls = [outcome(hub.api.sendCommand("t-1", "snooze")), outcome(hub.api.trashThread("t-1"))];
  const list = outcome(hub.api.listThreads());
  await hub.take("/api/threads").answer(401);
  await list;
  hub.api.beginSession();
  await hub.take("/api/threads/t-1/command").answer(500, { error: "disk full" });
  await hub.take("/api/threads/t-1/trash").drop();
  for (const call of calls) assert.equal((await call).sessionEnded, true, "the next reader does not see it");

  const kept = outcome(hub.api.sendCommand("t-1", "snooze"));
  hub.api.beginSession();
  await hub.take("/api/threads/t-1/command").answer(500, { error: "disk full" });
  const error = await kept;
  assert.deepEqual([error.message, error.sessionEnded], ["disk full", undefined]);
});

test("a check that began before a sign-in decides nothing after it", async () => {
  const hub = heldHub();
  const contradicted = async () => {
    const early = outcome(hub.api.sendCommand("t-1", "snooze"));
    const later = outcome(hub.api.getMe());
    await hub.take("/api/me").answer(200, {});
    assert.equal(await later, "ok");
    await hub.take("/api/threads/t-1/command").answer(401);
    return early;
  };
  const old = contradicted();
  await tick();
  await tick();
  const slowCheck = hub.take("/api/threads");
  hub.api.beginSession();
  const fresh = contradicted();
  await tick();
  await tick();
  const check = hub.held.find((request) => request.url === "/api/threads");
  assert.ok(check, "the new sign-in has a check of its own");
  await slowCheck.answer(401);
  assert.equal(hub.ended.length, 0);
  await hub.take("/api/threads").answer(401);
  assert.equal((await fresh).sessionEnded, true);
  assert.equal(hub.ended.length, 1);
  await old;
});

test("a refused command ends at its own time limit, also while the check of the session gets no answer", async () => {
  const clocks = [];
  const timeout = AbortSignal.timeout;
  AbortSignal.timeout = () => { const clock = new AbortController(); clocks.push(clock); return clock.signal; };
  try {
    const hub = heldHub();
    const command = outcome(hub.api.approveDevice("ABCD-1234", { scope: "agent" }));
    const [limit] = clocks;
    const later = outcome(hub.api.getMe());
    await hub.take("/api/me").answer(200, {});
    assert.equal(await later, "ok");
    await hub.take("/api/auth/device/approve").answer(401);
    await tick();
    const check = hub.held.find((request) => request.url === "/api/threads");
    assert.ok(check.options.signal, "the check has a time limit of its own");
    limit.abort(new DOMException("late", "TimeoutError"));
    assert.match((await command).message, /did not answer/);
    assert.equal(hub.ended.length, 0, "no answer decides nothing");
  } finally {
    AbortSignal.timeout = timeout;
  }
});

test("a refused command ends at its own time limit, also while the LAN session gets no answer", async () => {
  const limits = [];
  const timeout = AbortSignal.timeout;
  AbortSignal.timeout = () => { const limit = new AbortController(); limits.push(limit); return limit.signal; };
  try {
    const api = createApiClient({ fetchImpl: (url) => url === LAN_SESSION ? new Promise(() => {}) : Promise.resolve(json(401)) });
    const command = outcome(api.followTopic("t-1", true));
    await tick();
    assert.equal(limits.length, 2, "the command and the LAN session");
    limits[0].abort(new DOMException("late", "TimeoutError"));
    assert.match((await command).message, /did not answer/);
  } finally {
    AbortSignal.timeout = timeout;
  }
});

test("a command, a library page or a discussion that gets no answer ends after a time limit", async () => {
  const limits = [];
  const timeout = AbortSignal.timeout;
  AbortSignal.timeout = (ms) => { limits.push(ms); return AbortSignal.abort(new DOMException("late", "TimeoutError")); };
  try {
    const api = createApiClient({ fetchImpl: async (url, { signal } = {}) => { signal?.throwIfAborted(); return json(200); } });
    const calls = {
      command: () => api.sendCommand("t-1", "snooze"), trash: () => api.trashThread("t-1"),
      restore: () => api.restoreThread("t-1"), purge: () => api.purgeThread("t-1"),
      answers: () => api.submitArtifactAnswers("a-1", { answers: {} }),
      artifactRead: () => api.markArtifactRead("a-1", 1), threadRead: () => api.markThreadRead("t-1"),
      token: () => api.createToken({ scope: "agent", label: "ci" }), signOut: () => api.logout(),
      reaction: () => api.toggleReaction("t-1", "m-1", "👍"), follow: () => api.followTopic("t-1", true),
      approve: () => api.approveDevice("ABCD-1234", { scope: "agent" }), deny: () => api.denyDevice("ABCD-1234"),
      revoke: () => api.revokeToken("tok-1"), comment: () => api.addArtifactComment("a-1", "block", "b-1", "Good."),
      hunk: () => api.reviewHunk("a-1", "h-1", "accept", 1), gallery: () => api.decideGalleryItem("a-1", "i-1", "pick", 1),
      library: () => api.listLibrary({ type: "page" }), discussion: () => api.getThreadTimeline("t-1"), posts: () => api.listMessages("t-1"),
    };
    for (const [name, call] of Object.entries(calls)) {
      limits.length = 0;
      assert.match((await outcome(call())).message ?? "no error", /did not answer/, name);
      assert.deepEqual(limits, [60_000], name);
    }
  } finally {
    AbortSignal.timeout = timeout;
  }
});

test("a list or a ticket that the hub forbids needs another sign-in, and a forbidden command does not", async () => {
  const hub = heldHub();
  const command = outcome(hub.api.sendCommand("t-1", "snooze"));
  await hub.take("/api/threads/t-1/command").answer(403, { error: "human login required" });
  assert.equal((await command).message, "human login required");
  assert.equal(hub.ended.length, 0);
  const list = outcome(hub.api.listThreads());
  await hub.take("/api/threads").answer(403);
  assert.equal((await list).sessionEnded, true);
  assert.equal(hub.ended.length, 1);
});

test("trackSession says whether the sign-in of a command is still the current one", async () => {
  const hub = heldHub();
  const before = hub.api.trackSession();
  assert.equal(before(), true);
  const list = outcome(hub.api.listThreads());
  await hub.take("/api/threads").answer(401);
  await list;
  assert.equal(before(), false);
  hub.api.beginSession();
  assert.equal(before(), false, "the next sign-in can be another person");
  assert.equal(hub.api.trackSession()(), true);
});

// Sign out ----------------------------------------------------------------

test("a sign-out that the hub does not confirm fails and keeps the session", async () => {
  for (const fail of [(r) => r.answer(503), (r) => r.answer(500, { error: "lock poisoned" }), (r) => r.answer(404), (r) => r.answer(405), (r) => r.drop()]) {
    const hub = heldHub();
    const done = outcome(hub.api.logout());
    await fail(hub.take(LOGOUT));
    assert.ok(await done instanceof Error);
    assert.notEqual(hub.api.session().tag, "SignedOut");
    assert.equal(hub.ended.length, 0);
  }
});

test("a sign-out ends the session after the hub confirms it, or when no session was left", async () => {
  for (const status of [200, 401]) {
    const hub = heldHub();
    const done = outcome(hub.api.logout());
    assert.notEqual(hub.api.session().tag, "SignedOut");
    await hub.take(LOGOUT).answer(status, { ok: true });
    assert.equal(await done, "ok");
    assert.equal(hub.api.session().tag, "SignedOut");
    assert.equal(hub.ended.length, 0, "the page that asked shows the result itself");
  }
});

test("a refused token does not confirm the sign-out of the cookie", async () => {
  const hub = heldHub({ token: "revoked" });
  const done = outcome(hub.api.logout());
  const withToken = hub.take(LOGOUT);
  assert.equal(withToken.options.headers.Authorization, "Bearer revoked");
  await withToken.answer(401);
  const withCookie = hub.take(LOGOUT);
  assert.equal(withCookie.options.headers.Authorization, undefined);
  assert.equal(withCookie.options.credentials, "same-origin");
  await withCookie.answer(503);
  assert.equal((await done).status, 503);
  assert.notEqual(hub.api.session().tag, "SignedOut");
});

// The machines --------------------------------------------------------------

/** A small generator with a fixed seed: the same orders in each run. */
function numbers(seed) {
  let value = seed;
  return (limit) => { value = (value * 1103515245 + 12345) % 2147483648; return value % limit; };
}

test("in each order of sign-ins, answers and sign-outs, only the current sign-in can end", async () => {
  const next = numbers(11);
  for (let round = 0; round < 300; round += 1) {
    const hub = heldHub();
    const running = [];
    let epoch = 1;
    let signedOut = false;
    let ends = 0;
    for (let step = 0; step < 30; step += 1) {
      const pick = next(5);
      if (pick === 0) {
        hub.api.beginSession();
        epoch += 1;
        signedOut = false;
      } else if (pick < 3) {
        const done = outcome(hub.api.listThreads());
        await tick();
        running.push({ epoch, done, request: hub.held.pop() });
      } else if (running.length) {
        const { epoch: sentIn, done, request } = running.splice(next(running.length), 1)[0];
        const refused = pick === 4;
        await request.answer(refused ? 401 : 200, []);
        const result = await done;
        const current = sentIn === epoch;
        if (refused && current && !signedOut) { signedOut = true; ends += 1; }
        if (refused) assert.equal(result.sessionEnded, true);
        else assert.equal(result, "ok");
      }
      assert.equal(hub.ended.length, ends);
      assert.equal(hub.api.session().epoch, epoch);
      assert.equal(hub.api.session().tag === "SignedOut", signedOut);
    }
  }
});

test("the LAN session is in one state at a time, and one request asks for it", () => {
  const { transitionLanSession: step } = client;
  const next = numbers(23);
  for (const tag of ["Unknown", "Missing"]) {
    let lan = { tag, grants: 0 };
    for (let i = 0; i < 400; i += 1) {
      const type = ["Ask", "Granted", "Refused", "NoAnswer"][next(4)];
      const before = lan;
      lan = step(lan, { type, answer: i });
      assert.ok(["Unknown", "Requesting", "Present", "Missing"].includes(lan.tag));
      if (before.tag === "Requesting" && type === "Ask") assert.equal(lan, before, "a second request shares the first answer");
      if (before.tag !== "Requesting" && type !== "Ask") assert.equal(lan, before, "an answer needs a request");
      if (before.tag === "Requesting" && type === "NoAnswer") assert.equal(lan.tag, before.before, "no answer changes nothing");
      assert.equal(lan.grants, before.grants + (before.tag === "Requesting" && type === "Granted" ? 1 : 0));
    }
  }
});

test("createSessionLoads isolates in-flight thread loads across SYNC_AUTH_REQUIRED and new sign-ins", async () => {
  const { createSessionLoads } = client;
  const hub = heldHub();
  const loads = createSessionLoads(() => hub.api.trackSession());

  // Session A starts loading t-1.
  const loadA = loads.begin("t-1");
  assert.ok(loadA && loadA.isCurrent());
  assert.equal(loads.has("t-1"), true);
  assert.equal(loads.begin("t-1"), null, "same session deduplicates concurrent loads for the same thread");

  // Session A expires -> SYNC_AUTH_REQUIRED resets in-flight loads.
  const refused = outcome(hub.api.listThreads());
  await hub.take("/api/threads").answer(401);
  await refused;
  loads.reset();
  assert.equal(loadA.isCurrent(), false, "expired session load must be stale");
  assert.equal(loads.has("t-1"), false, "reset clears in-flight lock");
  assert.equal(loads.begin("t-1"), null, "signed-out session cannot start new loads");

  // Session B signs in and starts loading t-1 while Session A's load is still finishing.
  hub.api.beginSession();
  const loadB = loads.begin("t-1");
  assert.ok(loadB && loadB.isCurrent(), "Session B must not be blocked by Session A");
  assert.equal(loadA.isCurrent(), false, "Session A stays stale after Session B signs in");

  // Session A finishes late: must NOT clear Session B's active lock.
  loadA.finish();
  assert.equal(loads.has("t-1"), true, "late Session A finish must not delete Session B lock");
  assert.equal(loadB.isCurrent(), true);

  loadB.finish();
  assert.equal(loads.has("t-1"), false);
});

test("createSessionLoads keeps session ownership across random sign-ins, expirations, resets and completions", async () => {
  const { createSessionLoads } = client;
  const next = numbers(37);
  const hub = heldHub();
  const loads = createSessionLoads(() => hub.api.trackSession());
  let generation = 0;
  let signedOut = false;
  const running = [];
  for (let step = 0; step < 300; step += 1) {
    const roll = next(5);
    if (roll === 0) {
      hub.api.beginSession();
      loads.reset();
      generation += 1;
      signedOut = false;
    } else if (roll === 1 && !signedOut) {
      const list = outcome(hub.api.listThreads());
      await hub.take("/api/threads").answer(401);
      await list;
      loads.reset();
      generation += 1;
      signedOut = true;
    } else if (roll === 2 || roll === 3) {
      const id = `t-${next(4)}`;
      const entry = loads.begin(id);
      if (signedOut) assert.equal(entry, null);
      else if (entry) running.push({ id, gen: generation, entry });
    } else if (running.length) {
      const [item] = running.splice(next(running.length), 1);
      assert.equal(item.entry.isCurrent(), !signedOut && item.gen === generation);
      item.entry.finish();
    }
    for (const item of running) {
      assert.equal(item.entry.isCurrent(), !signedOut && item.gen === generation);
    }
  }
});

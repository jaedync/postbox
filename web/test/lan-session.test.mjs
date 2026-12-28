import test from "node:test";
import assert from "node:assert/strict";

import { createApiClient, normalizePasswordStatus } from "../src/api.js";

const LAN_SESSION = "/api/auth/lan-session";
const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

/** A server that has a cookie session only after it accepts `POST /api/auth/lan-session`. */
function makeServer({ passwordless, bearer = null }) {
  const requests = [];
  const server = { requests, cookie: false, passwordless };
  server.fetchImpl = async (url, opts = {}) => {
    const authorization = opts.headers?.Authorization;
    requests.push({ url, method: opts.method || "GET", authorization, credentials: opts.credentials });
    if (url === LAN_SESSION) {
      if (!server.passwordless) return json(403, { error: "sign in with the password" });
      server.cookie = true;
      return json(200, { ok: true, passwordless: true, configured: false });
    }
    // The server checks a bearer token before the cookie.
    const signedIn = authorization ? authorization === `Bearer ${bearer}` : server.cookie;
    if (!signedIn) return json(401, { error: "Authentication required" });
    return url === "/api/events/ticket" ? json(200, { ticket: "t1" }) : json(200, [{ url }]);
  };
  server.lanRequests = () => requests.filter((r) => r.url === LAN_SESSION);
  return server;
}

test("a client without a session gets one LAN session for all requests that start together", async () => {
  const server = makeServer({ passwordless: true });
  const api = createApiClient({ getToken: () => "", fetchImpl: server.fetchImpl });

  const [threads, ticket, me] = await Promise.all([api.listThreads(), api.requestEventTicket(), api.getMe()]);
  assert.deepEqual(threads, [{ url: "/api/threads" }]);
  assert.equal(ticket, "t1");
  assert.deepEqual(me, [{ url: "/api/me" }]);

  assert.equal(server.lanRequests().length, 1);
  const [lan] = server.lanRequests();
  assert.equal(lan.method, "POST");
  assert.equal(lan.credentials, "same-origin");
  assert.equal(lan.authorization, undefined);
});

test("a request that failed before the LAN session arrived does not ask for a second session", async () => {
  const server = makeServer({ passwordless: true });
  let releaseSlow;
  const slow = new Promise((resolve) => { releaseSlow = resolve; });
  const api = createApiClient({
    getToken: () => "",
    fetchImpl: async (url, opts) => {
      const answer = await server.fetchImpl(url, opts);
      if (url === "/api/me" && answer.status === 401) await slow;
      return answer;
    },
  });
  const me = api.getMe();
  await api.listThreads();
  releaseSlow();
  assert.deepEqual(await me, [{ url: "/api/me" }]);
  assert.equal(server.lanRequests().length, 1);
});

test("a refused LAN session keeps the 401 of the first request for the sign-in screen", async () => {
  const server = makeServer({ passwordless: false });
  const api = createApiClient({ getToken: () => "", fetchImpl: server.fetchImpl });

  const results = await Promise.allSettled([api.listThreads(), api.requestEventTicket()]);
  assert.deepEqual(results.map((r) => r.reason?.status), [401, 401]);
  assert.equal(server.lanRequests().length, 1);
  assert.equal(server.requests.length, 3, "a refused request is not sent again");
});

// A 401 opens the sign-in screen, which a hub without a password cannot pass. A hub that gave no answer
// about the session is a connection problem, and the caller tries again.
for (const [name, answer, status] of [
  ["a lost connection", () => { throw new TypeError("Load failed"); }, undefined],
  ["a restart behind a proxy", () => new Response("", { status: 502 }), 502],
  ["a busy hub", () => json(429, { error: "slow down" }), 429],
]) {
  test(`${name} during the LAN session request is not a refused sign-in`, async () => {
    const server = makeServer({ passwordless: true });
    let down = true;
    const api = createApiClient({
      getToken: () => "",
      fetchImpl: async (url, opts) => (url === LAN_SESSION && down ? answer() : server.fetchImpl(url, opts)),
    });
    const [list, ticket] = await Promise.allSettled([api.listThreads(), api.requestEventTicket()]);
    assert.ok(list.reason instanceof Error && ticket.reason instanceof Error);
    assert.deepEqual([list.reason.status, ticket.reason.status], [status, status]);
    down = false;
    assert.deepEqual(await api.listThreads(), [{ url: "/api/threads" }]);
  });
}

const paths = (server) => server.requests.map((r) => r.url);

test("a page without a session asks for the LAN session before its first requests", async () => {
  const server = makeServer({ passwordless: true });
  const api = createApiClient({ getToken: () => "", fetchImpl: server.fetchImpl, sessionMissing: true });
  assert.deepEqual(paths(server), [], "nothing goes out before the app asks");
  await Promise.all([api.listThreads(), api.requestEventTicket(), api.getMe()]);
  await api.getActivity();
  assert.deepEqual(paths(server), [LAN_SESSION, "/api/threads", "/api/events/ticket", "/api/me", "/api/activity"]);
  assert.equal(server.lanRequests()[0].method, "POST");

  server.cookie = false; // the hub ended this session
  assert.deepEqual(await api.listThreads(), [{ url: "/api/threads" }]);
  assert.equal(server.lanRequests().length, 2);
});

test("a page without a session goes to the sign-in screen when the hub refuses the LAN session", async () => {
  const server = makeServer({ passwordless: false });
  const api = createApiClient({ getToken: () => "", fetchImpl: server.fetchImpl, sessionMissing: true });
  const results = await Promise.allSettled([api.listThreads(), api.requestEventTicket()]);
  assert.deepEqual(results.map((r) => r.reason?.status), [401, 401]);
  assert.deepEqual(paths(server), [LAN_SESSION, "/api/threads", "/api/events/ticket"]);
});

test("a stored token goes out first, also from a page without a session", async () => {
  const server = makeServer({ passwordless: true, bearer: "tok" });
  const api = createApiClient({ getToken: () => "tok", fetchImpl: server.fetchImpl, sessionMissing: true });
  await Promise.all([api.listThreads(), api.getMe()]);
  assert.deepEqual(paths(server), ["/api/threads", "/api/me"]);
});

test("a page without a session asks again after a hub that gave no answer", async () => {
  const server = makeServer({ passwordless: true });
  let down = true;
  const api = createApiClient({
    getToken: () => "",
    sessionMissing: true,
    fetchImpl: async (url, opts) => (url === LAN_SESSION && down ? new Response("", { status: 502 }) : server.fetchImpl(url, opts)),
  });
  await assert.rejects(() => api.listThreads(), (err) => err.status === 502);
  assert.deepEqual(paths(server), [], "no request goes out without a session");
  down = false;
  await api.listThreads();
  assert.deepEqual(paths(server), [LAN_SESSION, "/api/threads"]);
});

test("a request that stops during the wait for the LAN session is not sent", async () => {
  const server = makeServer({ passwordless: true });
  const stop = new AbortController();
  const api = createApiClient({
    getToken: () => "",
    sessionMissing: true,
    fetchImpl: async (url, opts) => { stop.abort(); return server.fetchImpl(url, opts); },
  });
  await assert.rejects(() => api.requestEventTicket(stop.signal), { name: "AbortError" });
  assert.deepEqual(paths(server), [LAN_SESSION]);
});

test("an answer to a form is sent again with the LAN session that replaces an ended one", async () => {
  const server = makeServer({ passwordless: true });
  const api = createApiClient({ getToken: () => "", fetchImpl: server.fetchImpl });
  await api.listThreads();
  server.cookie = false; // the hub ended this session
  const sent = await api.submitArtifactAnswers("form-1", { server_rev: 0, artifact_rev: 1, answers: { go: "Yes" } });
  assert.equal(sent.conflict, false);
  const answers = server.requests.filter((r) => r.url === "/api/artifacts/form-1/answers");
  assert.equal(answers.length, 2);
  assert.deepEqual(answers.map((r) => r.method), ["POST", "POST"]);
  assert.equal(server.lanRequests().length, 2);
});

test("withSession gives the LAN session to a request that another module sends", async () => {
  const server = makeServer({ passwordless: true });
  const api = createApiClient({ getToken: () => "", fetchImpl: server.fetchImpl });
  const res = await api.withSession(() => server.fetchImpl("/api/push/vapid-public-key", { method: "GET" }));
  assert.equal(res.status, 200);
  assert.equal(server.lanRequests().length, 1);
});

test("a valid bearer token or cookie never asks for a LAN session", async () => {
  const server = makeServer({ passwordless: true, bearer: "tok" });
  await createApiClient({ getToken: () => "tok", fetchImpl: server.fetchImpl }).listThreads();
  server.cookie = true;
  await createApiClient({ getToken: () => "", fetchImpl: server.fetchImpl }).listThreads();
  assert.equal(server.lanRequests().length, 0);
});

test("a LAN session replaces a stored token that the server refuses", async () => {
  const server = makeServer({ passwordless: true, bearer: "tok" });
  let stored = "revoked";
  const api = createApiClient({ getToken: () => stored, clearToken: () => { stored = ""; }, fetchImpl: server.fetchImpl });
  assert.deepEqual(await api.listThreads(), [{ url: "/api/threads" }]);
  assert.equal(stored, "");
});

test("a refused LAN session keeps the stored token", async () => {
  const server = makeServer({ passwordless: false });
  let cleared = 0;
  const api = createApiClient({ getToken: () => "revoked", clearToken: () => { cleared += 1; }, fetchImpl: server.fetchImpl });
  await assert.rejects(() => api.listThreads(), (err) => err.status === 401);
  assert.equal(cleared, 0);
});

test("a session that ends after a password is set goes to the sign-in screen", async () => {
  const server = makeServer({ passwordless: true });
  const api = createApiClient({ getToken: () => "", fetchImpl: server.fetchImpl });
  await api.listThreads();
  server.cookie = false;
  server.passwordless = false;
  await assert.rejects(() => api.listThreads(), (err) => err.status === 401);
  assert.equal(server.lanRequests().length, 2);
});

test("a wrong password at sign-in does not ask for a LAN session", async () => {
  const server = makeServer({ passwordless: true });
  const api = createApiClient({ getToken: () => "", fetchImpl: server.fetchImpl });
  await assert.rejects(() => api.loginWithPassword("wrong"), (err) => err.status === 401);
  assert.equal(server.lanRequests().length, 0);
});

test("a wrong current password is an answer, not an ended session", async () => {
  const requests = [];
  const api = createApiClient({
    getToken: () => "",
    fetchImpl: async (url) => {
      requests.push(url);
      return json(401, { error: "current password is incorrect" });
    },
  });
  await assert.rejects(() => api.changePassword("wrong", "next-secret"), /current password is incorrect/);
  await assert.rejects(() => api.removePassword("wrong"), /current password is incorrect/);
  assert.deepEqual(requests, ["/api/auth/password", "/api/auth/password/remove"]);
});

test("password status maps each source, and an unknown answer asks for the current password", () => {
  const status = (raw) => normalizePasswordStatus(raw);
  assert.deepEqual(
    status({ configured: false, password_source: "none", passwordless_lan: true, can_remove_password: false }),
    { passwordSource: "none", passwordlessLan: true, canRemovePassword: false },
  );
  assert.deepEqual(
    status({ configured: true, password_source: "stored", passwordless_lan: false, can_remove_password: true }),
    { passwordSource: "stored", passwordlessLan: false, canRemovePassword: true },
  );
  assert.deepEqual(
    status({ configured: true, password_source: "env", passwordless_lan: false, can_remove_password: false }),
    { passwordSource: "env", passwordlessLan: false, canRemovePassword: false },
  );
  for (const raw of [null, {}, { password_source: "other" }, { is_default_password: false }]) {
    assert.deepEqual(status(raw), { passwordSource: "stored", passwordlessLan: false, canRemovePassword: false });
  }
});

test("the page shows its own text for a lost connection and for the page of a proxy", async () => {
  const { isTransientError } = await import("../src/api.js");
  const text = "The hub did not answer. Try again.";
  for (const [answer, status] of [
    [() => { throw new TypeError("Load failed"); }, undefined],
    [() => { throw new DOMException("The operation timed out.", "TimeoutError"); }, undefined],
    [() => new Response("<html>502 Bad Gateway</html>", { status: 502 }), 502],
  ]) {
    const api = createApiClient({ getToken: () => "", fetchImpl: async () => answer() });
    const err = await api.listThreads().catch((e) => e);
    assert.equal(err.message, text);
    assert.equal(err.status, status);
    assert.equal(isTransientError(err), true);
  }
  const refused = createApiClient({ getToken: () => "", fetchImpl: async () => json(409, { error: "thread is already claimed" }) });
  assert.equal((await refused.listThreads().catch((e) => e)).message, "thread is already claimed");
  const busy = createApiClient({ getToken: () => "", fetchImpl: async () => json(500, { error: "disk full" }) });
  assert.equal((await busy.listThreads().catch((e) => e)).message, "disk full", "an answer of the hub keeps its text");
});

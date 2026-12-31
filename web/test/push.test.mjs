import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";

const workerSource = readFileSync(new URL("../sw.js", import.meta.url), "utf8");
const origin = "https://app.example";
const configPath = "/api/push/vapid-public-key";
const subscriptions = "/api/push/subscriptions";
const point = Buffer.alloc(65, 4);
const publicKey = point.toString("base64url");
const keys = { p256dh: publicKey, auth: Buffer.alloc(16, 5).toString("base64url") };
const endpoint = "https://push.example/sub";

function worker(windows = [], globals = {}) {
  const listeners = {};
  // A notification with the same tag replaces the earlier notification in the browser.
  const visible = new Map();
  const opened = [];
  const self = {
    location: { origin },
    addEventListener(type, handler) { listeners[type] = handler; },
    clients: {
      matchAll: async () => windows,
      openWindow: async (url) => opened.push(url),
    },
    registration: {
      showNotification: async (title, options) => visible.set(options.tag, { title, ...options }),
    },
  };
  vm.runInNewContext(workerSource, { self, URL, ...globals });
  async function send(type, details = {}) {
    let completion;
    assert.equal(typeof listeners[type], "function", `missing worker listener: ${type}`);
    listeners[type]({ ...details, waitUntil(p) { completion = p; } });
    assert.ok(completion, `worker must keep ${type} alive`);
    await completion;
  }
  return {
    self, visible, opened, listeners, send,
    push: (payload) => send("push", { data: { json: () => payload } }),
  };
}

test("push displays only fixed copy and collapses retries, not different requests", async () => {
  const w = worker();
  const payload = { thread_id: "t-1", title: "sensitive", body: "sensitive", url: "https://other.example/sensitive" };
  await Promise.all([w.push(payload), w.push(payload), w.push({ ...payload, thread_id: "t-2" })]);
  assert.equal(w.visible.size, 2);
  for (const [tag, n] of w.visible) {
    assert.ok(tag);
    assert.equal(n.title, "Postbox");
    assert.ok(n.body);
    assert.doesNotMatch(JSON.stringify(n), /sensitive|other\.example/);
    assert.equal(n.renotify, false);
  }
});

test("a tap on an alert uses each page of the app, also one that opened from the link of an artifact", async () => {
  const seen = [];
  const page = (path) => ({ url: origin + path, postMessage: (data) => seen.push([path, data.threadId]), focus: async () => {} });
  const tap = (w) => w.send("notificationclick", { notification: { close() {}, data: { threadId: "t-1" } } });
  for (const path of ["/", "/#/you", "/channels", "/?artifact=a-1", "/?artifact=a-1#/artifacts"]) {
    const w = worker([page(path)]);
    await tap(w);
    assert.deepEqual([seen.splice(0), w.opened], [[[path, "t-1"]], []], path);
  }
  for (const path of ["/mail", "/a/a-1/", "/?demo=1", "/?artifact=a-1&demo=1"]) {
    const w = worker([page(path)]);
    await tap(w);
    assert.deepEqual([seen.splice(0), w.opened], [[], [origin + "/#/thread/t-1"]], path);
  }
});

test("push updates the badge only for integer counts in range, on either Badging API", async () => {
  for (const host of ["registration", "navigator"]) {
    const w = worker();
    const calls = [];
    w.self.navigator = {};
    Object.assign(w.self[host], {
      setAppBadge(count) { assert.equal(this, w.self[host]); calls.push(count); },
      clearAppBadge() { assert.equal(this, w.self[host]); calls.push("clear"); },
    });
    let id = 0;
    const invalid = [-1, 1000, 2.5, NaN, Infinity, null, undefined, "5", false, [], {}];
    // Any sequence of malformed or legacy payloads preserves the last valid badge.
    for (const previous of [1, 999, 0, 23]) {
      await w.push({ thread_id: `t-${++id}`, count: previous });
      const expected = [previous === 0 ? "clear" : previous];
      for (const count of invalid) {
        await w.push({ thread_id: `t-${++id}`, count });
        assert.equal(w.visible.size, id);
        assert.deepEqual(calls, expected);
      }
      calls.length = 0;
    }
  }
});

test("push starts the alert promptly and keeps both operations alive until the badge settles", async () => {
  const w = worker();
  const badge = Promise.withResolvers();
  w.self.navigator = { setAppBadge() { return badge.promise; } };
  const complete = w.push({ thread_id: "t", count: 3 }).then(() => "complete");
  assert.equal(w.visible.size, 1);
  assert.equal(await Promise.race([complete, new Promise(resolve => setImmediate(resolve, "pending"))]), "pending");
  badge.resolve();
  assert.equal(await complete, "complete");
});

test("a denied or broken badge never suppresses the visible alert", async () => {
  const w = worker();
  w.self.navigator = {
    setAppBadge() { throw new Error("Unsupported"); },
    async clearAppBadge() { throw new Error("Not allowed"); },
  };
  for (const count of [1, 0]) {
    await w.push({ thread_id: `t-${count}`, count, title: "private", body: "private" });
  }
  assert.equal(w.visible.size, 2);
  for (const n of w.visible.values()) {
    assert.equal(n.title, "Postbox");
    assert.equal(n.body, "Open Postbox to check your inbox.");
    assert.doesNotMatch(JSON.stringify(n), /private|count/);
  }
});

test("empty, malformed and adversarial payloads use a generic alert and open only the inbox", async () => {
  const w = worker();
  await w.send("push");
  await w.send("push", { data: { json() { throw new SyntaxError(); } } });
  for (const id of [null, 1, [], {}, "", "a/b", "x?y", "a#b", "x%23y", "javascript:bad", "a".repeat(129)]) {
    await w.push({ thread_id: id, url: "https://other.example/" });
    assert.equal(w.visible.size, 1);
    const n = [...w.visible.values()][0];
    assert.equal(n.title, "Postbox");
    await w.send("notificationclick", { notification: { ...n, close() {} } });
    assert.equal(w.opened.at(-1), `${origin}/`);
  }
  await w.send("notificationclick", { notification: { data: { threadId: "../", url: "//other.example" }, close() {} } });
  assert.equal(w.opened.at(-1), `${origin}/`);
});

test("notification click closes the alert and opens a validated thread in a new context", async () => {
  const w = worker(["https://other.example/", `${origin}/?demo=1`, `${origin}/api/artifacts/one`].map((url) => ({
    url, focus: assert.fail, postMessage: assert.fail,
  })));
  for (const id of ["a", "a-B_c7", "z".repeat(128)]) {
    await w.push({ thread_id: id });
    const n = [...w.visible.values()].at(-1);
    let closed = false;
    await w.send("notificationclick", { notification: { ...n, close() { closed = true; } } });
    assert.ok(closed);
    assert.equal(w.opened.at(-1), `${origin}/#/thread/${id}`);
  }
});

test("a post has its own alert, and a click opens it in its channel", async () => {
  const w = worker();
  const post = { thread_id: "t-1", channel: "infra", url: "https://other.example/", title: "sensitive", count: 0 };
  await w.push(post);
  await w.push({ thread_id: "t-1" });
  assert.deepEqual([...w.visible.keys()], ["postbox-post-t-1", "postbox-thread-t-1"], "a question stays beside a post");
  const alert = w.visible.get("postbox-post-t-1");
  assert.doesNotMatch(JSON.stringify(alert), /sensitive|other\.example|infra(?!"})/);
  assert.equal(alert.renotify, true);
  const click = (data) => w.send("notificationclick", { notification: { data, close() {} } });
  await click(alert.data);
  assert.deepEqual(w.opened, [`${origin}/#/c/infra/t/t-1`]);

  // A name that no channel can have opens the thread in Mail, and a post without a thread opens the inbox.
  for (const channel of ["../x", "Infra", "", "a".repeat(41), 7, null]) {
    await w.push({ ...post, thread_id: "t-2", channel });
    await click(w.visible.get("postbox-thread-t-2").data);
    assert.equal(w.opened.at(-1), `${origin}/#/thread/t-2`);
  }
  await click({ threadId: "../", channel: "infra" });
  assert.equal(w.opened.at(-1), `${origin}/`);
});

test("a click uses the open app, also at its earlier address, and not Mail", async () => {
  const posted = [];
  const page = (path) => ({ url: origin + path, postMessage: (data) => posted.push([path, { ...data }]), async focus() {} });
  const click = (w, data) => w.send("notificationclick", { notification: { data, close() {} } });
  for (const path of ["/", "/channels"]) {
    const w = worker([page("/mail"), page(path)]);
    await click(w, { threadId: "t-1", channel: "infra" });
    await click(w, { threadId: "t-1" });
    assert.deepEqual(posted.splice(0), [
      [path, { type: "postbox:open-post", threadId: "t-1", channel: "infra" }],
      [path, { type: "postbox:open-thread", threadId: "t-1" }],
    ]);
    assert.deepEqual(w.opened, []);
  }
  const w = worker([page("/mail")]);
  await click(w, { threadId: "t-1" });
  assert.deepEqual([posted, w.opened], [[], [`${origin}/#/thread/t-1`]]);
});

test("the page takes away the alerts of the posts that its reader sees", async () => {
  const { closePostAlerts } = await import("../src/push.js");
  const closed = [];
  const alert = (threadId, channel) => ({ data: { threadId, channel }, close: () => closed.push(threadId) });
  const registration = { getNotifications: async () => [alert("a", "infra"), alert("b", "postbox"), alert("question"), { close: assert.fail }] };
  const env = (permission) => ({ Notification: { permission }, navigator: { serviceWorker: { getRegistration: async () => registration } } });
  await closePostAlerts(({ channel }) => channel === "infra", env("granted"));
  assert.deepEqual(closed, ["a"]);
  await closePostAlerts(assert.fail, env("default"));
  await closePostAlerts(assert.fail, {});
});

test("no request of a page goes through the worker", () => {
  // WebKit waits up to 70 seconds for a worker with a fetch listener that does not answer.
  assert.equal(worker().listeners.fetch, undefined);
});

test("a new worker takes over at once and removes the caches of earlier workers", async () => {
  const names = new Set(["postbox-pwa-v10", "postbox-pwa-v11", "another-cache"]);
  const calls = [];
  const w = worker([], { caches: { keys: async () => [...names], delete: async (name) => names.delete(name) } });
  w.self.skipWaiting = async () => calls.push("skipWaiting");
  w.self.clients.claim = async () => calls.push("claim");
  await w.send("install");
  await w.send("activate");
  assert.deepEqual(calls, ["skipWaiting", "claim"]);
  assert.deepEqual([...names], ["another-cache"]);
});

function element() {
  return {
    ownerDocument: { createElement: element }, dataset: {}, attrs: {}, listeners: {},
    setAttribute(key, value) { this.attrs[key] = String(value); },
    removeAttribute(key) { delete this.attrs[key]; },
    addEventListener(type, fn) { this.listeners[type] = fn; },
    replaceChildren(...nodes) { this.children = nodes; },
  };
}

function browser() {
  const stored = new Map();
  const calls = [];
  const events = {};
  const f = {
    current: null, updates: 0, reports: [], decision: "granted", config: { enabled: true, public_key: publicKey },
    api: { isDemo: false, withSession: (send) => send() }, container: element(), stored, calls, events,
    sub: {
      options: { applicationServerKey: point },
      toJSON() { return { endpoint, keys }; },
      async unsubscribe() { calls.push("unsubscribe"); f.current = null; return true; },
    },
  };
  const manager = {
    getSubscription: async () => f.current,
    async subscribe(options) {
      calls.push("subscribe");
      assert.equal(options.userVisibleOnly, true);
      assert.deepEqual(Buffer.from(options.applicationServerKey), point);
      return (f.current = f.sub);
    },
  };
  const registration = f.registration = {
    active: {}, pushManager: manager,
    async update() {
      f.updates++;
      if (f.offline) throw new TypeError("Load failed");
      await new Promise(() => {});
    },
  };
  f.env = {
    isSecureContext: true, PushManager: class {}, location: { origin, hash: "" },
    document: { visibilityState: "visible", addEventListener(type, fn) { events[type] = fn; } },
    navigator: { serviceWorker: {
      async register(path) { calls.push("register"); assert.equal(path, "./sw.js"); return registration; },
      ready: Promise.resolve(registration),
      addEventListener(type, fn) { events[type] = fn; },
    } },
    Notification: {
      permission: "default",
      async requestPermission() { calls.push("permission"); return (this.permission = f.decision); },
    },
    localStorage: {
      getItem: (key) => stored.get(key) ?? null,
      setItem: (key, value) => stored.set(key, String(value)),
      removeItem: (key) => stored.delete(key),
    },
    async fetch(path, options) {
      if (path === "/api/client-errors") {
        f.reports.push(JSON.parse(options.body));
        return new Response(null, { status: 204 });
      }
      const key = `${options.method} ${path}`;
      calls.push(key);
      assert.equal(options.credentials, "same-origin");
      assert.notEqual(options.mode, "same-origin", "a page without a referrer then sends `Origin: null`");
      assert.equal(options.cache, "no-store");
      assert.equal(options.redirect, "error");
      if (f.fail === key) return f.refusal?.() ?? new Response("sensitive", { status: 503 });
      if (key === `GET ${configPath}`) return Response.json(f.config);
      if (key === `POST ${subscriptions}`) {
        assert.deepEqual(JSON.parse(options.body), { endpoint, p256dh: keys.p256dh, auth_key: keys.auth });
        return Response.json({ id: f.id ?? "sub-1" }, { status: 201 });
      }
      if (key === `DELETE ${subscriptions}/sub-1`) return Response.json({ deleted: true });
      assert.fail(`unexpected request: ${key}`);
    },
  };
  return f;
}

async function mount(f) {
  const { mountPushSettings } = await import("../src/push.js");
  const controller = mountPushSettings(f.container, f);
  await controller.ready;
  const [button, status] = f.container.children;
  assert.equal(button.type, "button");
  assert.equal(status.attrs.role, "status");
  assert.ok(status.id);
  assert.equal(button.attrs["aria-describedby"], status.id);
  return { controller, button, status, click: async () => { button.listeners.click(); await controller.ready; } };
}

test("unsupported, insecure, demo, blocked and unconfigured browsers never prompt or subscribe", async () => {
  for (const [state, configure] of [
    ["Unsupported", (f) => { delete f.env.PushManager; }],
    ["Unsupported", (f) => { f.env.isSecureContext = false; }],
    ["Demo", (f) => { f.api.isDemo = true; }],
    ["Blocked", (f) => { f.env.Notification.permission = "denied"; }],
    ["Unconfigured", (f) => { f.config.enabled = false; }],
  ]) {
    const f = browser();
    configure(f);
    const { controller, button, status, click } = await mount(f);
    assert.equal(controller.state, state);
    assert.ok(button.disabled && status.textContent);
    await click();
    assert.equal(controller.state, state);
    if (state !== "Unconfigured") assert.ok(f.calls.every((call) => call === "register"));
    assert.ok(!f.calls.includes("permission") && !f.calls.includes("subscribe"));
  }
});

test("a page asks for a newer worker once and waits for no answer", async (t) => {
  // Safari kept an old worker after a release, because register() alone does not ask the hub.
  const warn = t.mock.method(console, "warn", () => {});
  for (const offline of [false, true]) {
    const f = Object.assign(browser(), { offline });
    const { controller, click } = await mount(f);
    await click();
    assert.equal(controller.state, "On");
    assert.equal(f.updates, 1);
    assert.equal(warn.mock.callCount(), Number(offline));
  }
  const first = browser();
  first.registration.active = null;
  await mount(first);
  assert.equal(first.updates, 0, "a first registration gets the current worker");
});

test("denied and dismissed permission prompts never reach PushManager", async () => {
  for (const [decision, state] of [["denied", "Blocked"], ["default", "Off"]]) {
    const f = browser();
    f.decision = decision;
    const { controller, click } = await mount(f);
    await click();
    assert.equal(controller.state, state);
    assert.equal(f.calls.at(-1), "permission");
  }
});

test("only a gesture can opt in; repeated clicks cannot cross an in-flight transition", async () => {
  const f = browser();
  const { controller, button, click } = await mount(f);
  assert.equal(controller.state, "Off");
  assert.deepEqual(f.calls, ["register", `GET ${configPath}`]);
  const first = click();
  assert.equal(f.calls.at(-1), "permission", "request permission in the click handler");
  assert.ok(button.disabled);
  await Promise.all([first, click(), click()]);
  assert.equal(controller.state, "On");
  assert.deepEqual(f.calls.slice(2), ["permission", "subscribe", `POST ${subscriptions}`]);
  assert.deepEqual([...f.stored.values()], ["sub-1"], "store only an opaque ID");
  await Promise.all([click(), click(), click()]);
  assert.equal(controller.state, "Off");
  assert.deepEqual(f.calls.slice(-2), ["unsubscribe", `DELETE ${subscriptions}/sub-1`]);
  assert.equal(f.stored.size, 0);
});

test("failed registration rolls back browser opt-in and can be retried", async () => {
  for (const mode of ["network", "malformed"]) {
    const f = browser();
    const { controller, status, click } = await mount(f);
    if (mode === "network") f.fail = `POST ${subscriptions}`;
    else f.id = "../bad";
    await click();
    assert.equal(controller.state, "EnableFailed");
    assert.doesNotMatch(status.textContent, /sensitive|bad/);
    assert.equal(f.current, null);
    assert.equal(f.stored.size, 0);
    f.fail = f.id = null;
    await click();
    assert.equal(controller.state, "On");
  }
});

test("Settings and the hub get the step that failed and its reason", async () => {
  const refused = () => Response.json({ error: "invalid push subscription" }, { status: 400 });
  const plain = () => new Response("cross-origin cookie request rejected", { status: 403 });
  const page = () => new Response("<h1>Forbidden</h1>", { status: 403, headers: { "Content-Type": "text/html" } });
  const stopped = async () => { throw new DOMException("Registration failed - push service error", "AbortError"); };
  for (const [configure, reason, step, message] of [
    [(f) => { f.fail = `POST ${subscriptions}`; f.refusal = refused; }, "The hub answered 400: invalid push subscription.", "save", "400 invalid push subscription push.example"],
    [(f) => { f.fail = `POST ${subscriptions}`; f.refusal = plain; }, "The hub answered 403: cross-origin cookie request rejected.", "save", "403 cross-origin cookie request rejected push.example"],
    [(f) => { f.fail = `POST ${subscriptions}`; f.refusal = page; }, "The hub answered 403.", "save", "403 push.example"],
    [(f) => { f.registration.pushManager.subscribe = stopped; }, "Registration failed - push service error.", "subscribe", "Registration failed - push service error"],
    [(f) => { f.id = "../bad"; }, "Invalid subscription ID.", "save", "Invalid subscription ID push.example"],
  ]) {
    const f = browser();
    const { controller, status, click } = await mount(f);
    assert.equal(status.textContent, "Off on this device.");
    configure(f);
    await click();
    assert.equal(controller.state, "EnableFailed");
    assert.equal(status.textContent, `Push notifications did not turn on. ${reason}`);
    assert.deepEqual(f.reports.map((sent) => [sent.area, sent.step, sent.message]), [["push", step, message]]);
    for (const secret of [new URL(endpoint).pathname, keys.auth, keys.p256dh]) assert.ok(!JSON.stringify(f.reports).includes(secret));
    Object.assign(f, { fail: null, id: null });
    f.registration.pushManager.subscribe = async () => (f.current = f.sub);
    await click();
    assert.equal(status.textContent, "On for this device.", "an old reason goes away");
  }
});

test("a browser that keeps the subscription or gives no reason leaves a button and a report", async () => {
  const off = browser();
  const on = await mount(off);
  await on.click();
  off.sub.unsubscribe = async () => false;
  await on.click();
  assert.equal(on.controller.state, "DisableFailed");
  assert.match(on.status.textContent, /The browser kept the subscription\.$/);
  assert.deepEqual(off.reports.map(({ step }) => step), ["unsubscribe"]);

  const silent = browser();
  const { controller, button, click } = await mount(silent);
  silent.registration.pushManager.subscribe = () => Promise.reject(undefined);
  await click();
  assert.equal(controller.state, "EnableFailed");
  assert.equal(button.disabled, false);
});

test("a check that fails names its reason too", async () => {
  const f = browser();
  f.fail = `GET ${configPath}`;
  const { controller, status } = await mount(f);
  assert.equal(controller.state, "CheckFailed");
  assert.equal(status.textContent, "Postbox could not check push notifications. The hub answered 503.");
});

test("a failed server delete stops local delivery and retries cleanup, never a new opt-in", async () => {
  const f = browser();
  const { controller, click } = await mount(f);
  await click();
  f.fail = `DELETE ${subscriptions}/sub-1`;
  await click();
  assert.equal(controller.state, "CleanupFailed");
  assert.equal(f.current, null);
  f.fail = null;
  await click();
  assert.equal(controller.state, "Off");
  assert.equal(f.stored.size, 0);
  assert.equal(f.calls.filter((call) => call === "subscribe").length, 1);
});

test("a live inbox closes only alerts for completed requests, including answers on another device", async () => {
  const f = browser();
  const { controller, click } = await mount(f);
  await click();
  const closed = [];
  const worker = await f.env.navigator.serviceWorker.ready;
  const alerts = ["complete", "pending", "missing"].map(threadId => ({
    tag: "postbox-thread-" + threadId, data: { threadId }, close: () => closed.push(threadId),
  }));
  worker.getNotifications = async () => [...alerts, {tag: "other", close: assert.fail}];
  await controller.reconcile(new Set(["complete"]));
  assert.deepEqual(closed, ["complete"]);
  let finish;
  worker.getNotifications = () => new Promise(resolve => { finish = resolve; });
  const stale = controller.reconcile(new Set(["pending"]));
  await controller.reconcile(new Set());
  finish(alerts);
  await stale;
  assert.deepEqual(closed, ["complete"], "a re-ask cancels stale cleanup");
});

test("a check that starts before the browser has a session gets one, in place of an error", async () => {
  const f = browser();
  const answer = f.env.fetch;
  let signedIn = false;
  f.env.fetch = async (path, options) => signedIn ? answer(path, options) : new Response("", { status: 401 });
  f.api.withSession = async (send) => {
    const res = await send();
    if (res.status !== 401) return res;
    signedIn = true;
    return send();
  };
  const { controller } = await mount(f);
  assert.equal(controller.state, "Off");
});

test("startup does not query push permission before this browser opts in", async () => {
  const { initPush } = await import("../src/push.js");
  const f = browser();
  let queried = 0;
  const registration = await f.env.navigator.serviceWorker.ready;
  registration.pushManager.getSubscription = async () => { queried++; return null; };
  const controller = initPush(f);
  await controller.ready;
  assert.equal(queried, 0);
  assert.equal(controller.state, "Idle");
});

test("startup refreshes a prior opt-in without another prompt; a new server ID retires the old record", async () => {
  const { initPush } = await import("../src/push.js");
  const f = browser();
  const { click } = await mount(f);
  await click();
  f.calls.length = 0;
  f.id = "sub-2";
  const next = initPush({ api: { ...f.api }, env: f.env });
  await next.ready;
  assert.equal(next.state, "On");
  assert.deepEqual(f.calls, ["register", `GET ${configPath}`, `POST ${subscriptions}`, `DELETE ${subscriptions}/sub-1`]);
  assert.deepEqual([...f.stored.values()], ["sub-2"]);
});

test("existing tab receives validated clicks without reloading a draft; worker requests subscription refresh", async () => {
  const f = browser();
  const { controller, click } = await mount(f);
  await click();
  f.calls.length = 0;
  let focused = 0;
  const posted = [];
  const w = worker([{
    url: `${origin}/`,
    // first-paint.js routes the click (first-paint.test.mjs); push.js only refreshes.
    postMessage(data) { posted.push(data); f.events.message({ origin, data }); },
    async focus() { focused++; },
  }]);
  await w.push({ thread_id: "t_3" });
  await w.send("notificationclick", { notification: { ...[...w.visible.values()][0], close() {} } });
  assert.equal(focused, 1);
  assert.equal(JSON.stringify(posted), JSON.stringify([{ type: "postbox:open-thread", threadId: "t_3" }]));
  assert.deepEqual(w.opened, []);
  await w.send("pushsubscriptionchange");
  await controller.ready;
  assert.equal(controller.state, "On");
  assert.equal(f.calls.at(-1), `POST ${subscriptions}`);
});

test("blocked localStorage getter never crashes startup or Settings notification checks", async () => {
  const { initPush } = await import("../src/push.js");
  const startup = browser();
  Object.defineProperty(startup.env, "localStorage", {
    get() { throw new DOMException("Storage disabled", "SecurityError"); },
    configurable: true,
  });
  const idle = initPush(startup);
  await idle.ready;
  assert.equal(idle.state, "Idle");

  const settings = browser();
  Object.defineProperty(settings.env, "localStorage", {
    get() { throw new DOMException("Storage disabled", "SecurityError"); },
    configurable: true,
  });
  const { controller } = await mount(settings);
  assert.equal(controller.state, "Off");
});

test("failed localStorage.setItem during enable cleans up the server subscription and unsubscribes locally", async () => {
  for (const errName of ["QuotaExceededError", "SecurityError"]) {
    const f = browser();
    f.env.localStorage.setItem = () => { throw new DOMException("Cannot persist", errName); };
    const { controller, click } = await mount(f);
    assert.equal(controller.state, "Off");
    await click();
    assert.equal(controller.state, "EnableFailed", errName);
    assert.equal(f.current, null, `browser must unsubscribe on ${errName}`);
    assert.ok(f.calls.includes(`POST ${subscriptions}`), "POST created server subscription");
    assert.ok(f.calls.includes(`DELETE ${subscriptions}/sub-1`), `server subscription must be deleted on ${errName}`);
    assert.equal(f.stored.size, 0);
  }
});

test("failed localStorage.removeItem during disable still completes cleanup cleanly", async () => {
  const f = browser();
  const { controller, click } = await mount(f);
  await click();
  assert.equal(controller.state, "On");
  f.env.localStorage.removeItem = () => { throw new DOMException("Read-only storage", "SecurityError"); };
  await click();
  assert.equal(controller.state, "Off");
  assert.equal(f.current, null);
  assert.ok(f.calls.includes(`DELETE ${subscriptions}/sub-1`));
});

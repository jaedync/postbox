// Browser opt-in belongs to this installation. Only the opaque server ID is stored.
import { loadStoredToken } from "./api.js";
import { reportError } from "./client-errors.js";

const SUBSCRIPTIONS = "/api/push/subscriptions";
const SAVED_ID = "postbox.push.id";
const VALID_ID = /^[A-Za-z0-9_-]{1,128}$/;
const controllers = new WeakMap();

// State -> button, status, and action. No action means the control is disabled.
const controls = Object.freeze({
  Idle: ["Check", "", "Checking"],
  Checking: ["Checking…", "Checking this device."],
  Demo: ["Unavailable", "The demo does not send push notifications."],
  Unsupported: ["Unavailable", "This browser does not support push notifications here."],
  Unconfigured: ["Unavailable", "The hub does not send push notifications."],
  Blocked: ["Blocked", "Allow notifications in the settings of your device."],
  Off: ["Turn on", "Off on this device.", "Enabling"],
  Enabling: ["Turning on…", "Waiting for this device."],
  On: ["Turn off", "On for this device.", "Disabling"],
  Disabling: ["Turning off…", "Removing this device."],
  CheckFailed: ["Try again", "Postbox could not check push notifications.", "Checking"],
  EnableFailed: ["Try again", "Push notifications did not turn on.", "Enabling"],
  DisableFailed: ["Try again", "This device may still get push notifications.", "Disabling"],
  CleanupFailed: ["Try again", "Off on this device. The hub still has the subscription.", "Disabling"],
  Outdated: ["Turn off", "The subscription changed. Turn push notifications off and then on again.", "Disabling"],
  SyncFailed: ["Turn off", "Postbox could not confirm delivery to this device.", "Disabling"],
});
const FAILED = new Set(["CheckFailed", "EnableFailed", "DisableFailed", "CleanupFailed", "SyncFailed"]);

const results = {
  Checking: ["Idle", "Demo", "Unsupported", "Unconfigured", "Blocked", "Off", "On", "CheckFailed", "CleanupFailed", "Outdated", "SyncFailed"],
  Enabling: ["Off", "On", "Blocked", "EnableFailed", "DisableFailed"],
  Disabling: ["Off", "Blocked", "Unconfigured", "DisableFailed", "CleanupFailed"],
};

export function transitionPush(state, event) {
  if (!Object.hasOwn(controls, state)) throw new Error("Invalid notification state");
  if (event === "Click") return controls[state][2] ?? state;
  if (event === "Refresh") return results[state] ? state : "Checking";
  if (results[state]?.includes(event)) return event;
  throw new Error("Invalid notification transition");
}

function serverKey(value) {
  if (typeof value !== "string" || !/^[A-Za-z0-9_-]{87}=?$/.test(value)) throw new Error("Invalid push key");
  const bytes = atob(value.replace(/-/g, "+").replace(/_/g, "/"));
  if (bytes.charCodeAt(0) !== 4) throw new Error("Expected an uncompressed P-256 key");
  return Uint8Array.from(bytes, (c) => c.charCodeAt(0));
}

function subscriptionBody(subscription) {
  const { endpoint, keys } = subscription.toJSON();
  const url = new URL(endpoint);
  if (typeof endpoint !== "string" || endpoint.length > 4096 || url.protocol !== "https:" ||
      url.username || url.password || url.hash || typeof keys?.auth !== "string" ||
      !/^[A-Za-z0-9_-]{22}(?:==)?$/.test(keys.auth)) throw new Error("Invalid push subscription");
  serverKey(keys.p256dh);
  return { endpoint, p256dh: keys.p256dh, auth_key: keys.auth };
}

function validId(value) {
  if (typeof value !== "string" || !VALID_ID.test(value)) throw new Error("Invalid subscription ID");
  return value;
}

const KEPT = "The browser kept the subscription";

/** A route answers with JSON. The check of the login comes before the routes and answers with plain text. */
async function refusalOf(res) {
  const said = await res.text().catch(() => "");
  let text = "";
  try {
    text = JSON.parse(said)?.error;
  } catch {
    if (res.status < 500 && res.headers.get("Content-Type")?.startsWith("text/plain")) text = said;
  }
  return Object.assign(new Error(typeof text === "string" ? text : ""), { status: res.status });
}

function reasonOf(error) {
  const { status, name, message } = error ?? {};
  const text = String(message ?? "").slice(0, 160).replace(/[.\s]+$/, "");
  if (status) return `The hub answered ${status}${text && `: ${text}`}.`;
  return `${text || name || "The browser gave no reason"}.`;
}

function createController(api, env) {
  const workers = env.navigator?.serviceWorker;
  let state = "Idle";
  let ready = Promise.resolve();
  let manager;
  let registration;
  let inboxVersion = 0;
  let applicationServerKey;
  let render;
  // What the work does now, and why it failed. One work runs at a time.
  let step = "";
  let reason = "";
  let service = "";

  function failed(error) {
    reason = reasonOf(error);
    void reportError("push", step, error, { detail: step === "save" ? service : "", env });
  }

  async function request(path, method = "GET", body) {
    // This check can be the first request of a page, before the browser has a session.
    const res = await api.withSession(() => {
      const headers = { "Content-Type": "application/json" };
      const token = loadStoredToken();
      if (token) headers.Authorization = `Bearer ${token}`;
      // Not `mode: "same-origin"`: on a page without a referrer it sends `Origin: null`, and the hub refuses that.
      return env.fetch(path, {
        method, headers, body: JSON.stringify(body), credentials: "same-origin",
        cache: "no-store", redirect: "error", signal: AbortSignal.timeout(15000),
      });
    });
    if (method === "DELETE" && res.status === 404) return;
    if (!res.ok) throw await refusalOf(res);
    if (method !== "DELETE") return res.json();
  }

  function savedId() {
    try {
      return env.localStorage?.getItem(SAVED_ID) ?? null;
    } catch {
      return null;
    }
  }
  function writeSavedId(id) {
    try {
      const storage = env.localStorage;
      if (!storage || typeof storage.setItem !== "function") return false;
      storage.setItem(SAVED_ID, id);
      return true;
    } catch {
      return false;
    }
  }
  function clearSavedId() {
    try {
      env.localStorage?.removeItem(SAVED_ID);
      return true;
    } catch {
      return false;
    }
  }
  const remove = (id) => request(`${SUBSCRIPTIONS}/${validId(id)}`, "DELETE");

  async function save(subscription) {
    step = "save";
    // Apple, Google and Mozilla each have their own hosts. The rest of the address is private.
    service = new URL(subscription.toJSON().endpoint).host;
    const previous = savedId();
    const data = await request(SUBSCRIPTIONS, "POST", subscriptionBody(subscription));
    const id = validId(data?.id);
    // A refreshed endpoint gets a new ID. Retain the old ID until cleanup succeeds.
    if (previous && previous !== id) await remove(previous);
    if (!writeSavedId(id) && savedId() !== id) {
      if (previous && previous !== id) clearSavedId();
      try {
        await remove(id);
      } catch (error) {
        console.warn("Could not remove unpersisted push subscription.", error?.name);
      }
      throw new Error("Could not store push subscription ID");
    }
  }

  async function cleanUp() {
    step = "remove";
    const id = savedId();
    if (id) {
      await remove(id);
      clearSavedId();
    }
  }

  async function check() {
    if (api.isDemo) return "Demo";
    if (!env.isSecureContext || !workers) return "Unsupported";
    step = "worker";
    // WebKit can block on a native push query before this installation has
    // granted permission. Do not start enrollment until Settings is open.
    if (!manager) {
      registration = await workers.register("./sw.js");
      // register() returns the registration that exists and does not ask the hub for a newer worker. WebKit also does
      // not ask at a page load when the worker timed out before. So ask here, and do not wait for the answer.
      if (registration.active) {
        registration.update().catch((error) => console.warn("The service worker was not checked.", error?.name));
      }
      if (!env.PushManager || !env.Notification?.requestPermission || !registration.pushManager) return "Unsupported";
      manager = (registration.active ? registration : await workers.ready).pushManager;
    }
    if (!render && !savedId()) return "Idle";
    const subscription = await manager.getSubscription();
    if (!subscription) {
      try {
        await cleanUp();
      } catch (error) {
        failed(error);
        return "CleanupFailed";
      }
    }
    if (env.Notification.permission === "denied") return "Blocked";
    // No authenticated API calls at startup for a browser that never opted in.
    if (!subscription && !render) return "Idle";
    try {
      step = "config";
      const config = await request("/api/push/vapid-public-key");
      if (config.enabled === false) {
        applicationServerKey = null;
        return subscription ? "Outdated" : "Unconfigured";
      }
      if (config.enabled !== true) throw new Error("Invalid push configuration");
      applicationServerKey = serverKey(config.public_key);
      if (!subscription) return "Off";
      const priorKey = subscription.options?.applicationServerKey;
      const bytes = new Uint8Array(priorKey);
      if (!savedId() || env.Notification.permission !== "granted" || (priorKey &&
          (bytes.length !== applicationServerKey.length || bytes.some((byte, i) => byte !== applicationServerKey[i])))) {
        return "Outdated";
      }
      await save(subscription);
      return "On";
    } catch (error) {
      failed(error);
      return subscription ? "SyncFailed" : "CheckFailed";
    }
  }

  async function enable() {
    const notifications = env.Notification;
    step = "permission";
    // This must run synchronously in the click handler, before any network request.
    const permission = notifications.permission === "default"
      ? await notifications.requestPermission() : notifications.permission;
    if (permission === "denied") return "Blocked";
    if (permission !== "granted") return "Off";
    step = "subscribe";
    const subscription = await manager.subscribe({ userVisibleOnly: true, applicationServerKey });
    try {
      await save(subscription);
      return "On";
    } catch (error) {
      failed(error);
      const why = reason;
      step = "unsubscribe";
      try {
        await subscription.unsubscribe();
        if (!(await manager.getSubscription())) return "EnableFailed";
        failed(new Error(KEPT));
      } catch (error) {
        failed(error);
      }
      reason = why; // The reader wants to know why it did not turn on.
      return "DisableFailed";
    }
  }

  async function disable() {
    step = "unsubscribe";
    const subscription = await manager.getSubscription();
    if (subscription) {
      await subscription.unsubscribe();
      if (await manager.getSubscription()) {
        failed(new Error(KEPT));
        return "DisableFailed";
      }
    }
    try {
      await cleanUp();
    } catch (error) {
      failed(error);
      return "CleanupFailed";
    }
    if (env.Notification.permission === "denied") return "Blocked";
    return applicationServerKey ? "Off" : "Unconfigured";
  }

  function run(event) {
    const next = transitionPush(state, event);
    if (next === state) return ready;
    state = next;
    reason = "";
    render?.();
    const [work, failure] = {
      Checking: [check, "CheckFailed"], Enabling: [enable, "EnableFailed"], Disabling: [disable, "DisableFailed"],
    }[state];
    ready = work().catch((error) => {
      failed(error);
      return failure;
    }).then((result) => {
      state = transitionPush(state, result);
      if (state === "Idle" && render) return run("Refresh");
      render?.();
    });
    return ready;
  }

  function mount(container) {
    const button = container.ownerDocument.createElement("button");
    const status = container.ownerDocument.createElement("span");
    button.type = "button";
    button.className = "btn btn-secondary push-toggle";
    status.className = "meta-text push-status";
    status.id = "push-status";
    status.setAttribute("role", "status");
    button.setAttribute("aria-describedby", status.id);
    button.addEventListener("click", () => run("Click"));
    container.replaceChildren(button, status);
    render = () => {
      const [label, description, action] = controls[state];
      container.dataset.pushState = state;
      button.textContent = label;
      button.disabled = !action;
      button.setAttribute("aria-label", `${label}: push notifications on this device`);
      status.textContent = FAILED.has(state) && reason ? `${description} ${reason}` : description;
    };
    render();
    run("Refresh");
  }

  if (!api.isDemo) {
    workers?.addEventListener("message", ({ origin, data }) => {
      if (origin !== env.location.origin) return;
      if (data?.type === "postbox:refresh-push") run("Refresh");
      // first-paint.js handles "postbox:open-thread" from the first moment of each document.
    });
    env.document.addEventListener("visibilitychange", () => {
      if (env.document.visibilityState === "visible" && render) run("Refresh");
    });
  }
  // Only dismiss known completed requests. Another device may have answered,
  // or a new request may have opened while the notification lookup ran.
  async function reconcile(completed) {
    const version = ++inboxVersion;
    if (!completed.size || env.Notification?.permission !== "granted") return;
    try {
      if (!registration) await ready;
      if (!registration?.getNotifications || version !== inboxVersion) return;
      const alerts = await registration.getNotifications();
      if (version !== inboxVersion) return;
      for (const alert of alerts) {
        const id = alert.data?.threadId;
        if (completed.has(id) && alert.tag === "postbox-thread-" + id) alert.close();
      }
    } catch {
      console.warn("Postbox could not clear completed notifications on this device.");
    }
  }
  return { mount, reconcile, refresh: () => run("Refresh"), get ready() { return ready; }, get state() { return state; } };
}

export function initPush({ api, env = globalThis }) {
  if (!controllers.has(api)) {
    const controller = createController(api, env);
    controllers.set(api, controller);
    controller.refresh();
  }
  return controllers.get(api);
}

/** This installation is on in Settings. */
export function deviceGetsPush(env = globalThis) {
  try {
    return Boolean(env.localStorage?.getItem(SAVED_ID));
  } catch {
    return false;
  }
}

/** Takes the alerts of posts away that the reader sees now on the page. */
export async function closePostAlerts(isSeen, env = globalThis) {
  if (env.Notification?.permission !== "granted") return;
  try {
    const registration = await env.navigator?.serviceWorker?.getRegistration();
    const alerts = (await registration?.getNotifications?.()) ?? [];
    for (const alert of alerts) if (alert.data?.channel && isSeen(alert.data)) alert.close();
  } catch (error) {
    console.warn("Postbox could not clear the alerts of posts.", error?.name);
  }
}

/** Names the channels with their own choice, with one switch that ends all of them. */
export async function mountChannelPush(container, { api }) {
  const names = (await api.listChannels()).views.filter((view) => view.push !== "questions").map((view) => "#" + view.channel);
  if (!names.length) return;
  const document = container.ownerDocument;
  const row = document.createElement("div");
  const reset = document.createElement("button");
  const status = document.createElement("span");
  row.className = "push-controls push-channels";
  reset.type = "button";
  reset.className = "btn btn-secondary";
  reset.textContent = "Questions only";
  reset.setAttribute("aria-label", "Push only questions from all channels");
  status.className = "meta-text push-status";
  status.setAttribute("role", "status");
  status.textContent = `${names.join(", ")} ${names.length === 1 ? "has its" : "have their"} own choice.`;
  reset.addEventListener("click", async () => {
    reset.disabled = true;
    try {
      await api.resetChannelPush();
      reset.remove();
      status.textContent = "All channels push only questions.";
    } catch (error) {
      console.warn("The push choices were not changed.", error?.status ?? error?.name);
      reset.disabled = false;
      status.textContent = "The choices were not changed. Try again.";
    }
  });
  row.append(reset, status);
  container.append(row);
}

export function mountPushSettings(container, options) {
  const controller = initPush(options);
  controller.mount(container);
  return controller;
}

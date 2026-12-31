// Only the transport and the session store are fixtures. The extension installs
// its real callbacks, persists real entries, and folds the branch again on reload.
import { EventEmitter } from "node:events";
import { setImmediate as drain } from "node:timers/promises";
import { matchesSubscriptionTarget } from "../../pi/src/client.mjs";

export const peer = "reader@desk";
export const address = "reader@lab";
export const topic = "notes";
export const delivery = "00000000-0000-7000-8000-000000000001";
export const direct = (seq, label) => ({
  kind: "peer_message", seq, from: "sender@desk", to: peer, text: label,
});
export const post = (seq, label, thread = topic) => ({
  kind: "thread_reply", seq, via: "human", actor: "author", notify_peer: peer,
  thread_id: thread, body: label,
});

// pi/src/client.mjs:1145-1172,1206-1247. The driver supplies matched frames.
// A new watcher owns new handles, even when the persisted branch is the same.
export function transport() {
  const subscriptions = new Map();
  let id = 0;
  const client = Object.assign(new EventEmitter(), {
    peer, principal: peer, harness: "pi", calls: [], subscriptions,
    register: async () => ({ event_seq: 0 }),
    whoami: async () => ({ principal_id: "reader" }),
    usesHttpTransport: () => false,
    close() { subscriptions.clear(); },
    createWatcher() {
      const watcher = Object.assign(new EventEmitter(), {
        start() {}, stop: () => subscriptions.clear(),
        setSelfPrincipal: (ids) => { client.identities = ids; },
        subscribe(spec) {
          const key = String(++id);
          const sub = { ...spec, id: key, unsubscribe: () => subscriptions.delete(key) };
          subscriptions.set(key, sub);
          return sub;
        },
      });
      client.watcher = watcher;
      return watcher;
    },
    pickupNotifications(thread, ids, batch, old) {
      return new Promise((resolve, reject) => client.calls.push({ thread, ids, batch, old, resolve, reject }));
    },
    receive(event) {
      for (const sub of subscriptions.values()) {
        if (matchesSubscriptionTarget(sub.target, event)) client.watcher.emit("reply", event, sub);
      }
    },
  });
  return client;
}

export async function flush() {
  await drain();
  await drain();
}

export async function session(register, { store = [], client = transport(), host } = {}) {
  const hooks = {};
  const errors = [];
  const history = [];
  const offers = [];
  const boundary = [];
  const state = { active: false, compact: false, settling: false, fault: "None" };
  const ctx = {
    mode: "rpc", isIdle: () => !state.active && !state.compact,
    sessionManager: {
      getSessionId: () => "branch", getBranch: () => store, getSessionName: () => "Review",
    },
  };
  const appendEntry = (customType, data) => store.push({ type: "custom", customType, data: structuredClone(data) });
  // Pi 1.12.0 agent-session.js:785-808,900-902,1173-1180,1564-1576,2040-2097.
  // A triggering send marks Pi active before agent_start, except during settlement.
  // Streaming appends become visible at the boundary, before another request.
  const sendMessage = (message, options) => {
    offers.push({ message, options, fault: state.fault });
    const fault = state.fault;
    state.fault = "None";
    if (fault === "Throw") throw new Error("send refused");
    if (fault === "Reject") return Promise.reject(new Error("send rejected"));
    const queue = !options.triggerTurn && state.active ? boundary : history;
    queue.push({ role: "custom", ...message });
    if (options.triggerTurn && !state.settling) state.active = true;
  };
  const api = { registerTool() {}, registerCommand() {}, on(name, fn) { hooks[name] = fn; }, appendEntry, sendMessage };
  if (host) await host({ api, ctx, history, offers, state });
  const extension = register(api, {
    client, directory: { touchThread() {} }, onError: (error) => errors.push(error),
  });
  await hooks.session_start({}, ctx);
  return {
    hooks, client, extension, errors, ctx, state, store, history, offers,
    stop: () => hooks.session_shutdown({}, ctx),
    start() { state.active = true; hooks.agent_start({}, ctx); },
    request() { return hooks.context_with_system({ messages: history }, ctx)?.messages ?? history; },
    turn(outcome) {
      const result = hooks.turn_end({ outcome }, ctx);
      history.push(...boundary.splice(0));
      return result?.continue ?? false;
    },
    settle(aborted) {
      Object.assign(state, { active: false, settling: true });
      hooks.agent_settled({ aborted }, ctx);
      state.settling = false;
    },
    reset: () => client.watcher.emit("cursor_reset", 0),
  };
}

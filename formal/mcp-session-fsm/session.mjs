import assert from "node:assert/strict";
import { join } from "node:path";
import { expireStartup } from "./child.mjs";
import { init, identity, observe } from "./observe.mjs";
import { drain, scheduler } from "./wire.mjs";

const { createMcpRequestHandler } = await observe({ clock: true });
const registration = { Accepted: 200, Unavailable: 503, Unauthorized: 401, Forbidden: 403, Reset: "reset" };
const health = { Healthy: 200, Probe401: 401, Probe403: 403, Probe503: 503, Timeout: "timeout" };
const beats = { BeatOK: 200, Beat401: 401, Beat403: 403, Beat503: 503, BeatReset: "reset" };

export function session(hub, resolve, options, child) {
  const tools = new Set();
  const responses = [];
  let id = 1, attempts = 0, background = false, dial = "Quiet", event;
  let closing, closed = false, late = false;
  const generation = () => handle.inspect().session.registration.registrationGen;
  const clock = scheduler(generation);
  const handle = createMcpRequestHandler({
    ...identity, ...options, clock, reconnectBaseMs: 10, reconnectMaxMs: 25,
    trace: {
      transition(phase) { if (phase === "Registering") attempts++; },
      background() { background = true; },
    },
    async ensureConnection({ allowSpawn }) {
      if (dial === "Rechecking") background = false;
      dial = allowSpawn ? "Connecting" : "Rechecking";
      // The resolver reads binPath after awaiting health. DialError exercises
      // its real missing-binary or early-exit exception (daemon.mjs:603-608,1379).
      const conn = await hub.dial(() => resolve({ ...options, allowSpawn, token: child.marker,
        get binPath() { return event === "DialError" ? join(options.dataDir, "absent") : options.binPath; },
      }));
      if (!allowSpawn && event === "DialError") throw new Error("fixture");
      if (event === "DialRefused") throw Object.assign(new Error("fixture"), { code: "ECONNREFUSED" });
      // Only the first URL read can throw, before the registration HTTP await.
      if (event === "SyncThrow") {
        const { serverUrl } = conn;
        let first = true;
        return { ...conn, get serverUrl() {
          if (first) { first = false; throw new TypeError("fixture"); }
          return serverUrl;
        } };
      }
      return conn;
    },
  });
  hub.observe(generation);

  function call(peer = false) {
    const params = peer ? { name: "postbox_send", arguments: { to: "reader", text: "test" } }
      : { name: "postbox_open_ui", arguments: {} };
    const pending = handle({ jsonrpc: "2.0", id: ++id, method: "tools/call", params });
    tools.add(pending);
    pending.then(response => { tools.delete(pending); responses.push(response); });
  }

  function shutdown() {
    closed = true;
    closing ??= handle.shutdown();
  }

  async function settle() {
    await drain();
    for (const kind of ["disconnect", "send"]) {
      while (hub.pending(kind).length) await hub.reply(kind);
    }
    if (!handle.inspect().inflightConn) { dial = "Quiet"; background = false; }
  }

  async function drive(op, prior = false) {
    event = op;
    const before = handle.inspect().session.conn;
    if (Object.hasOwn(registration, op)) await hub.reply("register", registration[op]);
    else if (Object.hasOwn(health, op)) await hub.reply("probe", health[op], prior ? 0 : dial === "Spawning" ? -2 : -1);
    else if (Object.hasOwn(beats, op)) await hub.reply("heartbeat", beats[op]);
    else switch (op) {
      case "Initialize": await handle(init); break;
      case "Call": call(); break;
      case "Peer401": case "Peer403": case "PeerReset":
        call(true);
        await drain();
        await hub.reply("send", { Peer401: 401, Peer403: 403, PeerReset: "reset" }[op]);
        break;
      case "Retry": clock.fire(false); break;
      case "Pulse": clock.fire(true); break;
      case "Shutdown": shutdown(); break;
      case "Stopped": await hub.reply("dial", 503); break;
      case "Ready": case "SyncThrow": case "DialError": case "DialRefused": {
        const startup = dial === "Spawning";
        if (startup && op === "DialError") expireStartup();
        await hub.reply(startup ? "probe" : "dial", op === "DialError" && dial !== "Rechecking" ? 503 : 200, -1);
        break;
      }
      case "Inspect": return;
      default: throw new Error("Unknown peer action: " + op);
    }
    await settle();
    if (op === "Stopped" && child.launches) dial = "Spawning";
    if (closed && before !== handle.inspect().session.conn) late = true;
  }

  function snapshot() {
    const { session: s, lastConn, reconnectTimer, inflightConn } = handle.inspect();
    const { phase, failures, delayMs, registrationGen: gen } = s.registration;
    const retries = clock.active(false), pulses = clock.active(true);
    const pending = hub.pending;
    const probes = pending("probe");
    // waitUntilHealthy sends its own GET after the failed recheck. It is
    // newer than any outstanding preflight and belongs to the resolver.
    if (dial === "Spawning") probes.pop();
    const probe = probes.at(-1)?.generation ?? 0;
    const older = probes.at(-2)?.generation ?? 0;
    return {
      phase, gen, attempts, failures, delay: delayMs ?? 0, timers: retries.length,
      interval: pulses[0]?.generation ?? 0, handle: Number(s.handle), conn: !!s.conn, last: !!lastConn,
      dial, background, task: s.registerTask?.registrationGen ?? 0, requests: pending("register").length,
      tools: tools.size, probe, older, beat: pending("heartbeat")[0]?.generation ?? 0,
      disconnects: hub.traffic.filter(r => r.kind === "disconnect").length,
      closed, late, idleSpawn: child.launches > 0,
      // Check the actual active handles in addition to the stored references.
      consistent: retries.length <= 1 && pulses.length <= 1 && (retries[0] ?? null) === reconnectTimer
        && (pulses[0] ?? null) === s.heartbeatTimer && (retries[0]?.ms ?? 0) === (delayMs ?? 0)
        && [...retries, ...pulses].every(t => !t.ref) && handle.getSession().registration === phase
        && handle.getSession().registered === (phase === "Online")
        && (!s.registerTask || s.registerTask.promise instanceof Promise)
        && !!inflightConn === (dial !== "Quiet") && pending("dial").length + pending("probe").length
          === Number(!!inflightConn) + Number(probe !== 0) + Number(older !== 0),
    };
  }

  async function finish() {
    shutdown();
    await settle();
    for (const kind of ["probe", "dial", "heartbeat", "register"]) {
      while (hub.pending(kind).length) await hub.reply(kind);
    }
    await settle();
    await closing;
    await Promise.all(tools);
    assert.equal(handle.getSession().registration, "Closed");
  }
  return { drive, snapshot, finish, handle, responses, clock, call };
}

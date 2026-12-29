// Deterministic CLI boundary. The resolver still makes real requests and
// filesystem calls. No test runs a daemon or reads the user's configuration.
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { randomUUID } from "node:crypto";
import { registerHooks } from "node:module";
import { base } from "./observe.mjs";

let fixture;
export function setup(scenario, addr) {
  fixture = { scenario, addr, stages: [], launches: 0, marker: randomUUID(), now: 0 };
  return fixture;
}
// Only the resolver sees this clock. In daemon.mjs:1367-1380 the final
// failed health reply arrives after the early-exit grace period.
export const time = { now: () => fixture.now };
export function expireStartup() {
  fixture.child.exitCode = 1;
  fixture.child.emit("exit", 1, null);
  fixture.now += 20_000;
}
export function record(stage) { fixture.stages.push(stage); }
export function execFileSync(binary, args, options) {
  assert.equal(binary, process.execPath);
  assert.deepEqual(args.slice(2, 6), ["token", "bootstrap", "--scope", "agent"]);
  assert.equal(options.env.POSTBOX_TOKEN, undefined);
  const scope = fixture.scenario === "WrongScope" ? "other" : "agent";
  return JSON.stringify({ token: fixture.marker, scope });
}
export function spawn(binary, args, options) {
  assert.equal(binary, process.execPath);
  assert.deepEqual(args.slice(2), ["serve", "--local", "--addr", fixture.addr]);
  assert.equal(options.env.POSTBOX_TOKEN, undefined);
  fixture.launches++;
  // daemon.mjs:1357-1365. isProcessAlive runs against this live test process.
  const child = Object.assign(new EventEmitter(), {
    exitCode: null, signalCode: null, pid: process.pid, unref() { this.detached = true; },
  });
  fixture.child = child;
  if (fixture.scenario === "OtherWinner") queueMicrotask(() => {
    child.exitCode = 1;
    child.emit("exit", 1, null);
  });
  return child;
}

export async function resolver() {
  const entry = new URL("daemon.mjs?startup", base);
  const hooks = registerHooks({
    load(url, context, next) {
      const result = next(url, context);
      if (url !== entry.href) return result;
      const source = Buffer.from(result.source).toString();
      const dependency = 'import { execFileSync, spawn } from "node:child_process";';
      const anchor = "export function transitionDaemonState(state, event) {";
      for (const marker of [dependency, anchor]) assert.equal(source.split(marker).length, 2);
      return { ...result, source: source
        .replace(dependency, 'import { execFileSync, spawn, record, time as Date } from ' + JSON.stringify(import.meta.url) + ';')
        .replace(anchor, anchor +
          "const value = transition(state, event); record(value.kind); return value; } function transition(state, event) {") };
    },
  });
  try { return (await import(entry)).ensurePostboxConnection; } finally { hooks.deregister(); }
}

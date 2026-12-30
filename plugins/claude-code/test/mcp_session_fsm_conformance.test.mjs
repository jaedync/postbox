import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { replay, races } from "../../../formal/mcp-session-fsm/replay.mjs";

test("all three plugins ship the same registration and startup code", () => {
  for (const file of ["server.mjs", "daemon.mjs"]) {
    const source = plugin => readFileSync(new URL(`../../${plugin}/mcp/${file}`, import.meta.url));
    for (const plugin of ["claude-code", "codex"]) {
      assert.ok(source("antigravity").equals(source(plugin)), plugin + "/" + file);
    }
  }
});

test("MCP session: replay all sampled Quint traces", async t => {
  const { traces, steps, events } = await replay();
  assert.ok(traces >= 100);
  t.diagnostic(`${traces} traces, ${steps} transitions, ${events} event kinds`);
});

test("MCP session: overlapping registration, probes, timers and shutdown", races);

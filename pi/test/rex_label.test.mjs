import assert from "node:assert/strict";
import test from "node:test";

import { readRexTabLabel, rexWindowLabel } from "../src/rex_label.mjs";

const BLOCK = "block:01a28f5c-2473-74b4-934f-2205950beb2d";
const listing = (label, block = BLOCK) => ({
  windows: [
    { label: "owner", layers: [{ blocks: [{ block_id: "block:other" }] }] },
    { label, layers: [{ layout: { block_id: block }, blocks: [{ block_id: block, label: "shell" }] }] },
  ],
});

test("rexWindowLabel picks the window that holds the block", () => {
  assert.equal(rexWindowLabel(listing("postbox-dev"), BLOCK), "postbox-dev");
  assert.equal(rexWindowLabel(listing("postbox-dev", "block:x"), BLOCK), null);
  assert.equal(rexWindowLabel({}, BLOCK), null);
  assert.equal(rexWindowLabel(null, BLOCK), null);
});

test("rexWindowLabel skips the default window names", () => {
  assert.equal(rexWindowLabel(listing("Window 7d34805e"), BLOCK), null);
  assert.equal(rexWindowLabel(listing("  "), BLOCK), null);
  assert.equal(rexWindowLabel(listing("Window 7d34805e2"), BLOCK), "Window 7d34805e2");
});

function fakeExec(result) {
  const calls = [];
  const impl = (file, args, opts, cb) => {
    calls.push({ file, args, opts });
    queueMicrotask(() => (result instanceof Error ? cb(result, "", "") : cb(null, result, "")));
  };
  return { impl, calls };
}

test("readRexTabLabel runs rex without a shell and reads the label", async () => {
  const { impl, calls } = fakeExec(JSON.stringify(listing("quant-scout")));
  const label = await readRexTabLabel({ env: { REX_BLOCK: BLOCK }, execFileImpl: impl, timeoutMs: 500 });
  assert.equal(label, "quant-scout");
  assert.equal(calls.length, 1);
  assert.equal(calls[0].file, "rex");
  assert.deepEqual(calls[0].args.slice(-4), ["ls", "--json", "-s", BLOCK]);
  assert.ok(calls[0].args.includes("--autostart=false"));
  assert.equal(calls[0].opts.timeout, 500);
  assert.equal(calls[0].opts.shell, undefined);
});

test("readRexTabLabel returns undefined when rex fails and null when the tab has no name", async () => {
  const missing = Object.assign(new Error("spawn rex ENOENT"), { code: "ENOENT" });
  assert.equal(await readRexTabLabel({ env: { REX_BLOCK: BLOCK }, execFileImpl: fakeExec(missing).impl }), undefined);
  assert.equal(await readRexTabLabel({ env: { REX_BLOCK: BLOCK }, execFileImpl: fakeExec("not json").impl }), undefined);
  assert.equal(await readRexTabLabel({ env: { REX_BLOCK: BLOCK }, execFileImpl: fakeExec(JSON.stringify(listing("Window 0fa0b755"))).impl }), null);
});

test("readRexTabLabel does nothing outside Rex or with a strange block id", async () => {
  const { impl, calls } = fakeExec("{}");
  assert.equal(await readRexTabLabel({ env: {}, execFileImpl: impl }), null);
  assert.equal(await readRexTabLabel({ env: { REX_BLOCK: "--help" }, execFileImpl: impl }), null);
  assert.equal(calls.length, 0);
});

test("readRexTabLabel survives a throwing execFile", async () => {
  const impl = () => { throw new Error("boom"); };
  assert.equal(await readRexTabLabel({ env: { REX_BLOCK: BLOCK }, execFileImpl: impl }), undefined);
});

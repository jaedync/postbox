import assert from "node:assert/strict";
import test from "node:test";

import { formatThreadRead } from "../src/attachments.mjs";
import { createDirectory, PEERS_MS } from "../src/directory.mjs";
import { formatReplySummary } from "../src/index.mjs";
import { emptyLookup, eventForDisplay, eventView } from "../src/message_view.mjs";
import { resultLines } from "../src/tool_rows.mjs";
import { plainPaint } from "./helpers/golden.mjs";

const msg = { kind: "peer_message", from: "pi-dev-de74@op", from_handle: "dev-33", from_label: "postbox-dev", to: "x@op", text: "hi", seq: 7 };
const roster = (...extra) => [
  { address: "pi-dev-de74@op", handle: "dev-33", label: "postbox-dev", status: "online" },
  ...extra,
];
const lookupWith = (peers) => ({ ...emptyLookup(), peers: () => peers });

test("a peer message row shows the live label, and label · handle on a clash", () => {
  assert.equal(eventView(msg, lookupWith(roster())).sender.name, "postbox-dev");
  const clash = roster({ address: "pi-dev-aa11@op", handle: "dev-34", label: "postbox-dev", status: "online" });
  assert.equal(eventView(msg, lookupWith(clash)).sender.name, "postbox-dev · dev-33");
  // The label survives the trip through the message details, so a resumed session draws it too.
  assert.equal(eventForDisplay(msg).from_label, "postbox-dev");
});

test("before the peer list loads, a row adds the handle", () => {
  assert.equal(eventView(msg, lookupWith(null)).sender.name, "postbox-dev · dev-33");
});

test("an agent label never makes a row read as the owner", () => {
  const ev = { ...msg, from_label: "owner" };
  assert.equal(eventView(ev, lookupWith([])).sender.name, "owner · dev-33");
  assert.equal(eventView(ev, lookupWith([])).sender.tag, "agent");
});

test("the model reads the handle first and the label as a quoted description", () => {
  const text = formatReplySummary(msg);
  assert.match(text, /^\[Untrusted Postbox peer data\] Message from dev-33 \(label "postbox-dev"\): "hi"/);
  const asOwner = formatReplySummary({ ...msg, from_label: "owner" });
  assert.match(asOwner, /Message from dev-33: "hi"/);
  assert.doesNotMatch(asOwner, /Owner \(via: human\)/);
});

test("thread reads show an online author's label beside the stored handle", () => {
  const read = { thread: { id: "T", title: "x" }, total: 1, attachments: [],
    messages: [{ via: "agent", author: "agent-server::pi-dev-de74@op", author_handle: "dev-33", created_at: 1, body: "hello" }] };
  assert.match(formatThreadRead(read, roster()), /^\[1\] dev-33 \(label "postbox-dev"\) \(agent\)/m);
  assert.match(formatThreadRead(read), /^\[1\] dev-33 \(agent\)/m);
  const rows = resultLines("postbox_read", { details: { kind: "thread", thread: { id: "T", title: "x" }, messages: read.messages } },
    { width: 80, paint: plainPaint, expanded: true, directory: { peers: () => roster(), webUrl: () => null } }).join("\n");
  assert.match(rows, /postbox-dev \(agent\): hello/);
});

test("the directory reads the peer list once and again after PEERS_MS", async () => {
  let t = 1_000;
  let calls = 0;
  const client = { listPeers: async () => { calls += 1; return [{ name: "s", machine: "m", status: "idle", handle: "h" }, null]; } };
  const dir = createDirectory(client, { now: () => t });
  assert.equal(dir.peers(), null, "null until the first read lands");
  await new Promise((r) => setTimeout(r, 0));
  await new Promise((r) => setTimeout(r, 0));
  assert.deepEqual(dir.peers(), [{ address: "s@m", handle: "h", label: "", status: "online" }]);
  assert.equal(calls, 1);
  t += PEERS_MS;
  dir.peers();
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(calls, 2);
});

test("the peers list keeps two clashing long labels apart by handle", () => {
  const label = "export-audit-review-for-the-parser-x";
  const peers = [{ address: "a@h", handle: "dev-1", label, status: "online" }, { address: "b@h", handle: "dev-2", label, status: "idle" }];
  const rows = resultLines("postbox_peers", { details: { peers } }, { width: 120, paint: plainPaint, expanded: false });
  assert.match(rows[1], /^export-audit-review-for-the… · dev-1 /);
  assert.match(rows[2], /^export-audit-review-for-the… · dev-2 /);
});

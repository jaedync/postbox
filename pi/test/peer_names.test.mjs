import assert from "node:assert/strict";
import test from "node:test";

import {
  RESERVED_LABELS,
  cleanLabel,
  eventSender,
  fitDisplayName,
  modelSenderText,
  peerDisplayName,
  senderForHandle,
} from "../src/peer_names.mjs";

const online = (address, label, handle) => ({ address, label, handle, status: "online" });

test("a unique label shows alone; a shared label shows with the handle", () => {
  const peers = [online("a@h", "postbox-dev", "dev-33"), online("b@h", "quant-scout", "dev-5")];
  assert.equal(peerDisplayName({ address: "a@h", label: "postbox-dev", handle: "dev-33" }, peers), "postbox-dev");
  const clash = [...peers, online("c@h", "Postbox-Dev", "dev-34")];
  assert.equal(peerDisplayName({ address: "a@h", label: "postbox-dev", handle: "dev-33" }, clash), "postbox-dev · dev-33");
  assert.equal(peerDisplayName({ address: "c@h", label: "postbox-dev", handle: "dev-34" }, clash), "postbox-dev · dev-34");
});

test("an offline or stale peer with the same label is no collision", () => {
  const peers = [online("a@h", "owner-tab", "dev-1"), { address: "b@h", label: "owner-tab", handle: "dev-2", status: "offline" },
    { address: "c@h", label: "owner-tab", handle: "dev-3", status: "stale" }];
  assert.equal(peerDisplayName({ address: "a@h", label: "owner-tab", handle: "dev-1" }, peers), "owner-tab");
});

test("a label equal to another peer's handle shows with the handle, even when that peer is offline", () => {
  const peers = [online("a@h", "dev-5", "dev-33"), online("b@h", "quant-scout", "dev-5")];
  assert.equal(peerDisplayName({ address: "a@h", label: "dev-5", handle: "dev-33" }, peers), "dev-5 · dev-33");
  const gone = [online("a@h", "quant-scout", "dev-9"), { address: "q@h", handle: "quant-scout", status: "offline" }];
  assert.equal(peerDisplayName({ address: "a@h", label: "quant-scout", handle: "dev-9" }, gone), "quant-scout · dev-9");
});

test("with no peer list yet, a label shows with its handle", () => {
  assert.equal(peerDisplayName({ address: "a@h", label: "postbox-dev", handle: "dev-33" }, null), "postbox-dev · dev-33");
  assert.equal(peerDisplayName({ address: "a@h", label: "dev-33", handle: "dev-33" }, null), "dev-33");
});

test("fitDisplayName cuts the label and keeps the handle", () => {
  const long = "export-audit-review-for-the-parser-x";
  assert.equal(fitDisplayName(`${long} · dev-1`, 36), "export-audit-review-for-the… · dev-1");
  assert.equal(fitDisplayName(`${long} · dev-2`, 36), "export-audit-review-for-the… · dev-2");
  assert.equal(fitDisplayName("short · dev-1", 36), "short · dev-1");
  assert.equal(fitDisplayName(`${long}xx`, 36), `${long.slice(0, 35)}…`);
});

test("a reserved label always shows with the handle and never alone", () => {
  for (const word of ["owner", "Human", "POSTBOX", "system", "you"]) {
    assert.equal(peerDisplayName({ address: "a@h", label: word, handle: "dev-33" }, []), `${word.toLowerCase()} · dev-33`);
  }
  assert.equal(peerDisplayName({ address: "a@h", label: "owner", handle: "" }, []), "owner · a@h");
  assert.equal(peerDisplayName({ label: "owner" }, []), "owner · agent");
});

test("no usable label falls back to the handle, then the address", () => {
  assert.equal(peerDisplayName({ address: "a@h", label: "", handle: "dev-33" }, []), "dev-33");
  assert.equal(peerDisplayName({ address: "a@h", label: "bad label\u202e", handle: "dev-33" }, []), "dev-33");
  assert.equal(peerDisplayName({ address: "pi-dev-de74@op", handle: null }, []), "pi-dev-de74@op");
  assert.equal(peerDisplayName({ address: "agent-server::owner", handle: "owner" }, []), "unknown");
  assert.equal(peerDisplayName({}, []), "unknown");
});

test("a label equal to its own handle shows alone even when another peer shares the label", () => {
  const peers = [online("a@h", "postbox-dev", "postbox-dev"), online("b@h", "postbox-dev", "postbox-dev-2")];
  assert.equal(peerDisplayName({ address: "a@h", label: "postbox-dev", handle: "postbox-dev" }, peers), "postbox-dev");
  assert.equal(peerDisplayName({ address: "b@h", label: "postbox-dev", handle: "postbox-dev-2" }, peers), "postbox-dev · postbox-dev-2");
});

test("cleanLabel keeps slugs and drops anything that is not one", () => {
  assert.equal(cleanLabel("temp-owner-opus"), "temp-owner-opus");
  assert.equal(cleanLabel("  Quant.Scout_2 "), "quant.scout_2");
  assert.equal(cleanLabel("a b"), null);
  assert.equal(cleanLabel("x".repeat(65)), null);
  assert.equal(cleanLabel(42), null);
});

test("eventSender reads the label and handle the hub put on the event", () => {
  const ev = { from: "pi-dev-de74@op", from_handle: "dev-33", from_label: "postbox-dev" };
  assert.deepEqual(eventSender(ev), { address: "pi-dev-de74@op", handle: "dev-33", label: "postbox-dev" });
  const old = { from: "pi-dev-de74@op", from_handle: "dev-33" };
  const peers = [online("pi-dev-de74@op", "renamed", "dev-33")];
  assert.equal(eventSender(old, peers).label, "renamed", "an old event takes the live label of the same peer");
  assert.equal(eventSender({ actor: "agent-server::x@h", actor_handle: "x" }).handle, "x");
});

test("senderForHandle finds the live label of a thread author", () => {
  const peers = [online("a@h", "postbox-dev", "dev-33")];
  assert.equal(peerDisplayName(senderForHandle("dev-33", "agent-server::a@h", peers), peers), "postbox-dev");
  assert.equal(peerDisplayName(senderForHandle("dev-99", "agent-server::z@h", peers), peers), "dev-99");
});

test("model text names the handle first and quotes the label", () => {
  assert.equal(modelSenderText({ address: "a@h", label: "postbox-dev", handle: "dev-33" }), 'dev-33 (label "postbox-dev")');
  assert.equal(modelSenderText({ address: "a@h", label: "dev-33", handle: "dev-33" }), "dev-33");
  assert.equal(modelSenderText({ address: "a@h", label: "owner", handle: "dev-33" }), "dev-33");
  assert.equal(modelSenderText({ address: "a@h", handle: "owner" }), "a@h");
  assert.equal(modelSenderText({}), "unknown");
});

// A small seeded generator keeps the property test repeatable without a dependency.
function rng(seed) {
  let x = seed >>> 0 || 1;
  return () => {
    x ^= x << 13; x >>>= 0; x ^= x >>> 17; x ^= x << 5; x >>>= 0;
    return x / 0x1_0000_0000;
  };
}

test("property: alone iff unique among online peers and not reserved; never reads as the owner", () => {
  const rand = rng(20261219);
  const pick = (xs) => xs[Math.floor(rand() * xs.length)];
  const labels = ["postbox-dev", "Postbox-Dev", "owner", "human", "dev-5", "quant", "", null, "a b", "postbox", ...RESERVED_LABELS];
  const handles = ["dev-5", "dev-33", "quant", "postbox-dev", "", null, "owner"];
  const statuses = ["online", "online", "stale", "offline"];
  for (let run = 0; run < 3000; run += 1) {
    // The hub keeps handles unique, so the generator does too.
    const used = new Set();
    const uniqueHandle = () => {
      const h = pick(handles);
      if (!h || used.has(h)) return null;
      used.add(h);
      return h;
    };
    const me = { address: `me@h`, label: pick(labels), handle: uniqueHandle() };
    const peers = Array.from({ length: Math.floor(rand() * 6) }, (_, i) => ({
      address: `p${i}@h`, label: pick(labels), handle: uniqueHandle(), status: pick(statuses),
    }));
    const roster = rand() < 0.5 ? [...peers, { ...me, status: "online" }] : peers;
    const out = peerDisplayName(me, roster);
    assert.equal(typeof out, "string");
    assert.ok(!/^(owner|human)$/i.test(out), `never the owner: ${JSON.stringify({ me, roster, out })}`);
    const label = cleanLabel(me.label);
    if (!label) continue;
    const lower = label.toLowerCase();
    const reserved = RESERVED_LABELS.has(lower);
    const clash = roster.some((p) => p.address !== me.address &&
      ((p.status === "online" && cleanLabel(p.label) === lower) || cleanLabel(p.handle) === lower));
    const ownHandle = cleanLabel(me.handle) === lower;
    const alone = out === label;
    assert.equal(alone, !reserved && (!clash || ownHandle), JSON.stringify({ me, roster, out }));
    if (!alone) assert.ok(out.startsWith(`${label} · `), out);
  }
});

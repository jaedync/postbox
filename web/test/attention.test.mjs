import test from "node:test";
import assert from "node:assert/strict";
import { attentionTitle, createAttention } from "../src/attention.js";

function fakeDocument() {
  const head = { children: [] };
  const make = (attrs) => {
    const node = { ...attrs, isConnected: false, remove() { head.children = head.children.filter(n => n !== node); node.isConnected = false; } };
    return node;
  };
  head.append = (...nodes) => { for (const n of nodes) { head.children.push(n); n.isConnected = true; } };
  head.querySelectorAll = () => head.children.filter(n => n.tag === "link" && String(n.rel).split(" ").includes("icon"));
  const doc = { title: "Postbox", head, createElement: tag => make({ tag }) };
  head.append(make({ tag: "link", rel: "icon", href: "./favicon.ico" }), make({ tag: "link", rel: "icon", href: "./icon.svg" }),
    make({ tag: "link", rel: "apple-touch-icon", href: "./apple-touch-icon.png" }));
  return doc;
}

function fakeNavigator() {
  const calls = [];
  return { calls, setAppBadge: async n => { calls.push(n); }, clearAppBadge: async () => { calls.push(0); } };
}

const icons = doc => doc.head.querySelectorAll().map(n => n.href);

test("the title counts requests and caps the number", () => {
  assert.equal(attentionTitle("Postbox", 0), "Postbox");
  assert.equal(attentionTitle("Postbox", 3), "(3) Postbox");
  assert.equal(attentionTitle("Postbox", 150), "(99+) Postbox");
  for (const bad of [-1, 1.5, NaN, "2", null, undefined]) assert.equal(attentionTitle("Postbox", bad), "Postbox");
});

test("a waiting request marks the title, the tab icon and the app badge, and clearing it restores them", () => {
  const doc = fakeDocument(), nav = fakeNavigator();
  const attention = createAttention({ doc, nav, renderIcon: () => "data:image/png;base64,hot" });
  attention.update(2);
  assert.equal(doc.title, "(2) Postbox");
  assert.deepEqual(icons(doc), ["data:image/png;base64,hot"], "only the marked icon remains, so no browser picks a stale one");
  assert.deepEqual(nav.calls, [2]);
  attention.update(2);
  assert.deepEqual(nav.calls, [2], "an unchanged count does no work");
  attention.update(0);
  assert.equal(doc.title, "Postbox");
  assert.deepEqual(icons(doc), ["./favicon.ico", "./icon.svg"]);
  assert.deepEqual(nav.calls, [2, 0]);
  assert.equal(doc.head.children.some(n => n.rel === "apple-touch-icon"), true, "the Home Screen icon stays");
});

test("the count stays in front of the name of each view", () => {
  const doc = fakeDocument(), nav = fakeNavigator();
  const attention = createAttention({ doc, nav, renderIcon: () => null });
  attention.rename("Inbox · Postbox");
  assert.equal(doc.title, "Inbox · Postbox", "no count before the first list");
  attention.update(2);
  assert.equal(doc.title, "(2) Inbox · Postbox");
  attention.rename("Settings · Postbox");
  assert.equal(doc.title, "(2) Settings · Postbox");
  attention.update(0);
  assert.equal(doc.title, "Settings · Postbox");
  assert.deepEqual(nav.calls, [2, 0], "a new name does not touch the app badge");
});

test('the first empty list, resume and sign-out each clear an old push badge', () => {
  let badge = 7;
  const nav = { clearAppBadge() { badge = 0; } };
  const attention = createAttention({ doc: fakeDocument(), nav });
  attention.update(0);
  assert.equal(badge, 0);
  badge = 7;
  attention.update(0, { reconcile: true });
  assert.equal(badge, 0);
  badge = 7;
  attention.update(null, { reconcile: true });
  assert.equal(badge, 0);
});

test("signed out shows no count", () => {
  const doc = fakeDocument(), nav = fakeNavigator();
  const attention = createAttention({ doc, nav, renderIcon: () => "data:x" });
  attention.update(4);
  attention.update(null);
  assert.equal(doc.title, "Postbox");
  assert.deepEqual(icons(doc), ["./favicon.ico", "./icon.svg"]);
  assert.deepEqual(nav.calls, [4, 0]);
});

test("a browser without canvas or badges still gets the title", () => {
  const doc = fakeDocument();
  const attention = createAttention({ doc, nav: {}, renderIcon: () => null });
  attention.update(1);
  assert.equal(doc.title, "(1) Postbox");
  assert.deepEqual(icons(doc), ["./favicon.ico", "./icon.svg"]);
});

test("any sequence of counts ends in the state of the last count", () => {
  let seed = 7;
  const next = () => (seed = (seed * 1103515245 + 12345) % 2147483648);
  for (let run = 0; run < 300; run++) {
    const doc = fakeDocument(), nav = fakeNavigator();
    const attention = createAttention({ doc, nav, renderIcon: () => "data:hot" });
    let last = null, changes = 0, prev = null;
    for (let i = 0; i < 1 + next() % 12; i++) {
      const pick = next() % 6;
      last = pick === 5 ? null : pick === 4 ? 120 : pick % 3;
      const shown = last > 0 ? last : 0;
      if (shown !== prev) changes++;
      prev = shown;
      attention.update(last);
    }
    const shown = last > 0 ? last : 0;
    assert.equal(doc.title, attentionTitle("Postbox", shown));
    assert.deepEqual(icons(doc), shown ? ["data:hot"] : ["./favicon.ico", "./icon.svg"]);
    assert.equal(nav.calls.length, changes, "the badge changes only when the count changes");
    assert.equal(nav.calls.at(-1) ?? 0, shown);
  }
});

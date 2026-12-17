import test from "node:test";
import assert from "node:assert/strict";

import { createReplyRenderer, eventForDisplay, eventView, messageLines } from "../src/message_view.mjs";
import { visibleWidth } from "../src/render_text.mjs";
import { AT, events, lookup } from "./fixtures/events.mjs";
import { assertGoldenSet, plainPaint, quietTheme } from "./helpers/golden.mjs";

function message(evs, content = "model text") {
  return { role: "custom", customType: "postbox-reply", content, display: true, timestamp: AT,
    details: { sessionId: "s", id: "w", seq: evs[0]?.seq ?? 0, events: evs.map(eventForDisplay) } };
}

const draw = (msg, expanded) => (width, paint) =>
  messageLines(msg, { width, expanded, paint, lookup, timeZone: "UTC", hint: "ctrl+o to expand" });

for (const [name, ev] of Object.entries(events)) {
  test(`golden: ${name} message, collapsed and expanded`, () => {
    assertGoldenSet(`message-${name}`, draw(message([ev]), false));
    assertGoldenSet(`message-${name}-expanded`, draw(message([ev]), true));
  });
}

test("golden: a forum batch folds after three messages", () => {
  const batch = [events.thread_reply, { ...events.thread_reply, seq: 20, body: "Second note." },
    { ...events.thread_reply, seq: 21, body: "Third note." }, { ...events.thread_reply, seq: 22, body: "Fourth." },
    { ...events.thread_reply, seq: 23, body: "Fifth." }];
  assertGoldenSet("message-forum-batch", draw(message(batch), false));
});

test("golden: a message without events (older session) shows the model text", () => {
  const old = { role: "custom", customType: "postbox-reply", timestamp: AT, details: { sessionId: "s", id: "w", seq: 3 },
    content: 'Reply from Owner (via: human) on thread t-1 [#3]: "ship it"' };
  assertGoldenSet("message-legacy", draw(old, false));
});

test("golden: collapsed plain-renderer message stops before a code block instead of cutting it", () => {
  const code = { ...events.peer_message, text: "# Code check\n\nIntro paragraph.\n\n```js\nline1();\nline2();\nline3();\nline4();\nline5();\n```" };
  assertGoldenSet("message-collapsed-code", draw(message([code]), false));
});

test("only a verified human event says human; agent names cannot pass for the owner", () => {
  assert.deepEqual(eventView(events.thread_reply, lookup).sender, { name: "owner", tag: "human" });
  assert.deepEqual(eventView(events.spoof, lookup).sender, { name: "unknown", tag: "agent" });
  const lines = draw(message([events.spoof]), true)(80, plainPaint);
  assert.ok(lines.every((l) => !l.includes("\x1b")), "no escape sequence from peer text");
  assert.match(lines[0], /^⇠ reply {2}unknown \(agent\)/);
});

test("lines never exceed the width at any width, for every kind", () => {
  const all = message(Object.values(events));
  for (let w = 1; w <= 130; w += 1) {
    for (const expanded of [false, true]) {
      for (const line of draw(all, expanded)(w, plainPaint)) assert.ok(visibleWidth(line) <= w, `width ${w}: ${line}`);
    }
  }
});

test("eventForDisplay keeps plain capped data that survives structuredClone", () => {
  const big = { ...events.thread_reply, body: "x".repeat(40_000), answers: { f: { nested: [1, 2] } }, extra: () => 1 };
  const kept = structuredClone(eventForDisplay(big));
  assert.ok(kept.body.length <= 16_001);
  assert.equal(kept.answers.f, '{"nested":[1,2]}');
  assert.equal(kept.extra, undefined);
});

test("the Pi renderer returns a component that follows lookup changes", () => {
  let version = 0;
  const live = { ...lookup, thread: () => (version ? { title: "Loaded title" } : undefined), get version() { return version; } };
  const render = createReplyRenderer({ lookup: () => live, timeZone: "UTC" });
  const component = render(message([events.handoff]), { expanded: false, keyHint: () => "ctrl+o to expand" }, quietTheme);
  assert.doesNotMatch(component.render(100).join("\n"), /Loaded title/);
  version = 1;
  assert.match(component.render(100).join("\n"), /Loaded title/);
});

test("a gallery review reads as the decision and the item title; other review text stays", () => {
  const picked = eventView(events.artifact_reviewed, lookup);
  assert.equal(picked.body, "Picked: After");
  assert.deepEqual(picked.notes, ["gallery choice"]);
  const unknownItem = eventView({ ...events.artifact_reviewed, summary: "item zz Removed" }, lookup);
  assert.equal(unknownItem.body, "Removed: zz");
  const hunk = eventView({ ...events.artifact_reviewed, action: "hunk_reviewed", summary: "hunk h3 Accepted" }, lookup);
  assert.equal(hunk.body, "Accepted: hunk h3");
  assert.deepEqual(hunk.notes, ["diff review"]);
  const comment = eventView({ ...events.artifact_reviewed, action: "comment_added", summary: "comment on h2: fix the cap" }, lookup);
  assert.equal(comment.body, "comment on h2: fix the cap");
  const odd = eventView({ ...events.artifact_reviewed, summary: "item after Maybe" }, lookup);
  assert.equal(odd.body, "item after Maybe", "a decision the hub does not send stays as text");
});

test("one-line form feedback is a field; longer feedback is the body", () => {
  const short = eventView(events.form_answered, lookup);
  assert.deepEqual(short.fields.at(-1), ["feedback", "Nice work on the replay fix."]);
  assert.equal(short.body, "");
  const long = eventView({ ...events.form_answered, feedback: "Line one.\n\nLine two." }, lookup);
  assert.equal(long.fields.some(([k]) => k === "feedback"), false);
  assert.match(long.body, /Line two/);
});

import test from "node:test";
import assert from "node:assert/strict";

import { formFields } from "../src/forms.mjs";

test("a question needs only its label", () => {
  assert.deepEqual(formFields([{ label: "Ship it?", options: ["Yes", "No"] }, { label: "Notes" }]), [
    { type: "choice", id: "ship_it", label: "Ship it?", options: ["Yes", "No"] },
    { type: "text", id: "notes", label: "Notes" },
  ]);
  assert.deepEqual(formFields(["Which port?"]), [{ type: "text", id: "which_port", label: "Which port?" }]);
});

test("the words of other form formats work", () => {
  const type = (field) => formFields([{ label: "Q", ...field }])[0];
  assert.equal(type({ type: "radio", options: ["a"] }).type, "choice");
  assert.equal(type({ type: "checkbox", options: ["a"] }).type, "multi");
  assert.equal(type({ type: "checkbox" }).type, "confirm");
  assert.equal(type({ type: "textarea" }).type, "text");
  assert.deepEqual(type({ type: "boolean" }), { type: "choice", id: "q", label: "Q", options: ["Yes", "No"] });
  assert.deepEqual(type({ type: "slider", min: 0, max: 10 }), { type: "scale", id: "q", label: "Q", min: 0, max: 10 });
  assert.deepEqual(type({ min: 1, max: 3 }), { type: "scale", id: "q", label: "Q", min: 1, max: 3 });
  assert.deepEqual(type({ type: "choice", options: [{ value: "a", label: "A", description: "one hour" }, 2, "A: one hour"] }).options, ["A: one hour", "2"]);
  assert.deepEqual(formFields({ port: { label: "Port?" } }), [{ type: "text", id: "port", label: "Port?" }]);
  assert.deepEqual(formFields('[{"label":"Port?"}]'), [{ type: "text", id: "port", label: "Port?" }]);
});

test("each question gets its own ID, also without Latin letters", () => {
  assert.deepEqual(formFields([{ label: "Go?" }, { label: "Go!" }, { label: "行く？" }, { id: "Go", label: "x" }]).map((f) => f.id), ["go", "go_2", "q3", "go_3"]);
});

test("a wrong question says which one and what it needs", () => {
  assert.throws(() => formFields([{ label: "A" }, { type: "text" }]), /Question 2 needs a "label"/);
  assert.throws(() => formFields([{ label: "Pick", type: "choice" }]), /Question 1 \("Pick"\) needs "options"/);
  assert.throws(() => formFields([{ label: "Pick", type: "date" }]), /has the type "date": use choice, multi, scale, text, confirm/);
  assert.throws(() => formFields([{ label: "S", type: "scale", min: 5, max: 5 }]), /"min" that is less than/);
  for (const raw of [[], "nonsense", 3, null]) assert.throws(() => formFields(raw), /"fields" must be a list of questions/);
});

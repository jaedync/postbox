import test from "node:test";
import assert from "node:assert/strict";

import { formFields } from "../src/forms.mjs";

test("a question needs only its label", () => {
  assert.deepEqual(formFields([{ label: "Ship it?", options: ["Yes", "No"] }, { label: "Notes" }]), [
    { type: "choice", id: "ship_it", label: "Ship it?", options: ["Yes", "No"] },
    { type: "text", id: "notes", label: "Notes" },
  ]);
});

test("a scale has two ends, a null is no value, and options are lines of text", () => {
  const type = (field) => formFields([{ label: "Q", ...field }])[0];
  assert.deepEqual(type({ type: "scale", min: 0, max: 10 }), { type: "scale", id: "q", label: "Q", min: 0, max: 10 });
  assert.deepEqual(type({ type: "scale", min: null }), { type: "scale", id: "q", label: "Q", min: 1, max: 5 });
  assert.deepEqual(type({ type: null, options: ["A\nB", "A B", " "] }).options, ["A B"]);
});

test("a confirm needs its answer, so a yes is an approval", () => {
  assert.deepEqual(formFields([{ label: "Go?", type: "confirm" }]), [{ required: true, type: "confirm", id: "go", label: "Go?" }]);
  assert.equal(formFields([{ label: "Go?", type: "confirm", required: false }])[0].required, false);
});

test("each question gets its own ID, also without Latin letters", () => {
  assert.deepEqual(formFields([{ label: "Go?" }, { label: "Go!" }, { label: "行く？" }, { id: "Go", label: "x" }]).map((f) => f.id), ["go", "go_2", "q3", "go_3"]);
});

test("a wrong question says which one and what it needs", () => {
  assert.throws(() => formFields([{ label: "A" }, { type: "text" }]), /Question 2 needs a "label"/);
  assert.throws(() => formFields([{ label: "Pick", type: "choice" }]), /Question 1 \("Pick"\) needs "options"/);
  assert.throws(() => formFields([{ label: "S", type: "scale", min: 5, max: 5 }]), /"min" that is less than/);
});

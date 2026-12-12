import test from "node:test";
import assert from "node:assert/strict";
import { createPaletteController } from "../src/palette.js";

// Exercise the actual event handlers and rendered ARIA tree without a browser dependency.
class Node {
  children = [];
  attributes = new Map();
  listeners = new Map();
  isConnected = true;
  inert = false;
  scrollTop = 0;
  append(...nodes) {
    for (const node of nodes) node.parentElement = this;
    this.children.push(...nodes);
  }
  replaceChildren(...nodes) {
    this.children = [];
    this.append(...nodes);
  }
  querySelectorAll(selector) {
    return this.children.flatMap(child => [
      ...(selector === `.${child.className}` ? [child] : []), ...child.querySelectorAll(selector),
    ]);
  }
  setAttribute(name, value) { this.attributes.set(name, String(value)); }
  getAttribute(name) { return this.attributes.get(name) ?? null; }
  removeAttribute(name) { this.attributes.delete(name); }
  addEventListener(type, fn) { this.listeners.set(type, fn); }
  removeEventListener(type) { this.listeners.delete(type); }
  focus() { document.activeElement = this; }
  emit(type, props = {}) {
    const event = { target: this, preventDefault() { this.defaultPrevented = true; },
      stopPropagation() { this.stopped = true; }, ...props };
    window.listeners.get(type)?.(event);
    for (let n = this; n && !event.stopped; n = n.parentElement) n.listeners.get(type)?.(event);
    return event;
  }
}

function fixture(t) {
  const body = new Node(), trigger = new Node(), backdrop = new Node();
  const input = new Node(), close = new Node(), list = new Node();
  body.append(trigger, backdrop);
  backdrop.append(input, close, list);
  backdrop.hidden = true;
  globalThis.document = { body, createElement: () => new Node(), activeElement: trigger };
  globalThis.HTMLElement = Node;
  globalThis.window = new Node();
  t.after(() => {
    delete globalThis.document;
    delete globalThis.HTMLElement;
    delete globalThis.window;
  });
  const calls = [];
  const context = { commands: [], threads: [] };
  const controller = createPaletteController({
    backdropEl: backdrop, inputEl: input, listEl: list, closeEl: close,
    getContext: () => context,
    onSelectThread: thread => calls.push(thread.id),
  });
  const options = () => list.querySelectorAll(".palette-option");
  const active = () => {
    const selected = options().filter(node => node.getAttribute("aria-selected") === "true");
    assert.ok(selected.length <= 1);
    assert.equal(input.getAttribute("aria-activedescendant"), selected[0]?.id ?? null);
    return selected[0]?.querySelectorAll(".palette-option-title")[0].textContent;
  };
  const key = (key, props) => document.activeElement.emit("keydown", { key, ...props });
  return { controller, context, calls, input, close, trigger, list, options, active, key };
}

const thread = id => ({ id, title: id });

test("Tab cycles only between the combobox and close; Escape restores the invoker", t => {
  const { controller, context, input, close, trigger, options, key } = fixture(t);
  context.threads = [thread("map")];
  controller.open();
  assert.equal(document.activeElement, input);
  assert.equal(options()[0].tabIndex, -1);
  for (const shiftKey of [true, true, false]) {
    const next = document.activeElement === close ? input : close;
    assert.equal(key("Tab", { shiftKey }).defaultPrevented, true);
    assert.equal(document.activeElement, next);
  }
  assert.equal(key("Escape").stopped, true);
  assert.equal(controller.isOpen(), false);
  assert.equal(document.activeElement, trigger);
  assert.equal(trigger.inert, false);
});

test("Back releases the modal and does not reactivate an already inert sibling", t => {
  const { controller, trigger } = fixture(t);
  const sibling = new Node();
  sibling.inert = true;
  document.body.append(sibling);
  let watcher;
  window.CloseWatcher = class extends Node {
    constructor() { super(); watcher = this; }
    destroy() { this.destroyed = true; }
  };
  controller.open();
  assert.equal(trigger.inert, true);
  watcher.emit("close");
  assert.equal(watcher.destroyed, true);
  assert.equal(sibling.inert, true);
  assert.equal(trigger.inert, false);
  assert.equal(document.activeElement, trigger);
  assert.equal(window.listeners.has("keydown"), false);
});

test("Enter uses the highlighted identity and fresh data after a reorder, not the previous index", t => {
  const { controller, context, active, calls, key } = fixture(t);
  context.threads = [thread("alpha"), thread("bravo"), thread("charlie")];
  controller.open();
  key("ArrowDown");
  assert.equal(active(), "bravo");
  context.threads.unshift(thread("new"));
  context.threads[2] = { id: "bravo", title: "Updated" };
  controller.refresh();
  assert.equal(active(), "Updated");
  key("Enter");
  assert.deepEqual(calls, ["bravo"]);
});

test("Enter prefers the exact command name over a shorter search description", t => {
  const { controller, context, input, key, calls } = fixture(t);
  context.commands = [
    { id: "filter", title: "Snoozed", keywords: "mail filter", run: () => calls.push("filter") },
    { id: "action", title: "Snooze", subtitle: "Deploy release 0.6?", run: () => calls.push("action") },
  ];
  controller.open();
  input.value = "  snooze ";
  input.emit("input");
  key("Enter");
  assert.deepEqual(calls, ["action"]);
});

test("when a command loses its target, neither Enter nor a stale click can run a replacement", t => {
  const { controller, context, options, calls, key, active } = fixture(t);
  const command = target => ({ id: `trash-${target}`, title: "Trash", run: () => calls.push(target) });
  context.commands = [command("one")];
  controller.open();
  const stale = options()[0];
  context.commands = [command("two")];
  controller.refresh();
  controller.refresh();
  key("Enter");
  stale.emit("click");
  assert.deepEqual(calls, []);
  assert.equal(active(), undefined);
  assert.equal(controller.isOpen(), true);
  key("ArrowDown");
  key("Enter");
  assert.deepEqual(calls, ["two"]);
});

test("refresh preserves scroll and selection, but a new query resets both", t => {
  const { controller, context, input, list, active, key } = fixture(t);
  context.threads = [thread("first"), thread("second")];
  controller.open();
  key("ArrowUp");
  list.scrollTop = 535;
  controller.refresh();
  assert.equal(active(), "second");
  assert.equal(list.scrollTop, 535);
  input.value = "f";
  input.emit("input");
  assert.equal(active(), "first");
  assert.equal(list.scrollTop, 0);
});

test("composition, held Enter and a touch scroll cannot change the choice", t => {
  const { controller, context, options, active, calls, key } = fixture(t);
  context.threads = [thread("first"), thread("second")];
  controller.open();
  key("ArrowDown", { isComposing: true });
  key("Enter", { isComposing: true });
  key("Enter", { repeat: true });
  options()[1].emit("pointermove", { pointerType: "touch" });
  assert.deepEqual(calls, []);
  assert.equal(active(), "first");
  options()[1].emit("pointermove", { pointerType: "mouse", clientX: 20, clientY: 20 });
  key("ArrowUp");
  options()[1].emit("pointermove", { pointerType: "mouse", clientX: 20, clientY: 20 });
  key("Enter");
  assert.deepEqual(calls, ["first"]);
});

test("selection, execution and focus agree over generated key and refresh sequences", t => {
  const { controller, context, active, calls, input, trigger, key } = fixture(t);
  const ids = ["garden", "maps", "ledger", "editor"];
  let seed = 5281;
  const pick = n => ((seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) >>> 8) % n;
  for (let run = 0; run < 100; run++) {
    context.threads = ids.map(thread);
    controller.open();
    let selected = ids[0];
    for (let step = 0; step < 20; step++) {
      const rows = context.threads;
      const action = pick(5);
      if (action < 2) {
        const down = action === 0;
        const index = rows.findIndex(row => row.id === selected);
        const next = down ? rows[index + 1] ?? rows[0] : rows[index - 1] ?? rows.at(-1);
        selected = next?.id;
        key(down ? "ArrowDown" : "ArrowUp");
      } else {
        if (action === 2) rows.reverse();
        if (action === 3 && rows.length && rows.splice(pick(rows.length), 1)[0].id === selected) selected = undefined;
        controller.refresh();
      }
      assert.equal(active(), selected, `run ${run}, step ${step}`);
      assert.equal(document.activeElement, input);
    }
    key("Enter");
    assert.deepEqual(calls.splice(0), selected ? [selected] : []);
    if (!selected) key("Escape");
    assert.equal(document.activeElement, trigger);
  }
});

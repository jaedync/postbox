import test from 'node:test';
import assert from 'node:assert/strict';
import * as viewers from '../src/viewers.js';
const { NO_DRAG, clock, columnWidths, imageView, nextDrag, wavePeaks } = viewers;

test('a zoom keeps the point under the pointer still while the image is larger than its box', () => {
  const model = imageView({ width: 4000, height: 3000 }, { width: 800, height: 600 });
  assert.equal(model.fit, 0.2);
  const at = { x: 150, y: -90 };
  const before = model.zoom(model.start, 0.6, at);
  const after = model.zoom(before, 1.2, at);
  const pixel = (view) => [(at.x - view.x) / view.scale, (at.y - view.y) / view.scale];
  for (const axis of [0, 1]) assert.ok(Math.abs(pixel(before)[axis] - pixel(after)[axis]) < 1e-9);
});

test('no series of zooms and moves shows space beside an image that can fill its box', () => {
  let state = 11;
  const next = (from, to) => { state = (state * 48271) % 2147483647; return from + (state / 2147483647) * (to - from); };
  for (let run = 0; run < 300; run += 1) {
    const size = { width: next(10, 6000), height: next(10, 6000) }; const box = { width: next(200, 1600), height: next(200, 1200) };
    const model = imageView(size, box); let view = model.start;
    for (let step = 0; step < 30; step += 1) {
      view = next(0, 1) < 0.5 ? model.zoom(view, view.scale * next(0.4, 2.4), { x: next(-box.width / 2, box.width / 2), y: next(-box.height / 2, box.height / 2) }) : model.pan(view, next(-900, 900), next(-900, 900));
      assert.ok(view.scale > 0 && view.scale <= 16 + 1e-9);
      for (const [length, room, offset] of [[size.width, box.width, view.x], [size.height, box.height, view.y]]) {
        assert.ok(Math.abs(offset) <= Math.max(0, (length * view.scale - room) / 2) + 1e-6, JSON.stringify({ size, box, view }));
      }
    }
  }
});

test('a small image opens at its own size and a wave shows the loudest part as full', () => {
  assert.equal(imageView({ width: 100, height: 80 }, { width: 800, height: 600 }).fit, 1);
  const samples = Float32Array.from({ length: 1000 }, (_, at) => (at < 500 ? 0.1 : 0.4));
  assert.deepEqual([...wavePeaks(samples, 2)].map((peak) => Number(peak.toFixed(3))), [0.25, 1]);
  assert.deepEqual([...wavePeaks(new Float32Array(10), 2)], [0, 0]);
});

/** A label with timers that the test runs. */
function copyLabel(text) {
  const node = { textContent: text }, timers = new Map();
  let made = 0;
  const label = viewers.createCopyLabel(node, {
    setTimer: (fn) => { timers.set(made += 1, fn); return made; },
    clearTimer: (id) => timers.delete(id),
  });
  const expire = () => { const [[id, fn]] = timers; timers.delete(id); fn(); };
  return { node, timers, label, expire };
}

test('two fast presses on Copy show the text of the label again', () => {
  const { node, timers, label, expire } = copyLabel('12 lines');
  label.copied();
  label.copied();
  assert.equal(node.textContent, 'Copied');
  assert.equal(timers.size, 1);
  expire();
  assert.equal(node.textContent, '12 lines');
});

test('a label keeps the text that comes while it says Copied, and a closed viewer leaves no timer', () => {
  const { node, timers, label, expire } = copyLabel('');
  label.copied();
  label.set('12 lines');
  assert.equal(node.textContent, 'Copied');
  expire();
  assert.equal(node.textContent, '12 lines');
  label.set('13 lines');
  assert.equal(node.textContent, '13 lines');
  label.copied();
  label.dispose();
  assert.equal(timers.size, 0);
  // The browser can end the copy after the viewer closed.
  label.copied();
  assert.equal(timers.size, 0);
});

test('a time shows minutes and seconds, and hours only for a long sound', () => {
  assert.deepEqual([0, 8.9, 75, 3599, 3661, NaN, Infinity].map(clock), ['0:00', '0:08', '1:15', '59:59', '1:01:01', '0:00', '0:00']);
});

test('the columns of a table share the room up to a limit, and the row number does not grow', () => {
  assert.deepEqual(columnWidths([40, 100, 200], 200), [40, 100, 200, 0], 'a wide table scrolls');
  assert.deepEqual(columnWidths([40, 100, 200], 490), [40, 150, 300, 0]);
  assert.deepEqual(columnWidths([40, 100], 1000), [40, 180, 780], 'the rest stays free');
  assert.deepEqual(columnWidths([40], 100), [40, 60], 'a table without columns');
});

function installViewerDom(t) {
  class FakeClassList {
    constructor() { this.set = new Set(); }
    add(...names) { for (const n of names) this.set.add(n); }
    remove(...names) { for (const n of names) this.set.delete(n); }
    toggle(name, force) {
      const next = force === undefined ? !this.set.has(name) : Boolean(force);
      if (next) this.set.add(name);
      else this.set.delete(name);
      return next;
    }
    contains(name) { return this.set.has(name); }
  }
  class FakeNode {
    constructor(tag) {
      this.tagName = String(tag).toUpperCase();
      this.className = '';
      this.textContent = '';
      this.children = [];
      this.attributes = new Map();
      this.listeners = new Map();
      this.classList = new FakeClassList();
      this.style = { setProperty(k, v) { this[k] = v; } };
      this.clientWidth = 800;
      this.clientHeight = 600;
      this.naturalWidth = 1600;
      this.naturalHeight = 1000;
    }
    setAttribute(k, v) { this.attributes.set(k, String(v)); }
    getAttribute(k) { return this.attributes.get(k) ?? null; }
    append(...items) { this.children.push(...items); }
    replaceChildren(...items) { this.children = [...items]; }
    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, []);
      this.listeners.get(type).push(fn);
    }
    dispatch(type, event = {}) {
      for (const fn of this.listeners.get(type) ?? []) fn({ type, ...event });
    }
    getBoundingClientRect() { return { left: 0, top: 0, width: this.clientWidth, height: this.clientHeight }; }
    setPointerCapture() {}
  }
  const prevDoc = globalThis.document;
  const prevRO = globalThis.ResizeObserver;
  const prevFetch = globalThis.fetch;
  const prevNav = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  globalThis.document = {
    createElement: (tag) => new FakeNode(tag),
    createElementNS: (_ns, tag) => new FakeNode(tag),
  };
  globalThis.ResizeObserver = class {
    observe() {}
    disconnect() {}
  };
  t.after(() => {
    globalThis.document = prevDoc;
    globalThis.ResizeObserver = prevRO;
    globalThis.fetch = prevFetch;
    if (prevNav) Object.defineProperty(globalThis, 'navigator', prevNav);
    else delete globalThis.navigator;
  });
}

test('imageViewer survives a third touch lifting during pinch-zoom and continues zooming smoothly', (t) => {
  installViewerDom(t);
  const viewer = viewers.createViewer('image', '/a/cap/photo.png', { path: 'photo.png', size: 1024, mime: 'image/png' }, {});
  const img = viewer.node.children[0];
  img.dispatch('load');

  const send = (type, pointerId, clientX, clientY) => {
    viewer.node.dispatch(type, { pointerId, clientX, clientY, button: 0 });
  };
  send('pointerdown', 1, 200, 300);
  send('pointerdown', 2, 400, 300);
  send('pointerdown', 3, 300, 450);
  // Lifting the third finger leaves two active touches; the next move must not throw TypeError.
  send('pointerup', 3, 300, 450);
  assert.doesNotThrow(() => send('pointermove', 1, 150, 300));
  assert.ok(Number.isFinite(parseFloat(img.style.width)), 'image width stays finite after pinch');
  assert.ok(parseFloat(img.style.width) > 800, 'spreading the remaining two fingers zooms in');

  // Same recovery when the third finger ends with pointercancel.
  send('pointerdown', 4, 320, 460);
  send('pointercancel', 4, 320, 460);
  assert.doesNotThrow(() => send('pointermove', 2, 450, 300));
  viewer.dispose();
});

test('imageViewer handles arbitrary multi-touch sequences across 1 to 5 pointers without throwing', (t) => {
  installViewerDom(t);
  const viewer = viewers.createViewer('image', '/a/cap/photo.png', { path: 'photo.png', size: 1024, mime: 'image/png' }, {});
  const img = viewer.node.children[0];
  img.dispatch('load');

  let seed = 41;
  const next = (limit) => { seed = (seed * 1103515245 + 12345) % 2147483648; return (seed >> 8) % limit; };
  const active = new Set();
  for (let step = 0; step < 400; step += 1) {
    const id = 1 + next(5);
    const x = 50 + next(700);
    const y = 50 + next(500);
    const roll = next(4);
    if (!active.has(id) || roll === 0) {
      active.add(id);
      viewer.node.dispatch('pointerdown', { pointerId: id, clientX: x, clientY: y, button: 0 });
    } else if (roll === 1 || roll === 2) {
      viewer.node.dispatch('pointermove', { pointerId: id, clientX: x, clientY: y, button: 0 });
    } else {
      active.delete(id);
      const kind = next(2) === 0 ? 'pointerup' : 'pointercancel';
      viewer.node.dispatch(kind, { pointerId: id, clientX: x, clientY: y, button: 0 });
    }
    assert.ok(Number.isFinite(parseFloat(img.style.width)), `finite width at step ${step}`);
    assert.ok(Number.isFinite(parseFloat(img.style.height)), `finite height at step ${step}`);
    assert.doesNotMatch(img.style.transform, /NaN|Infinity/, `finite transform at step ${step}`);
  }
  viewer.dispose();
});

test('createCopyLabel shows failure text temporarily and restores own text', () => {
  const { node, timers, label, expire } = copyLabel('12 lines');
  label.failed();
  assert.equal(node.textContent, 'Could not copy');
  assert.equal(timers.size, 1);
  expire();
  assert.equal(node.textContent, '12 lines');
});

test('textViewer Copy all handles rejected clipboard writes and missing navigator.clipboard cleanly', async (t) => {
  installViewerDom(t);
  const warn = t.mock.method(console, 'warn', () => {});
  const unhandled = [];
  const onUnhandled = (reason) => unhandled.push(reason);
  process.on('unhandledRejection', onUnhandled);
  t.after(() => process.off('unhandledRejection', onUnhandled));

  const body = new TextEncoder().encode('alpha\nbeta\n');
  globalThis.fetch = async () => ({ ok: true, status: 200, arrayBuffer: async () => body.buffer });

  for (const nav of [
    { clipboard: { writeText: async () => { throw new DOMException('Clipboard denied', 'NotAllowedError'); } } },
    {},
  ]) {
    Object.defineProperty(globalThis, 'navigator', { value: nav, configurable: true, writable: true });
    const viewer = viewers.createViewer('text', '/a/cap/note.txt', { path: 'note.txt', size: body.byteLength }, {});
    // Flush fetch + decode microtasks.
    await new Promise((resolve) => setImmediate(resolve));
    const [countNode, , copyBtn] = viewer.tools;
    assert.equal(countNode.textContent, '2 lines');
    copyBtn.dispatch('click');
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(countNode.textContent, 'Could not copy');
    viewer.dispose();
  }
  assert.deepEqual(unhandled, [], 'no unhandled promise rejection on clipboard failure');
  assert.equal(warn.mock.callCount(), 2);
});

const on = (type, clientX = 0, clientY = 0, more = {}) => ({ type, clientX, clientY, pointerId: 1, pointerType: 'touch', button: type === 'pointermove' ? -1 : 0, ...more });
/** Which of the events move the sound, and the phase at the end. */
const play = (...events) => {
  let drag = NO_DRAG;
  const seeks = events.map((event) => { const next = nextDrag(drag, event); drag = next.drag; return next.seeks; });
  return [seeks, drag.phase];
};

test('a finger on the wave of a sound seeks with a tap or a drag to the side, and not with a swipe', () => {
  assert.deepEqual(play(on('pointerdown'), on('pointerup', 3, 3)), [[false, true], 'idle'], 'a tap');
  assert.deepEqual(play(on('pointerdown'), on('pointermove', 20, 5), on('pointermove', 30, 90), on('pointerup', 40, 90)), [[false, true, true, true], 'idle'], 'a drag that turns up later');
  for (const degrees of [0, 15, 25, 30, 40]) {
    const at = (length) => [length * Math.sin(degrees * Math.PI / 180), -length * Math.cos(degrees * Math.PI / 180)];
    assert.deepEqual(play(on('pointerdown'), on('pointermove', ...at(12)), on('pointermove', ...at(30)), on('pointercancel', ...at(30))), [[false, false, false, false], 'idle'], degrees + ' degrees');
  }
  assert.deepEqual(play(on('pointerdown'), on('pointermove', 2, 60), on('pointerup', 2, 80)), [[false, false, false], 'idle'], 'a swipe in a page that cannot scroll');
  const pen = { pointerType: 'pen' };
  assert.deepEqual(play(on('pointerdown', 0, 0, pen), on('pointermove', 2, 60, pen), on('pointercancel', 2, 60, pen)), [[false, false, false], 'idle'], 'a pen scrolls too');
});

test('a mouse on the wave seeks at the press, and a lost release ends the drag', () => {
  const mouse = { pointerType: 'mouse' };
  assert.deepEqual(play(on('pointerdown', 0, 0, mouse), on('pointermove', 1, 0, mouse), on('pointerup', 1, 0, mouse), on('pointermove', 9, 0, mouse)), [[true, true, true, false], 'idle']);
  assert.deepEqual(play(on('pointerdown', 0, 0, mouse), on('lostpointercapture', 0, 0, mouse), on('pointermove', 50, 0, mouse)), [[true, false, false], 'idle']);
  assert.deepEqual(play(on('pointerdown', 0, 0, { ...mouse, button: 2 }), on('pointermove', 50, 0, mouse)), [[false, false], 'idle'], 'a right click');
  assert.deepEqual(play(on('pointerdown', 0, 0, mouse), on('pointerdown', 40, 0, mouse)), [[true, true], 'seeking'], 'a new press of the same mouse starts again');
});

test('in each order of events only the pointer that is down moves the sound', () => {
  let seed = 7;
  const pick = (list) => list[(seed = (seed * 48271) % 2147483647) % list.length];
  for (let run = 0; run < 2000; run += 1) {
    let drag = NO_DRAG;
    let holder = null; // The pointer that is down first, as a reader sees it.
    for (let step = 0; step < 12; step += 1) {
      const event = on(pick(['pointerdown', 'pointermove', 'pointermove', 'pointerup', 'pointercancel', 'lostpointercapture']), pick([0, 5, 40, 90]), pick([0, 5, 40, 90]), { pointerId: pick([1, 2]), pointerType: pick(['mouse', 'touch', 'pen']) });
      const next = nextDrag(drag, event);
      if (event.type === 'pointerdown') holder ??= event.pointerId;
      if (next.seeks) assert.equal(event.pointerId, holder, JSON.stringify([drag, event]));
      if (['pointercancel', 'lostpointercapture'].includes(event.type)) assert.equal(next.seeks, false);
      if (/up$|cancel$|capture$/.test(event.type) && event.pointerId === holder) holder = null;
      assert.equal(next.drag.phase === 'idle', holder === null);
      drag = next.drag;
    }
  }
});

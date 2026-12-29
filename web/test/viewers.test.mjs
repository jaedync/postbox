import test from 'node:test';
import assert from 'node:assert/strict';
import * as viewers from '../src/viewers.js';
const { clock, columnWidths, imageView, wavePeaks } = viewers;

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

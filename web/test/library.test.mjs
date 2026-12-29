import assert from 'node:assert/strict';
import test from 'node:test';
import { createLibrary, groupItems, groupName, itemHref, mergeFirstPage } from '../src/library.js';
import { addressOf, viewOfAddress } from '../src/addresses.js';
import { createInitialState, reduce } from '../src/state.js';

const now = new Date(2026, 11, 22, 0, 30).getTime();
const at = (...parts) => new Date(...parts).getTime() / 1000;

test('a day has its name for one week, then the month', () => {
  for (const [time, name] of [
    [at(2026, 11, 22, 0, 10), 'Today'], [at(2026, 11, 23), 'Today'], [at(2026, 11, 21, 23, 59), 'Yesterday'], [at(2026, 11, 21), 'Yesterday'],
    [at(2026, 11, 20, 12), 'Sunday'], [at(2026, 11, 16), 'Wednesday'], [at(2026, 11, 15, 23, 59), 'December'], [at(2026, 9, 1), 'October'], [at(2025, 11, 30), 'December 2025'],
  ]) assert.equal(groupName(time, now, 'en-US'), name);
  // The clock changes on October 25 in many places: 25 hours are still one day.
  assert.equal(groupName(at(2026, 9, 25), new Date(2026, 9, 26, 1).getTime(), 'en-US'), 'Yesterday');
});

test('items of one day share a group, in the order of the hub', () => {
  const items = [at(2026, 11, 22), at(2026, 11, 21, 9), at(2026, 11, 21, 8), at(2026, 10, 2)].map((updated_at, id) => ({ id, updated_at }));
  assert.deepEqual(groupItems(items, now, 'en-US').map(({ name, items: list }) => [name, list.map(({ id }) => id)]), [['Today', [0]], ['Yesterday', [1, 2]], ['November', [3]]]);
  assert.deepEqual(groupItems([], now), []);
});

test('a fresh first page keeps the older items and drops what is gone', () => {
  const item = (id, updated_at, title = id) => ({ id, updated_at, title });
  const old = [item('d', 40), item('c', 30), item('b', 20), item('a', 10)];
  // e is new, and c changed and moved up.
  const first = [item('c', 60, 'c2'), item('e', 50), item('d', 40)];
  assert.deepEqual(mergeFirstPage(old, first, '40.d').map(({ title }) => title), ['c2', 'e', 'd', 'b', 'a']);
  assert.deepEqual(mergeFirstPage(old, [item('d', 40), item('b', 20)], '20.b').map(({ id }) => id), ['d', 'b', 'a'], 'c is gone from the page that held it');
  assert.deepEqual(mergeFirstPage(old, first, null), first, 'a first page that is also the last one is all');
  assert.deepEqual(mergeFirstPage([item('b', 20), item('a', 10)], [item('z', 90), item('y', 80)], '80.y').map(({ id }) => id), ['z', 'y'], 'items can be missing between the page and the older ones');
  assert.deepEqual(mergeFirstPage([item('b', 20), item('a', 20)], [item('c', 20), item('b', 20)], '20.b').map(({ id }) => id), ['c', 'b', 'a']);
});

test('a card links to the thread, or to the artifact without one', () => {
  assert.equal(itemHref({ id: 'x', thread_id: 't' }), '#/thread/t');
  assert.equal(itemHref({ id: 'x', thread_id: null }), '#/artifact/x');
});

test('the library is a view with an address for each type', () => {
  const start = createInitialState({ viewportWidth: 1440 });
  const all = reduce(start, { type: 'OPEN_LIBRARY' });
  assert.deepEqual(all.view, { tag: 'Library', type: null });
  assert.equal(addressOf(all), '#/library');
  const models = reduce(all, { type: 'OPEN_LIBRARY', only: 'model' });
  assert.equal(addressOf(models), '#/library/model');
  assert.equal(reduce(models, { type: 'OPEN_LIBRARY', only: 'model' }), models);
  assert.deepEqual(viewOfAddress('#/library/model'), { tag: 'Library', type: 'model' });
  assert.deepEqual(viewOfAddress('#/library'), { tag: 'Library', type: null });
  for (const bad of ['#/library/zip', '#/library/model/x', '#/libraryx']) assert.equal(viewOfAddress(bad), null);
  assert.equal(reduce(models, { type: 'CLOSE_OR_BACK' }).view.tag, 'Mail');
});

/** The view on nodes that hold only what it needs. The test gives each answer of the hub. */
function openLibrary(t) {
  class Node {
    constructor() { Object.assign(this, { children: [], dataset: {}, style: { setProperty() {} }, classList: { add() {} }, attributes: {}, listeners: {}, textContent: '', value: '', hidden: false }); }
    get firstChild() { return this.children[0] ?? null; }
    get lastChild() { return this.children.at(-1) ?? null; }
    append(...nodes) { for (const node of nodes) if (typeof node !== 'string') this.insertBefore(node, null); }
    insertBefore(node, next) {
      node.remove();
      this.children.splice(next ? this.children.indexOf(next) : this.children.length, 0, node);
      node.parent = this;
    }
    replaceChildren(...nodes) { for (const node of [...this.children]) node.remove(); this.append(...nodes); }
    remove() { this.parent?.children.splice(this.parent.children.indexOf(this), 1); this.parent = null; }
    contains(node) { return node === this || this.children.some((child) => child.contains(node)); }
    setAttribute(name, value) { this.attributes[name] = String(value); }
    addEventListener(type, run) { this.listeners[type] = run; }
    querySelector() { return null; }
    focus() { document.activeElement = this; }
  }
  const observers = [];
  class Observer {
    constructor(run) { this.run = run; this.watched = new Set(); observers.push(this); }
    observe(node) { this.watched.add(node); }
    unobserve(node) { this.watched.delete(node); }
    disconnect() { this.watched.clear(); }
  }
  const make = () => new Node();
  const fakes = {
    document: { createElement: make, createElementNS: make, activeElement: null }, window: { setTimeout: () => 0, clearTimeout() {} },
    IntersectionObserver: Observer, ResizeObserver: Observer,
  };
  const before = Object.fromEntries(Object.keys(fakes).map((name) => [name, globalThis[name]]));
  Object.assign(globalThis, fakes);
  t.after(() => Object.assign(globalThis, before));
  const requests = [];
  const load = (query) => new Promise((answer, fail) => requests.push({ query, answer, fail }));
  const library = createLibrary({ load, onType() {}, age: () => '1 h', pane: null });
  const [, , status, end] = library.node.children, [text, again] = status.children;
  const last = observers.find(({ watched }) => watched.has(end));
  return {
    library, requests, text, again,
    settle: () => new Promise((done) => setImmediate(done)),
    /** The reader scrolls to the end of the list, when the view waits for that. */
    scrollToEnd: () => { if (last.watched.has(end)) last.run([{ isIntersecting: true }]); },
    busy: () => library.node.attributes['aria-busy'] === 'true',
    cards: () => library.node.children[1].children.flatMap((group) => group.lastChild.children.map((card) => card.dataset.artifact)),
  };
}
const page = (ids, next = null) => ({ items: ids.map((id) => ({ id, title: id, type: 'data', current_rev: 1, updated_at: Number(id) })), counts: { all: ids.length }, next });
const quiet = (t) => t.mock.method(console, 'warn', () => {});

test('Try again with items on screen says that it loads, and a second press sends nothing', async (t) => {
  quiet(t);
  const view = openLibrary(t);
  view.library.show(null, new Set(), true);
  view.requests[0].answer(page(['90', '80'], '80'));
  await view.settle();
  view.scrollToEnd();
  view.requests[1].fail(new Error('busy'));
  await view.settle();
  assert.deepEqual([view.text.textContent, view.again.hidden], ['The artifacts did not load.', false]);
  view.again.listeners.click();
  view.again.listeners.click();
  view.scrollToEnd();
  assert.deepEqual([view.text.textContent, view.again.hidden, view.busy()], ['Loading…', true, true]);
  assert.deepEqual(view.requests.map(({ query }) => query.before), [null, '80', '80']);
  view.requests[2].answer(page(['70']));
  await view.settle();
  assert.deepEqual([view.text.textContent, view.busy(), view.cards()], ['', false, ['90', '80', '70']]);
});

test('a page without valid items is a failure, and Try again asks for the same page', async (t) => {
  quiet(t);
  const view = openLibrary(t);
  view.library.show(null, new Set(), true);
  view.requests[0].answer(page(['90', '80'], '80'));
  await view.settle();
  view.scrollToEnd();
  const bad = [{ items: null, next: '50' }, { items: [null], counts: { all: 5 }, next: '50' }];
  for (const [index, answer] of bad.entries()) {
    view.requests[index + 1].answer(answer);
    await view.settle();
    assert.deepEqual([view.text.textContent, view.again.hidden], ['The artifacts did not load.', false]);
    view.again.listeners.click();
  }
  view.requests[3].answer(page(['70']));
  await view.settle();
  assert.deepEqual([view.requests.map(({ query }) => query.before), view.cards()], [[null, '80', '80', '80'], ['90', '80', '70']]);
});

test('live events during a request bring one more request after it, not one each', async (t) => {
  const view = openLibrary(t);
  view.library.show(null, new Set(), true);
  for (let i = 0; i < 5; i += 1) void view.library.refresh();
  assert.equal(view.requests.length, 1);
  view.requests[0].answer(page(['80']));
  await view.settle();
  assert.deepEqual(view.cards(), ['80'], 'a busy hub does not keep the first answer away');
  assert.equal(view.requests.length, 2);
  view.requests[1].answer(page(['90', '80']));
  await view.settle();
  assert.deepEqual([view.requests.length, view.cards()], [2, ['90', '80']]);
});

test('an answer to the last type, or after the view closed, shows nothing', async (t) => {
  const view = openLibrary(t);
  view.library.show(null, new Set(), true);
  view.library.show('data', new Set(), false);
  view.requests[1].answer(page(['70']));
  await view.settle();
  view.requests[0].answer(page(['90', '80']));
  await view.settle();
  assert.deepEqual(view.cards(), ['70']);
  void view.library.refresh();
  view.library.destroy();
  view.requests[2].answer(page(['90']));
  await view.settle();
  assert.deepEqual(view.cards(), ['70']);
});

test('in each order of events the library runs one request at a time and ends with the items of the hub', async (t) => {
  quiet(t);
  let seed = 19;
  const next = (limit) => { seed = (seed * 48271) % 2147483647; return seed % limit; };
  for (let round = 0; round < 60; round += 1) {
    const view = openLibrary(t);
    let newest = 50, open = [];
    // Pages of two items, down to item 40.
    const answer = ({ query, answer: send }) => {
      const from = query.before ? Number(query.before) - 1 : newest, ids = [from, from - 1].filter((id) => id >= 40);
      send(page(ids.map(String), from - 1 > 40 ? String(from - 1) : null));
    };
    view.library.show(null, new Set(), true);
    for (let step = 0; step < 40; step += 1) {
      open = view.requests.filter(({ done }) => !done);
      assert.ok(open.length <= 1, 'one request at a time');
      const event = next(6);
      if (event === 0) { newest += 1; void view.library.refresh(); }
      else if (event === 1) view.scrollToEnd();
      else if (event === 2 && !view.again.hidden) view.again.listeners.click();
      else if (open.length) {
        open[0].done = true;
        if (event === 3) open[0].fail(new Error('busy')); else answer(open[0]);
      }
      await view.settle();
    }
    for (let step = 0; step < 60; step += 1) {
      const running = view.requests.find(({ done }) => !done);
      if (running) { running.done = true; answer(running); } else if (!view.again.hidden) view.again.listeners.click(); else view.scrollToEnd();
      await view.settle();
    }
    assert.deepEqual(view.cards(), Array.from({ length: newest - 39 }, (_, i) => String(newest - i)));
    assert.deepEqual([view.busy(), view.again.hidden], [false, true]);
  }
});

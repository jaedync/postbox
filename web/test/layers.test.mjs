// Views that cover the app hold history entries. The browser moves later than the code that asks for the move.
import assert from 'node:assert/strict';
import test from 'node:test';

let loaded = 0;
/** One tab: its entries, the moves that wait, and the script with its own state. `named`: the browser can name an entry. */
async function openTab({ named }) {
  const entries = [{ key: 'start', state: null }], moves = [], listeners = [];
  let at = 0, made = 0;
  const goTo = (index) => {
    if (index < 0 || index >= entries.length || index === at) return false;
    at = index;
    for (const run of listeners) run();
    return true;
  };
  const history = {
    get state() { return entries[at].state; },
    get length() { return entries.length; },
    pushState(state) { entries.splice(at + 1); entries.push({ key: `e${made += 1}`, state }); at += 1; },
    replaceState(state) { entries[at] = { ...entries[at], state }; },
    go(by) { moves.push(() => goTo(at + by)); },
    back() { this.go(-1); },
  };
  const navigation = {
    get currentEntry() { return { key: entries[at].key }; },
    traverseTo(key) {
      const finished = Promise.withResolvers();
      const move = () => { if (goTo(entries.findIndex((entry) => entry.key === key))) finished.resolve(); else finished.reject(new DOMException('gone', 'InvalidStateError')); };
      move.fail = () => finished.reject(new DOMException('stopped', 'AbortError'));
      moves.push(move);
      return { finished: finished.promise };
    },
  };
  Object.assign(globalThis, { history, window: named ? { navigation } : {}, addEventListener: (_type, run) => listeners.push(run) });
  const layers = await import(`../src/layers.js?tab=${loaded += 1}`);
  /**
   * The app does not stop on the entry that a closed view left behind. It takes one step, in the direction of the
   * reader when the browser knows the place of an entry. All views are above the first entry, so that is the last route.
   */
  const stepOver = () => {
    if (!named) { while (layers.onDeadLayerEntry()) goTo(at - 1); return; }
    if (!layers.onDeadLayerEntry()) return;
    goTo(at < entries.length - 1 ? at + 1 : at - 1);
    assert.equal(layers.onDeadLayerEntry(), false, 'the app stays on the entry of a closed view');
  };
  return {
    ...layers, moves,
    land: () => { moves.shift()(); stepOver(); },
    refuse: () => moves.shift().fail(),
    follow: () => { history.pushState(null); for (const run of listeners) run(); },
    back: () => { goTo(at - 1); stepOver(); },
    where: () => at,
    held: () => entries[at].state?.postboxLayers?.length ?? 0,
    settle: () => new Promise((done) => setImmediate(done)),
  };
}

for (const named of [true, false]) {
  const browser = named ? 'a browser with the Navigation API' : 'an older browser';

  test(`a view that opens while the browser steps back stays open in ${browser}`, async () => {
    const tab = await openTab({ named });
    const closed = [];
    const closeFirst = tab.holdBack(() => closed.push('first'));
    closeFirst();
    assert.equal(tab.onLayerEntry(), true);
    tab.holdBack(() => closed.push('second'));
    tab.land();
    assert.deepEqual([closed, tab.held(), tab.onLayerEntry()], [[], 1, true]);
    tab.back();
    assert.deepEqual([closed, tab.held(), tab.where(), tab.onLayerEntry()], [['second'], 0, 0, false]);
  });

  test(`a view that opens and closes while the browser steps back leaves no entry in ${browser}`, async () => {
    const tab = await openTab({ named });
    tab.holdBack(() => assert.fail('the reader closed it'))();
    tab.holdBack(() => assert.fail('the reader closed it'))();
    tab.land();
    assert.deepEqual([tab.moves.length, tab.where(), tab.onLayerEntry()], [0, 0, false]);
  });

  test(`in each order of presses and moves, only Back closes a view in ${browser}`, async (t) => {
    t.mock.method(console, 'warn', () => {});
    let seed = 23;
    const next = (limit) => { seed = (seed * 48271) % 2147483647; return seed % limit; };
    for (let round = 0; round < 300; round += 1) {
      const tab = await openTab({ named });
      const open = [];
      let byBack = null, refused = false;
      for (let step = 0; step < 30; step += 1) {
        const event = next(named ? 5 : 4);
        if (event === 0 && open.length < 3) {
          const view = {};
          view.release = tab.holdBack(() => { assert.equal(view, byBack, 'a view closed without a press'); open.splice(open.indexOf(view), 1); });
          open.push(view);
        } else if (event === 1 && open.length) open.pop().release();
        else if (event === 2 && tab.moves.length) tab.land();
        else if (event === 3 && !tab.moves.length && open.length) {
          byBack = open.at(-1);
          const count = open.length;
          // After a refused step the page is on the entry of a closed view, and that takes one more press.
          const extra = tab.held() > count;
          tab.back();
          // An older browser can need one more press after the reader went Back from a view above this one.
          assert.ok(open.length === count - 1 || (extra || !named) && open.length === count, `${count} views, then ${open.length}`);
          byBack = null;
        } else if (event === 4 && tab.moves.length) {
          tab.refuse();
          refused = true;
        }
        await tab.settle();
      }
      while (tab.moves.length) { tab.land(); await tab.settle(); }
      assert.equal(tab.onLayerEntry(), open.length > 0);
      // An older browser can keep the entry of a closed view below an open one.
      if (named && !refused) assert.deepEqual([tab.held(), tab.where()], [open.length, open.length]);
    }
  });
}

test('two views that close at once are two steps back, and a view that opens then waits for both', async () => {
  const tab = await openTab({ named: true });
  const closed = [];
  const closeLower = tab.holdBack(() => closed.push('lower'));
  const closeUpper = tab.holdBack(() => closed.push('upper'));
  closeUpper();
  closeLower();
  tab.holdBack(() => closed.push('next'));
  tab.land();
  await tab.settle();
  assert.deepEqual([tab.onLayerEntry(), tab.onDeadLayerEntry()], [true, false], 'the second step still runs');
  tab.land();
  assert.deepEqual([closed, tab.held(), tab.where()], [[], 1, 1]);
  tab.back();
  assert.deepEqual([closed, tab.where(), tab.onLayerEntry()], [['next'], 0, false]);
});

test('the late end of an older step does not end the step that runs now', async (t) => {
  t.mock.method(console, 'warn', () => {});
  const tab = await openTab({ named: true });
  const closeLower = tab.holdBack(() => {});
  tab.holdBack(() => {})();
  const stopped = tab.moves.shift();
  closeLower();
  // The browser stops the first step because of the second one.
  stopped.fail();
  await tab.settle();
  assert.equal(tab.onLayerEntry(), true, 'the second step still runs');
  tab.land();
  assert.equal(tab.onLayerEntry(), false);
});

test('a step back that the browser stops gives the next view its entry', async (t) => {
  t.mock.method(console, 'warn', () => {});
  const tab = await openTab({ named: true });
  tab.holdBack(() => {})();
  let closed = 0;
  tab.holdBack(() => { closed += 1; });
  tab.moves.shift().fail();
  await tab.settle();
  assert.deepEqual([closed, tab.inLayer()], [0, true]);
  tab.back();
  assert.equal(closed, 1);
  assert.deepEqual([tab.where(), tab.onLayerEntry()], [0, false], 'one press closes the view and shows the page below');
});

test('the browser refuses the step of the lower view and still takes the step of the upper one', async (t) => {
  t.mock.method(console, 'warn', () => {});
  const tab = await openTab({ named: true });
  const closeLower = tab.holdBack(() => {});
  tab.holdBack(() => {})();
  closeLower();
  let closed = 0;
  tab.holdBack(() => { closed += 1; });
  tab.moves.pop().fail();
  await tab.settle();
  assert.equal(tab.onLayerEntry(), true, 'the first step still runs');
  tab.land();
  assert.deepEqual([closed, tab.held(), tab.where()], [0, 1, 1]);
  tab.back();
  assert.deepEqual([closed, tab.where(), tab.onLayerEntry()], [1, 0, false]);
});

test('after a refused step, the way back goes on below both closed views', async (t) => {
  t.mock.method(console, 'warn', () => {});
  const tab = await openTab({ named: true });
  const closeLower = tab.holdBack(() => {});
  tab.holdBack(() => {})();
  closeLower();
  tab.moves.pop().fail();
  await tab.settle();
  tab.land();
  assert.equal(tab.where(), 1);
  tab.land();
  assert.deepEqual([tab.where(), tab.held(), tab.onLayerEntry()], [0, 0, false]);
});

test('a link that the reader follows during a step back is a place of its own', async (t) => {
  t.mock.method(console, 'warn', () => {});
  const tab = await openTab({ named: true });
  tab.holdBack(() => {})();
  assert.equal(tab.onLayerEntry(), true);
  tab.follow();
  assert.deepEqual([tab.onLayerEntry(), tab.onDeadLayerEntry()], [false, false], 'the app must open the link');
  tab.refuse();
  await tab.settle();
  assert.deepEqual([tab.onLayerEntry(), tab.onDeadLayerEntry()], [false, false]);
});

// A view that covers the app, such as a file in full screen or a picture, holds one history entry. So
// the Back button and the swipe from the edge close that view, and not the thread below it.

const SESSION = Math.random().toString(36).slice(2);
/** The open views that hold an entry. */
const layers = [];
let made = 0;

/**
 * The steps back that give entries back: Settled, or Returning while the browser is on its way. The browser takes the
 * steps in their order, and each one has an `id`, so the end of one step does not end the next. A view that opens on
 * the way is in `waiting`: the browser would leave an entry that it made now, so it gets its entry after the last step.
 */
let back = { tag: 'Settled' };
let steps = 0;
/** For each closed view, the entry below its own. The browser can refuse to go there, and then the page stays. */
const belowClosed = new Map();

const heldIds = () => history.state?.postboxLayers || [];

const currentKey = () => window.navigation?.currentEntry?.key;
const isOpen = (id) => layers.some((layer) => layer.id === id);

/** This entry: the views that it holds, the open ones below the closed ones, and the lowest closed one with the entry below it. */
function entryNow() {
  const held = heldIds();
  const open = held.slice(0, held.findLastIndex(isOpen) + 1);
  const closed = held[open.length];
  return { held, open, closed, below: belowClosed.get(closed) };
}

/**
 * On the entry of a closed view, the new view takes that entry over. A new entry above it would have the closed view
 * below, where Back shows nothing new.
 */
function giveEntry(layer) {
  const { held, open, below } = entryNow();
  const before = below ?? currentKey();
  const entry = { ...history.state, postboxEntry: null, postboxLayers: [...(below ? open : held), layer.id] };
  try {
    if (below) history.replaceState(entry, '');
    else history.pushState(entry, '');
  } catch (error) {
    console.warn('This view has no entry in the browser history.', error.name);
    return;
  }
  layers.push(Object.assign(layer, { before, length: history.length }));
}

/** `before` names the entry that the step goes to, when the browser can name entries. */
function startReturn(before) {
  const id = steps += 1;
  const { returns = [], waiting = [] } = back;
  back = { tag: 'Returning', returns: [...returns, { id, before }], waiting };
  return id;
}

/** The steps that `isOver` picks ended. After the last one, each view that waits gets its entry. */
function endReturns(isOver) {
  if (back.tag !== 'Returning') return;
  const { returns, waiting } = back;
  const running = returns.filter((step) => !isOver(step));
  if (running.length) {
    back = { tag: 'Returning', returns: running, waiting };
    return;
  }
  back = { tag: 'Settled' };
  waiting.forEach(giveEntry);
}

/** The browser took this step, so it is also past each older one. */
const returnLanded = (id) => endReturns((step) => step.id <= id);
/** The browser refused this step, and it can still take the others. */
const returnRefused = (id) => endReturns((step) => step.id === id);

/** Leaves the entry of a closed view, in a browser that can name entries. */
function returnBelow({ id, before }) {
  belowClosed.set(id, before);
  const step = startReturn(before);
  window.navigation.traverseTo(before).finished.then(() => returnLanded(step), (error) => {
    console.warn('Could not return to the entry of the reader.', error.name);
    returnRefused(step);
  });
}

/** The browser moved. Without the name of the entry, this is the end of the oldest step. True when a step ended. */
function endLandedReturn() {
  if (back.tag !== 'Returning') return false;
  const key = currentKey();
  const landed = key ? back.returns.findLast((step) => step.before === key) : back.returns[0];
  if (landed) returnLanded(landed.id);
  return Boolean(landed);
}

/** The browser is on the way: on the entry of a closed view, or on one that a step goes to. A link can lead it away. */
const isReturning = () => back.tag === 'Returning' &&
  (heldIds().length > 0 || back.returns.some(({ before }) => before && before === currentKey()));

// The state of the entry tells which views are open there. So an entry of a view that closed before,
// and the entries that a page in a frame adds, close nothing.
globalThis.addEventListener?.('popstate', () => {
  const held = heldIds();
  const gone = layers.filter(({ id }) => !held.includes(id)).reverse();
  for (const layer of gone) layers.splice(layers.indexOf(layer), 1);
  const landed = endLandedReturn();
  // The way back can end on the entry of another closed view, which the browser refused to leave before. Go on below it.
  const { closed, below } = entryNow();
  if (below && back.tag === 'Settled' && (landed || gone.length)) returnBelow({ id: closed, before: below });
  for (const layer of gone) layer.close();
});

// A reload closes every view, but the page stays on the entry of that view. Without this step the
// first Back shows the same screen again.
if (globalThis.history && heldIds().length) history.go(-heldIds().length);

/** True on the entry of a view that is still open, for example after a picture above it closed. */
export const inLayer = () => heldIds().some(isOpen);

/** True on the entry that a closed view left behind, unless the browser is still on its way. The entry below it shows the same screen. */
export const onDeadLayerEntry = () => heldIds().length > 0 && !onLayerEntry();

/** True while a view covers the app, and until the browser left the entry of a view that closed. */
export const onLayerEntry = () => isReturning() || inLayer();

/** `close` runs when the reader goes back. The returned function gives the entry back when the view closes in another way. */
export function holdBack(close) {
  const layer = { id: `${SESSION}-${made += 1}`, close };
  if (back.tag === 'Returning') back = { ...back, waiting: [...back.waiting, layer] };
  else giveEntry(layer);
  return () => {
    if (back.tag === 'Returning') back = { ...back, waiting: back.waiting.filter((other) => other !== layer) };
    const at = layers.indexOf(layer);
    if (at < 0) return;
    layers.splice(at, 1);
    if (!heldIds().includes(layer.id)) return;
    if (layer.before) returnBelow(layer);
    // Safari before 26.2 cannot name an entry. If a page in the frame added entries, one step back
    // stays in that page, so leave the entry: the next Back then shows the same reader.
    else if (history.length === layer.length) {
      startReturn();
      history.back();
    }
  };
}

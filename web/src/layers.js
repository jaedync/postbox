// A view that covers the app, such as a file in full screen or a picture, holds one history entry. So
// the Back button and the swipe from the edge close that view, and not the thread below it.

const SESSION = Math.random().toString(36).slice(2);
const layers = [];
let made = 0;
let returning = false; // The step back that gives an entry back is still on its way.

const heldIds = () => history.state?.postboxLayers || [];

// The state of the entry tells which views are open there. So an entry of a view that closed before,
// and the entries that a page in a frame adds, close nothing.
globalThis.addEventListener?.('popstate', () => {
  returning = false;
  const open = heldIds();
  for (const layer of layers.filter(({ id }) => !open.includes(id)).reverse()) {
    layers.splice(layers.indexOf(layer), 1);
    layer.close();
  }
});

// A reload closes every view, but the page stays on the entry of that view. Without this step the
// first Back shows the same screen again.
if (globalThis.history && heldIds().length) history.go(-heldIds().length);

/** True on the entry of a view that is still open, for example after a picture above it closed. */
export const inLayer = () => heldIds().some((id) => layers.some((layer) => layer.id === id));

/** True on the entry that a closed view left behind. The entry below it shows the same screen. */
export const onDeadLayerEntry = () => heldIds().length > 0 && !inLayer();

/** True while a view covers the app, and until the browser left the entry of a view that closed. */
export const onLayerEntry = () => returning || inLayer();

/** `close` runs when the reader goes back. The returned function gives the entry back when the view closes in another way. */
export function holdBack(close) {
  const layer = { id: `${SESSION}-${made += 1}`, close };
  const before = window.navigation?.currentEntry?.key;
  try {
    history.pushState({ ...history.state, postboxEntry: null, postboxLayers: [...heldIds(), layer.id] }, '');
  } catch (error) {
    console.warn('This view has no entry in the browser history.', error.name);
    return () => {};
  }
  const { length } = history;
  layers.push(layer);
  return () => {
    const at = layers.indexOf(layer);
    if (at < 0) return;
    layers.splice(at, 1);
    if (!heldIds().includes(layer.id)) return;
    if (before) {
      returning = true;
      window.navigation.traverseTo(before).finished.catch((error) => { returning = false; console.warn('Could not return to the entry of the reader.', error.name); });
    }
    // Safari before 26.2 cannot name an entry. If a page in the frame added entries, one step back
    // stays in that page, so leave the entry: the next Back then shows the same reader.
    else if (history.length === length) { returning = true; history.back(); }
  };
}

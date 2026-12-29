// The address of the page is its state. Each screen has one address, so Back, a link and a reload work the same way.
//   Place: You | Channels | Agents | Search | Channel { name }
//   Pane:  None | Thread { id, tab, file? } (without `file`, the newest one) | Members | Files | Talk { id }

const ID = /^[A-Za-z0-9_-]{1,128}$/;
const NAME = /^[a-z0-9][a-z0-9._-]{0,39}$/;
const PLACES = Object.freeze({ you: 'You', channels: 'Channels', agents: 'Agents', search: 'Search' });
const TABS = Object.freeze(['replies', 'file']);
const NONE = Object.freeze({ tag: 'None' });

export const START = Object.freeze({ place: { tag: 'You' }, pane: NONE });

function paneOf([kind, id, tab, file]) {
  if (kind === 't' && ID.test(id ?? '')) return { tag: 'Thread', id, tab: TABS.includes(tab) ? tab : 'replies', ...(tab === 'file' && ID.test(file ?? '') ? { file } : {}) };
  if (kind === 'talk' && ID.test(id ?? '')) return { tag: 'Talk', id };
  if (kind === 'members') return { tag: 'Members' };
  if (kind === 'files') return { tag: 'Files' };
  return NONE;
}

/** An address that names nothing known opens the start page. */
export function viewOf(hash) {
  const [first, ...rest] = String(hash ?? '').replace(/^#\/?/, '').split('/').map(decode);
  if (first === 'c' && NAME.test(rest[0] ?? '')) return { place: { tag: 'Channel', name: rest[0] }, pane: paneOf(rest.slice(1)) };
  if (Object.hasOwn(PLACES, first)) return { place: { tag: PLACES[first] }, pane: paneOf(rest) };
  return START;
}

function decode(part) {
  try {
    return decodeURIComponent(part);
  } catch {
    return ''; // A broken escape names nothing.
  }
}

export function hashOf({ place, pane = NONE }) {
  const head = place.tag === 'Channel' ? ['c', place.name] : [Object.keys(PLACES).find((key) => PLACES[key] === place.tag)];
  const tail = { None: [], Members: ['members'], Files: ['files'], Talk: ['talk', pane.id], Thread: ['t', pane.id, ...(pane.tab === 'file' ? ['file', ...(pane.file ? [pane.file] : [])] : [])] }[pane.tag];
  return '#/' + [...head, ...tail].map(encodeURIComponent).join('/');
}

/** Close moves from the pane to its place, and from a channel to the list of channels. */
export function parentOf(view) {
  if (view.pane.tag !== 'None') return { place: view.place, pane: NONE };
  return { place: { tag: 'Channels' }, pane: NONE };
}

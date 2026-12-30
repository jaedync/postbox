// The library shows every artifact as a card with a picture of its content: its poster, the page
// itself, or a miniature of its text. The hub sends the text (GET /api/library).
import { LIBRARY_TYPES } from './state.js';
import { ICONS, el, icon } from './viewers.js';

const TYPE_LABELS = { document: 'Documents', page: 'Pages', form: 'Forms', image: 'Images', video: 'Videos', audio: 'Audio', model: '3D', data: 'Data', diff: 'Changes', other: 'Other' };
const EMPTY_TEXT = { document: 'No documents yet.', page: 'No pages yet.', form: 'No forms yet.', image: 'No images yet.', video: 'No videos yet.', audio: 'No audio yet.', model: 'No 3D models yet.', data: 'No data files yet.', diff: 'No changes yet.', other: 'No other files yet.' };
const TYPE_ICONS = {
  document: ICONS.markdown, page: ICONS.page, image: ICONS.image, video: ICONS.video, audio: ICONS.audio, model: ICONS.model, data: ICONS.table, other: ICONS.download,
  form: ['M3.5 3.5h13v13h-13z', 'M6.4 7.4l1 1 1.8-2', 'M11.4 7.4h2.6', 'M6.4 12.4l1 1 1.8-2', 'M11.4 12.4h2.6'],
  diff: ['M6.5 4v5', 'M4 6.5h5', 'M11 13.5h5', 'M14.5 4 5.5 16']
};
const DAY = 86_400_000;
const PAGE_WIDTH = 1280;
/** A picture without a poster is loaded in full, so only a small one. */
const PICTURE_LIMIT = 3 * 1024 * 1024;
const TYPING_MS = 200;
/** A link to a file works for 12 hours or more. */
const LINK_MS = 12 * 3_600_000;
const ROLES = new Set(['h', 'p', 'li', 'code', 'q', 'o', 'tr', 'add', 'del', 'ctx', 'm']);

const midnight = (date) => new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();

/** The name of the group for a time: a day in the last week, then a month. */
export function groupName(seconds, now = Date.now(), locale = undefined) {
  const date = new Date(seconds * 1000), today = new Date(now);
  const days = Math.round((midnight(today) - midnight(date)) / DAY);
  if (days <= 0) return 'Today';
  if (days === 1) return 'Yesterday';
  if (days < 7) return date.toLocaleDateString(locale, { weekday: 'long' });
  return date.toLocaleDateString(locale, date.getFullYear() === today.getFullYear() ? { month: 'long' } : { month: 'long', year: 'numeric' });
}

/** Items come newest first, so equal names lie side by side. */
export function groupItems(items, now, locale) {
  const groups = [];
  for (const item of items) {
    const name = groupName(item.updated_at, now, locale);
    if (groups.at(-1)?.name === name) groups.at(-1).items.push(item);
    else groups.push({ name, items: [item] });
  }
  return groups;
}

const isBefore = (a, b) => a.updated_at < b.updated_at || a.updated_at === b.updated_at && a.id < b.id;

/** A fresh first page replaces the newest items. The older ones that the reader loaded stay. */
export function mergeFirstPage(items, first, more) {
  // When the page does not reach the items, others can lie between them.
  if (!more || !first.length || !items.length || isBefore(items[0], first.at(-1))) return first;
  const known = new Set(first.map(({ id }) => id));
  return [...first, ...items.filter((item) => !known.has(item.id) && isBefore(item, first.at(-1)))];
}

/**
 * The list of the library. Only one request of a query runs at a time.
 * - Idle: the view is new or closed.
 * - Loading: `request` runs for the page at `before`, or for the newest items when that is null. `next` is the place
 *   that the older items go on from. `again`: the newest items changed meanwhile, so another request follows.
 *   `retry`: the last request failed, so the reader sees that this one runs.
 * - Ready: `next` is null at the end of the list.
 * - Failed: Try again asks for the page at `before` again.
 */
export function transitionLibrary(list, event) {
  const loading = (before, next) => ({ tag: 'Loading', request: event.request, before, next, again: false, retry: list.tag === 'Failed' });
  const isAnswer = list.tag === 'Loading' && list.request === event.request;
  switch (event.type) {
    // Another type or other words: an answer to the last query is of no use.
    case 'OPEN':
      return loading(null, null);
    case 'REFRESH':
      if (list.tag !== 'Loading') return loading(null, list.next ?? null);
      return list.again ? list : { ...list, again: true };
    case 'MORE':
      return list.tag === 'Ready' && list.next ? loading(list.next, list.next) : list;
    case 'RETRY':
      return list.tag === 'Failed' ? loading(list.before, list.next) : list;
    case 'ANSWERED':
      return isAnswer ? { tag: 'Ready', next: event.next } : list;
    case 'FAILED':
      return isAnswer ? { tag: 'Failed', before: list.before, next: list.next } : list;
    case 'CLOSED':
      return { tag: 'Idle' };
    default:
      throw new Error(`Unknown library event: ${event.type}`);
  }
}

export const itemHref = (item) => (item.thread_id ? `#/thread/${item.thread_id}` : `#/artifact/${item.id}`);

// ---- the picture of a card
function miniature(blocks) {
  const paper = el('div', 'mini');
  for (const { role, text } of blocks) {
    if (!ROLES.has(role) || !text) continue;
    if (role === 'm') {
      const [label, value = ''] = text.split('\t');
      const metric = el('div', 'mini-m');
      metric.append(el('b', '', value), el('span', '', label));
      paper.append(metric);
    } else if (role === 'tr') {
      const row = el('div', 'mini-tr');
      row.append(...text.split(' | ').slice(0, 5).map((cell) => el('span', '', cell)));
      paper.append(row);
    } else paper.append(el('div', `mini-${role}`, text));
  }
  return paper;
}

function picture(src, onFail) {
  const image = el('img', 'card-picture');
  image.alt = '';
  image.loading = 'lazy';
  image.decoding = 'async';
  image.addEventListener('error', onFail, { once: true });
  image.src = src;
  return image;
}

function createCard(item, { age, hrefOf }) {
  const node = el('a', 'card');
  const view = el('div', 'card-view');
  view.setAttribute('aria-hidden', 'true');
  view.dataset.layoutOk = 'the start of a file';
  const title = el('span', 'card-title'), dot = el('span', 'unread-dot'), meta = el('span', 'card-meta'), by = el('span', 'card-by'), when = el('span', 'card-age');
  meta.append(by, when);
  dot.setAttribute('aria-label', 'Unread');
  dot.setAttribute('role', 'img');
  const top = el('span', 'card-top');
  top.append(title, dot);
  node.append(view, top, meta);
  let shown = '', isNear = false;

  const isPage = () => item.type === 'page' && !item.view?.poster_url && Boolean(item.view?.base_url);
  const showIcon = () => { view.dataset.shows = 'icon'; view.replaceChildren(icon(...(TYPE_ICONS[item.type] || ICONS.download))); };
  /** A page is live only near the screen. It runs no scripts here. */
  function showPage() {
    const frame = el('iframe', 'card-page');
    frame.setAttribute('sandbox', '');
    frame.setAttribute('referrerpolicy', 'no-referrer');
    frame.tabIndex = -1;
    frame.src = item.view.base_url;
    view.dataset.shows = 'page';
    view.replaceChildren(frame);
  }
  function paint() {
    const poster = item.view?.poster_url;
    const plain = item.type === 'image' && item.view?.entry && item.view.total_bytes < PICTURE_LIMIT;
    if (poster || plain) {
      view.dataset.shows = 'picture';
      view.dataset.type = item.type;
      view.replaceChildren(picture(poster || item.view.base_url + item.view.entry.split('/').map(encodeURIComponent).join('/'), showIcon));
    } else if (isPage()) {
      if (isNear) showPage(); else showIcon();
    } else if (item.preview?.length) {
      view.dataset.shows = 'text';
      view.replaceChildren(miniature(item.preview));
    } else showIcon();
  }
  return {
    node,
    /** `renewed`: the links that the card uses are at their end. */
    patch(next, unread, renewed) {
      item = next;
      // The hub gives new links each hour. The content changes only with the revision.
      const sign = [item.id, item.current_rev, item.view?.poster_url?.split('?v=')[1]].join(':');
      if (sign !== shown || renewed) { shown = sign; paint(); }
      node.href = hrefOf(item);
      title.textContent = item.title;
      dot.hidden = !unread;
      by.textContent = item.author_handle || item.author || '';
      when.textContent = (by.textContent ? ' · ' : '') + age(item.updated_at);
    },
    near(value) {
      isNear = value;
      if (!isPage()) return;
      if (!isNear) showIcon();
      else if (view.dataset.shows !== 'page') showPage();
    }
  };
}

// ---- the whole view
/** Gives `parent` these children and moves as few as possible: a page in a frame loads again when it moves. */
function arrange(parent, nodes) {
  const wanted = new Set(nodes);
  for (const child of [...parent.children]) if (!wanted.has(child)) child.remove();
  nodes.forEach((node, at) => { if (parent.children[at] !== node) parent.insertBefore(node, parent.children[at] || null); });
}

/**
 * `before` requests another page. `through` refreshes the offset window and `isCurrent` guards each read.
 * `onType` is a choice of the reader. `age` gives a short time.
 * `pane` scrolls the view.
 */
export function createLibrary({ load, onType, age, pane, hrefOf = itemHref }) {
  const node = el('div', 'library');
  const bar = el('div', 'library-bar'), chips = el('div', 'library-types'), results = el('div', 'library-results'), end = el('div', 'library-end');
  chips.setAttribute('role', 'group');
  chips.setAttribute('aria-label', 'Type');
  const find = el('input', 'library-find');
  Object.assign(find, { type: 'search', placeholder: 'Filter by title or agent', maxLength: 200, autocomplete: 'off', spellcheck: false });
  find.setAttribute('aria-label', 'Filter by title or agent');
  const status = el('p', 'library-status');
  status.setAttribute('role', 'status');
  const statusText = el('span'), again = el('button', 'btn btn-secondary', 'Try again');
  again.type = 'button';
  again.addEventListener('click', () => void send('RETRY'));
  const more = el('button', 'btn btn-secondary', 'Load more artifacts');
  more.type = 'button';
  more.addEventListener('click', () => void send('MORE'));
  status.append(statusText, again, more);
  bar.append(chips, find);
  node.append(bar, results, status, end);

  let list = { tag: 'Idle' }, requests = 0;
  let boundary = null;
  let type = null, items = [], counts = {}, unread = new Set(), typing = null;
  // `linkedAt` is the time of the oldest links in the items.
  let linkedAt = 0, renewed = false, renewal = null;
  results.tabIndex = -1;
  const cards = new Map(), chipNodes = new Map();
  const nearby = new IntersectionObserver((entries) => {
    for (const { target, isIntersecting } of entries) cards.get(target.dataset.artifact)?.near(isIntersecting);
  }, { root: pane, rootMargin: '300px' });
  const last = new IntersectionObserver((entries) => { if (entries.some((entry) => entry.isIntersecting)) void send('MORE'); }, { root: pane, rootMargin: '800px' });
  // A style that changes in the callback itself makes WebKit report a loop.
  const sizes = new ResizeObserver(() => requestAnimationFrame(() => {
    const width = results.querySelector('.card-view')?.clientWidth;
    if (width) node.style.setProperty('--page-scale', String(width / PAGE_WIDTH));
  }));
  last.observe(end);
  sizes.observe(results);

  function chip(key) {
    let entry = chipNodes.get(key);
    if (!entry) {
      const button = el('button', 'library-type');
      button.type = 'button';
      const count = el('span', 'library-count');
      button.append(el('span', '', TYPE_LABELS[key] || 'All'), count);
      button.addEventListener('click', () => onType(key === 'all' ? null : key));
      chipNodes.set(key, entry = { button, count });
    }
    entry.button.setAttribute('aria-pressed', String((type || 'all') === key));
    entry.count.textContent = String(counts[key] || 0);
    return entry.button;
  }

  function cardOf(item) {
    let card = cards.get(item.id);
    if (!card) {
      cards.set(item.id, card = createCard(item, { age, hrefOf }));
      card.node.dataset.artifact = item.id;
      nearby.observe(card.node);
    }
    card.patch(item, unread.has(item.thread_id), renewed);
    return card.node;
  }

  const words = () => find.value.trim();
  function render() {
    const focused = document.activeElement, hadFocus = node.contains(focused);
    arrange(chips, ['all', ...LIBRARY_TYPES.filter((key) => counts[key] || key === type)].map(chip));
    const keep = new Set(items.map(({ id }) => id));
    for (const [id, card] of cards) if (!keep.has(id)) { nearby.unobserve(card.node); cards.delete(id); }
    const sections = groupItems(items).map(({ name, items: found }, index) => {
      const section = results.children[index] || el('section', 'library-group');
      if (!section.firstChild) section.append(el('h2', 'library-day'), el('div', 'library-grid'));
      section.firstChild.textContent = name;
      arrange(section.lastChild, found.map(cardOf));
      return section;
    });
    arrange(results, sections);
    node.setAttribute('aria-busy', String(list.tag === 'Loading'));
    const empty = words() ? `Nothing matches “${words()}”.` : EMPTY_TEXT[type] || 'No artifacts yet.';
    const says = list.tag === 'Failed' ? 'The artifacts did not load.' : list.retry ? 'Loading…' : list.tag === 'Ready' && !items.length ? empty : '';
    if (statusText.textContent !== says) statusText.textContent = says;
    again.hidden = list.tag !== 'Failed';
    more.hidden = list.tag !== 'Ready' || !list.next?.offset;
    status.hidden = !says && more.hidden;
    // A node that moves, hides or goes away loses the focus.
    const lost = !node.contains(focused) || (focused === again && again.hidden) || (focused === more && more.hidden);
    if (hadFocus && (lost || document.activeElement !== focused)) (lost ? results : focused).focus({ preventScroll: true });
  }

  /** Moves the list, and asks the hub when that starts a request. */
  async function send(event) {
    const request = requests += 1;
    list = transitionLibrary(list, { type: event, request });
    if (list.tag !== 'Loading' || list.request !== request) return;
    const { before } = list;
    const isCurrent = () => list.tag === 'Loading' && list.request === request;
    if (!items.length || list.retry || before?.offset) render();
    let changed = false;
    try {
      const answer = await load({ type, q: words(), before, through: before ? null : boundary, isCurrent });
      if (!isCurrent()) return;
      if (!Array.isArray(answer?.items) || !answer.items.every((item) => item?.id)) throw new TypeError('This page of the library has no valid items.');
      // When the links end, all items start again from the first page.
      renewed = !before && Date.now() - linkedAt >= LINK_MS;
      // Offset responses already cover the refreshed range. Only a keyset
      // cursor can keep the old suffix without changing its continuation.
      const merge = !before && !renewed && !boundary && !Object.hasOwn(answer, 'boundary');
      const kept = merge ? mergeFirstPage(items, answer.items, answer.next) : answer.items;
      const all = before ? [...items, ...answer.items.filter((item) => !cards.has(item.id))] : kept;
      if (!before && (renewed || !items.length)) startLinks();
      changed = list.again;
      // Older items that stayed keep their own place to go on from.
      list = transitionLibrary(list, { type: 'ANSWERED', request, next: before || kept.length === answer.items.length ? answer.next : list.next });
      items = all;
      boundary = answer.boundary ?? (before?.offset ? boundary : null);
      counts = answer.counts ?? {};
    } catch (error) {
      if (!isCurrent()) return;
      console.warn('Could not load the library.', error?.name);
      changed = list.again;
      list = transitionLibrary(list, { type: 'FAILED', request });
    }
    render();
    renewed = false;
    // The end can still be on screen after a short page.
    last.unobserve(end);
    if (list.tag === 'Ready' && list.next && !list.next.offset) last.observe(end);
    if (changed) void refresh();
  }
  const refresh = () => send('REFRESH');
  function startLinks() {
    linkedAt = Date.now();
    window.clearTimeout(renewal);
    // The clock can go back, but the links still end. So the timer itself says that they are old.
    renewal = window.setTimeout(() => { linkedAt = 0; void refresh(); }, LINK_MS);
  }
  function restart() {
    boundary = null;
    items = [];
    void send('OPEN');
  }
  find.addEventListener('input', () => {
    window.clearTimeout(typing);
    typing = window.setTimeout(restart, TYPING_MS);
  });
  // The first Escape empties the field. The next one goes back, as everywhere.
  find.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape' || event.isComposing || !find.value) return;
    event.preventDefault();
    event.stopPropagation();
    window.clearTimeout(typing);
    find.value = '';
    restart();
  });

  return {
    node,
    refresh,
    destroy() {
      void send('CLOSED');
      window.clearTimeout(typing);
      window.clearTimeout(renewal);
      for (const observer of [nearby, last, sizes]) observer.disconnect();
    },
    /** `opened`: the view was not on the screen, so its items can be old. */
    show(wanted, unreadThreads, opened) {
      unread = unreadThreads;
      if (wanted !== type || list.tag === 'Idle') { type = wanted; restart(); return; }
      render();
      if (opened) void refresh();
    }
  };
}

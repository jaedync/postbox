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

function createCard(item, { age }) {
  const node = el('a', 'card');
  const view = el('div', 'card-view');
  view.setAttribute('aria-hidden', 'true');
  const title = el('span', 'card-title'), dot = el('span', 'unread-dot'), meta = el('span', 'card-meta');
  dot.setAttribute('aria-label', 'Unread');
  dot.setAttribute('role', 'img');
  const top = el('span', 'card-top');
  top.append(title, dot);
  node.append(view, top, meta);
  let shown = '', page = null;

  const showIcon = () => { view.dataset.shows = 'icon'; view.replaceChildren(icon(...(TYPE_ICONS[item.type] || ICONS.download))); };
  function paint() {
    page = null;
    const poster = item.view?.poster_url;
    const plain = item.type === 'image' && item.view?.entry && item.view.total_bytes < PICTURE_LIMIT;
    if (poster || plain) {
      view.dataset.shows = 'picture';
      view.replaceChildren(picture(poster || item.view.base_url + item.view.entry.split('/').map(encodeURIComponent).join('/'), showIcon));
    } else if (item.type === 'page' && item.view?.base_url) {
      page = item.view.base_url;
      showIcon();
    } else if (item.preview?.length) {
      view.dataset.shows = 'text';
      view.replaceChildren(miniature(item.preview));
    } else showIcon();
  }
  return {
    node,
    patch(next, unread) {
      item = next;
      // The links to the files change with each answer. The content changes only with the revision.
      const sign = [item.id, item.current_rev, item.view?.poster_url?.split('?v=')[1]].join(':');
      if (sign !== shown) { shown = sign; paint(); }
      node.href = itemHref(item);
      title.textContent = item.title;
      dot.hidden = !unread;
      meta.textContent = [item.author_handle || item.author, age(item.updated_at)].filter(Boolean).join(' · ');
    },
    /** A page is live only near the screen. It runs no scripts here. */
    near(isNear) {
      if (!page) return;
      if (!isNear) return showIcon();
      if (view.firstElementChild?.tagName === 'IFRAME') return;
      const frame = el('iframe', 'card-page');
      frame.setAttribute('sandbox', '');
      frame.setAttribute('referrerpolicy', 'no-referrer');
      frame.tabIndex = -1;
      frame.src = page;
      view.dataset.shows = 'page';
      view.replaceChildren(frame);
    }
  };
}

// ---- the whole view
/** `load({type, q, before})` asks the hub. `onType` is a choice of the reader. `age` gives a short time. */
export function createLibrary({ load, onType, age }) {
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
  again.addEventListener('click', () => void ask(failed));
  status.append(statusText, again);
  bar.append(chips, find);
  node.append(bar, results, status, end);

  let type = null, items = [], counts = {}, next = null, phase = 'idle', asked = 0, failed = null, unread = new Set(), typing = null;
  const cards = new Map(), chipNodes = new Map();
  const nearby = new IntersectionObserver((entries) => {
    for (const { target, isIntersecting } of entries) cards.get(target.dataset.artifact)?.near(isIntersecting);
  }, { rootMargin: '300px' });
  const last = new IntersectionObserver((entries) => { if (entries.some((entry) => entry.isIntersecting)) void more(); }, { rootMargin: '800px' });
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
      cards.set(item.id, card = createCard(item, { age }));
      card.node.dataset.artifact = item.id;
      nearby.observe(card.node);
    }
    card.patch(item, unread.has(item.thread_id));
    return card.node;
  }

  const words = () => find.value.trim();
  function render() {
    chips.replaceChildren(...['all', ...LIBRARY_TYPES.filter((key) => counts[key] || key === type)].map(chip));
    const keep = new Set(items.map(({ id }) => id));
    for (const [id, card] of cards) if (!keep.has(id)) { nearby.unobserve(card.node); cards.delete(id); }
    const sections = groupItems(items).map(({ name, items: list }, index) => {
      const section = results.children[index] || el('section', 'library-group');
      if (!section.firstChild) section.append(el('h2', 'library-day'), el('div', 'library-grid'));
      section.firstChild.textContent = name;
      const grid = section.lastChild, nodes = list.map(cardOf);
      // Move only what changed: a page in a frame loads again when it moves.
      nodes.forEach((card, at) => { if (grid.children[at] !== card) grid.insertBefore(card, grid.children[at] || null); });
      while (grid.children.length > nodes.length) grid.lastChild.remove();
      return section;
    });
    sections.forEach((section, at) => { if (results.children[at] !== section) results.append(section); });
    while (results.children.length > sections.length) results.lastChild.remove();
    node.setAttribute('aria-busy', String(phase === 'loading'));
    const empty = words() ? `Nothing matches “${words()}”.` : EMPTY_TEXT[type] || 'No artifacts yet.';
    const says = phase === 'failed' ? 'The artifacts did not load.' : phase === 'ready' && !items.length ? empty : '';
    if (statusText.textContent !== says) statusText.textContent = says;
    again.hidden = phase !== 'failed';
    status.hidden = !says;
  }

  async function ask(before) {
    const order = asked += 1;
    phase = 'loading';
    if (!items.length) render();
    try {
      const answer = await load({ type, q: words(), before });
      if (order !== asked) return;
      const kept = !before && items.length ? mergeFirstPage(items, answer.items, answer.next) : answer.items;
      // Older items that stayed keep their own place to go on from.
      if (before || kept.length === answer.items.length) next = answer.next;
      items = before ? [...items, ...answer.items.filter((item) => !cards.has(item.id))] : kept;
      counts = answer.counts;
      phase = 'ready';
    } catch (error) {
      if (order !== asked) return;
      console.warn('Could not load the library.', error?.name);
      phase = 'failed';
      failed = before;
    }
    render();
    // The end can still be on screen after a short page.
    last.unobserve(end);
    if (phase === 'ready' && next) last.observe(end);
  }
  const more = () => (next && phase !== 'loading' ? ask(next) : null);
  const refresh = () => ask(null);
  function restart() {
    items = [];
    next = null;
    void refresh();
  }
  find.addEventListener('input', () => {
    window.clearTimeout(typing);
    typing = window.setTimeout(restart, TYPING_MS);
  });

  return {
    node,
    refresh,
    /** `opened`: the view was not on the screen, so its items can be old. */
    show(wanted, unreadThreads, opened) {
      unread = unreadThreads;
      if (wanted !== type || phase === 'idle') { type = wanted; restart(); return; }
      render();
      if (opened) void refresh();
    }
  };
}

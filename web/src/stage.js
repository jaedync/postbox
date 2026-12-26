// The stage shows an artifact made of files at full size: a page, a model, a video, a table.
// One element holds the file in the reader and in full screen, so a page keeps its state between them.

import { fileHref, formatSize } from './file-text.js';
import { holdBack } from './layers.js';
import { renderMarkdownFragment } from './renderers.js';
import { closeOverlay, openPanel } from './overlay.js';
import { ICONS, createViewer, el, icon } from './viewers.js';

const PAGE_SANDBOX = 'allow-scripts allow-forms allow-modals allow-popups allow-popups-to-escape-sandbox allow-downloads allow-pointer-lock';
const FILE_SANDBOX = 'allow-scripts allow-popups allow-popups-to-escape-sandbox allow-downloads';
const PAGE_ALLOW = 'fullscreen; autoplay; clipboard-write; picture-in-picture; accelerometer; gyroscope; xr-spatial-tracking; screen-wake-lock';

export const STAGE_ICONS = {
  full: ['M12 3.5h4.5V8', 'M16.2 3.8 11.5 8.5', 'M8 16.5H3.5V12', 'M3.8 16.2l4.7-4.7'],
  close: ['M5 5l10 10', 'M15 5 5 15'],
  tab: ['M11 3.5h5.5V9', 'M16.2 3.8 9.5 10.5', 'M14 11.5v5H3.5V6h5'],
  files: ['M2.8 5h5l1.7 2h7.7v9H2.8z']
};

export function isStageArtifact(artifact) {
  return artifact?.kind === 'files' || artifact?.kind === 'html';
}

/** F opens and closes full screen. In a text field it is a letter. */
export function isFullKey(event) {
  return event.key?.toLowerCase() === 'f' && !event.metaKey && !event.ctrlKey && !event.altKey && !event.repeat
    && !event.target?.closest?.('input, textarea, select, [contenteditable]');
}

const token = (name) => getComputedStyle(document.documentElement).getPropertyValue(name).trim();
function frameTheme() {
  return { scheme: document.documentElement.style.colorScheme === 'dark' ? 'dark' : 'light', sheet: token('--stock'), raised: token('--raised'), ink: token('--fg'), soft: token('--fg-2'), line: token('--line-strong'), accent: token('--accent-ink'), 'on-accent': token('--bg') };
}

const entryOf = (view) => view.entry || (view.viewer !== 'folder' ? view.files?.[0]?.path : null) || null;
const RENEW_EARLY_MS = 30 * 60_000;
const RENEW_AGAIN_MS = 60_000;

/** `fresh(rev)` returns the view of a revision with new links. The links of a view end after some hours. */
export function createStage(artifact, { fresh, onKey } = {}) {
  let shown = artifact;
  let view = artifact.view || {};
  const title = artifact.title || 'Artifact';
  const root = el('dialog', 'stage');
  root.setAttribute('open', '');
  root.tabIndex = -1;
  root.setAttribute('aria-label', title);
  const body = el('div', 'stage-body');
  const bar = el('div', 'stage-bar');
  const tools = el('div', 'stage-tools');
  const close = el('button', 'stage-close', icon(...STAGE_ICONS.close));
  close.type = 'button';
  close.setAttribute('aria-label', 'Close full screen');
  const offered = el('div', 'stage-offer');
  offered.setAttribute('role', 'status');
  root.append(bar, body, tools, offered, close);

  let entry = entryOf(view);
  let path = entry; let mounted = null; let frame = null; let disposed = false; let order = 0;
  const fileOf = (name) => view.files?.find((file) => file.path === name) || { path: name || 'index.html', size: view.total_bytes || 0, mime: '', viewer: view.viewer };

  // ---- the file
  function frameViewer(kind, href, file) {
    const box = el('div', 'viewer viewer-frame is-loading');
    frame = el('iframe', 'stage-frame');
    frame.setAttribute('sandbox', kind === 'page' ? PAGE_SANDBOX : FILE_SANDBOX);
    frame.setAttribute('allow', kind === 'page' ? PAGE_ALLOW : 'fullscreen');
    frame.setAttribute('referrerpolicy', 'no-referrer');
    frame.title = kind === 'page' ? title : file.path;
    if (kind === 'page') frame.src = href;
    else {
      const theme = frameTheme();
      const query = new URLSearchParams({ src: href, name: file.path.split('/').pop(), scheme: theme.scheme });
      for (const key of ['sheet', 'raised', 'ink', 'soft', 'line', 'accent', 'on-accent']) if (/^#[0-9a-f]{6}$/i.test(theme[key])) query.set(key, theme[key].slice(1));
      frame.src = `/viewer/${kind}.html?${query}`;
    }
    frame.addEventListener('load', () => box.classList.remove('is-loading'));
    box.append(frame);
    return { node: box, dispose() { frame = null; } };
  }

  // A tab can stay open longer than its links. New links come when the reader returns to the tab,
  // before a file loads, and when a file meets an ended link.
  const linksEnd = (early) => Boolean(view.expires_at) && view.expires_at * 1000 < Date.now() + early;
  async function renewLinks() {
    const { artifact_rev: rev } = shown;
    if (!fresh) return false;
    let renewed = null;
    try {
      renewed = await fresh(rev);
    } catch (err) {
      console.warn('Could not renew artifact links:', err?.status || err?.name || err);
      return false;
    }
    if (!renewed || disposed || rev !== shown.artifact_rev) return false;
    view = renewed;
    return true;
  }
  const onReturn = () => { if (!document.hidden && linksEnd(RENEW_EARLY_MS)) void renewLinks(); };
  document.addEventListener('visibilitychange', onReturn);
  let endedAt = -Infinity;
  /** Returns false when the file has to show its error: the link is new and still does not work. */
  function onEnded(at = 0) {
    if (!fresh || performance.now() - endedAt < RENEW_AGAIN_MS) return false;
    endedAt = performance.now();
    const { artifact_rev: rev } = shown;
    // A revision that came during the request already shows its own file.
    void renewLinks().then(() => { if (!disposed && rev === shown.artifact_rev) void show(path, at); });
    return true;
  }

  async function show(next, startAt = 0) {
    const turn = ++order;
    path = next;
    if (linksEnd(30_000)) {
      await renewLinks();
      if (disposed || turn !== order) return;
    }
    mounted?.dispose();
    mounted = null;
    const file = fileOf(path);
    const kind = path === null && view.viewer ? 'folder' : path === entry && view.viewer !== 'folder' ? view.viewer : file.viewer;
    const href = path === null ? '' : fileHref(view, file.path);
    if (path !== null && !href) { syncTools(); body.replaceChildren(el('p', 'viewer-note', 'This artifact has no file to show.')); return; }
    mounted = kind === 'page' || kind === 'model' || kind === 'pdf'
      ? frameViewer(kind, href, file)
      : createViewer(kind, href, file, { files: view.files || [], hrefOf: (name) => fileHref(view, name), onOpen: (name) => void show(name), poster: view.poster_url, startAt, onEnded, hasEnded: () => linksEnd(0), renderDocument: (text, from) => renderMarkdownFragment(text, 0, { ...view, entry: from }) });
    root.dataset.viewer = kind;
    body.replaceChildren(mounted.node);
    syncTools();
    syncBar();
  }
  function syncTools() {
    const shownTools = mounted?.tools || [];
    tools.replaceChildren(...shownTools);
    tools.hidden = !shownTools.length;
  }

  // ---- the row with the file name, only when there is more than one file
  const chooser = el('button', 'stage-file');
  chooser.type = 'button';
  chooser.setAttribute('aria-haspopup', 'dialog');
  function syncBar() {
    bar.hidden = (view.file_count || 0) < 2;
    if (bar.hidden) return;
    chooser.replaceChildren(icon(...STAGE_ICONS.files), el('span', 'stage-file-name', path === null ? 'All files' : path), el('span', 'stage-file-count', `${view.file_count} files`));
    if (!chooser.isConnected) bar.replaceChildren(chooser);
  }
  chooser.addEventListener('click', () => {
    const list = el('div', 'file-list');
    const row = (name, art, label, note) => {
      const item = el('button', 'file-row', icon(...art), el('span', 'file-name', label), el('span', 'file-note', note));
      item.type = 'button';
      if (name === path) item.setAttribute('aria-current', 'true');
      item.addEventListener('click', () => { closeOverlay({ restoreFocus: true }); if (name !== path) void show(name); });
      return item;
    };
    list.append(row(null, ICONS.folder, 'All files', formatSize(view.total_bytes)), ...(view.files || []).map((file) => row(file.path, ICONS[file.viewer] || ICONS.download, file.path, formatSize(file.size))));
    openPanel(chooser, list, { label: 'Files', align: 'start' });
  });

  // ---- full screen
  // Reader | Full.
  let full = null;
  function enter() {
    if (full) return;
    closeOverlay();
    root.close();
    root.showModal();
    full = { release: holdBack(() => leave()) };
    root.focus({ preventScroll: true }); // Not the button: a ring on it says nothing after a press.
  }
  function leave() {
    if (!full) return;
    const { release } = full;
    full = null;
    release();
    if (disposed) return;
    closeOverlay();
    root.close();
    root.show();
    root.dispatchEvent(new CustomEvent('stage-left'));
  }
  // A command such as the search opens above the reader, so it leaves full screen first.
  const command = (key) => { leave(); onKey?.({ key, meta: true }); };
  close.addEventListener('click', () => leave());
  root.addEventListener('cancel', (event) => { event.preventDefault(); leave(); });
  root.addEventListener('keydown', (event) => {
    if (!full) return;
    if (event.key === 'Escape' || event.key === 'BrowserBack') { event.preventDefault(); leave(); }
    else if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k') { event.preventDefault(); command(event.key); }
    else if (isFullKey(event)) { event.preventDefault(); leave(); }
    // Mail shortcuts must not act on the list behind the file.
    event.stopPropagation();
  });

  // ---- another revision
  // A page, a film or a file in full screen that the reader uses now keeps its state: the new revision
  // waits for a press. Otherwise it shows at once.
  const inUse = () => Boolean(full) || (frame !== null && document.activeElement === frame) ||
    [...body.querySelectorAll('video, audio')].some((media) => !media.paused);
  function take(next) {
    offered.replaceChildren();
    if (next.artifact_rev === shown.artifact_rev) return;
    closeOverlay(); // An open menu or file list belongs to the revision that goes away.
    const stay = path !== entry && next.view?.files?.some((file) => file.path === path);
    shown = next;
    view = next.view || {};
    entry = entryOf(view);
    void show(stay ? path : entry);
    root.dispatchEvent(new CustomEvent('stage-revision', { detail: next }));
  }
  function offer(next) {
    if (next.artifact_rev === shown.artifact_rev || !inUse()) return take(next);
    const accept = el('button', 'btn btn-secondary', `Show revision ${next.artifact_rev}`);
    accept.type = 'button';
    accept.addEventListener('click', () => { take(next); root.focus({ preventScroll: true }); });
    offered.replaceChildren(accept);
  }

  // ---- messages of our own viewers. A page of an agent can also send messages: they are ignored.
  const onMessage = (event) => {
    if (!frame || event.source !== frame.contentWindow || root.dataset.viewer === 'page' || event.data?.source !== 'postbox-viewer') return;
    if (event.data.type === 'ended') onEnded();
    if (event.data.type !== 'key') return;
    const key = String(event.data.key);
    if (event.data.meta === true) command(key);
    else if (key === 'Escape' && full) leave();
    else if (key.toLowerCase() === 'f') { if (full) leave(); else enter(); } else onKey?.({ key, meta: false });
  };
  window.addEventListener('message', onMessage);
  const themes = new MutationObserver(() => { if (root.dataset.viewer !== 'page') frame?.contentWindow?.postMessage({ source: 'postbox-stage', type: 'theme', theme: frameTheme() }, '*'); });
  themes.observe(document.documentElement, { attributes: true, attributeFilter: ['style', 'data-theme', 'data-theme-id'] });

  void show(entry);
  return {
    node: root,
    enter,
    take,
    offer,
    get rev() { return shown.artifact_rev; },
    /** True while a document shows its source, and undefined for a file that is not a document. */
    get source() { return mounted?.source; },
    set source(on) { if (mounted?.source !== undefined) { mounted.source = on; syncTools(); } },
    /** The links for the menu of the artifact. */
    links() {
      const file = path === null ? null : fileOf(path);
      const href = file && fileHref(view, file.path);
      const framed = root.dataset.viewer === 'model' || root.dataset.viewer === 'pdf';
      return {
        open: href ? (framed ? `/viewer/${root.dataset.viewer}.html?${new URLSearchParams({ src: href, name: file.path.split('/').pop() })}` : href) : null,
        download: view.base_url ? `${view.base_url}~download` : null,
        size: formatSize(view.total_bytes),
        count: view.file_count || 1
      };
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      leave();
      mounted?.dispose();
      themes.disconnect();
      document.removeEventListener('visibilitychange', onReturn);
      window.removeEventListener('message', onMessage);
    }
  };
}

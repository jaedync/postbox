// Menus and panels that float above the page. The browser top layer draws them, so no pane can clip
// them and no content moves when one opens. On a phone the same content is a sheet at the bottom.

import { leaveSurface } from './glide.js';

const GAP = 6;
const MARGIN = 8;
const SHEET_BELOW = 640;
const FOLLOW = 48; // An overlay follows its anchor this far, then it closes.

/**
 * The position of a floating box beside its anchor. It stays inside the viewport: it takes the side
 * with more room, and its height shrinks (the content scrolls) before it can leave the screen.
 */
export function placeFloating(anchor, size, viewport, { align = 'end' } = {}) {
  const width = Math.min(size.width, viewport.width - 2 * MARGIN);
  const below = viewport.height - anchor.bottom - GAP - MARGIN;
  const above = anchor.top - GAP - MARGIN;
  const down = size.height <= below || below >= above;
  const room = Math.max(0, down ? below : above);
  const height = Math.min(size.height, Math.max(room, Math.min(120, viewport.height - 2 * MARGIN)));
  const wanted = align === 'start' ? anchor.left : anchor.right - width;
  const left = Math.min(Math.max(wanted, MARGIN), viewport.width - width - MARGIN);
  const top = down ? anchor.bottom + GAP : anchor.top - GAP - height;
  return { left, top: Math.min(Math.max(top, MARGIN), viewport.height - height - MARGIN), width, maxHeight: height, side: down ? 'below' : 'above' };
}

// Closed | Open. One overlay is open at a time: opening another one closes it first.
let current = null;

export function overlayOpen() { return current !== null; }

export function closeOverlay({ restoreFocus = false } = {}) {
  if (!current) return;
  const { node, anchor, stop } = current;
  current = null;
  stop.abort();
  leaveSurface(node);
  if (anchor.isConnected) {
    anchor.setAttribute('aria-expanded', 'false');
    if (restoreFocus) anchor.focus({ preventScroll: true });
  }
}

function open(anchor, node, { align, label, role, onKey }) {
  const again = current?.anchor === anchor;
  closeOverlay({ restoreFocus: again });
  if (again) return null;
  const stop = new AbortController();
  const on = (target, type, run, options) => target.addEventListener(type, run, { signal: stop.signal, ...options });
  node.classList.add('overlay');
  node.setAttribute('role', role);
  node.setAttribute('aria-label', label);
  node.tabIndex = -1;
  if (typeof node.showPopover === 'function') node.popover = 'manual';
  // An open modal dialog makes the rest of the page inert, so the overlay must live inside it.
  (anchor.closest('dialog:modal') || document.body).append(node);
  node.showPopover?.();
  anchor.setAttribute('aria-expanded', 'true');
  current = { node, anchor, stop };
  const place = () => {
    const sheet = innerWidth < SHEET_BELOW;
    node.classList.toggle('is-sheet', sheet);
    node.removeAttribute('style');
    if (sheet) return;
    // The layout size: the opening animation scales the box that the screen shows.
    const at = placeFloating(anchor.getBoundingClientRect(), { width: node.offsetWidth + 1, height: node.scrollHeight + node.offsetHeight - node.clientHeight + 1 }, { width: innerWidth, height: innerHeight }, { align });
    Object.assign(node.style, { left: `${at.left}px`, top: `${at.top}px`, maxHeight: `${at.maxHeight}px` });
    node.dataset.side = at.side;
  };
  place();
  on(window, 'resize', place);
  // A press outside closes the overlay and does nothing else, so it cannot start a hidden control.
  on(document, 'pointerdown', (event) => {
    if (node.contains(event.target) || anchor.contains(event.target)) return;
    event.preventDefault();
    event.stopPropagation();
    closeOverlay();
    // The press may give no click at all, and a click of the next press is a new choice.
    const swallowed = new AbortController();
    const once = { capture: true, once: true, signal: swallowed.signal };
    document.addEventListener('click', (click) => { click.preventDefault(); click.stopPropagation(); }, once);
    document.addEventListener('pointerdown', () => swallowed.abort(), once);
    setTimeout(() => swallowed.abort(), 400);
  }, { capture: true });
  // A press inside a frame gives no pointer event here, only a loss of focus.
  on(window, 'blur', () => closeOverlay());
  // Only a scroll that moves the anchor counts: a list that grows elsewhere must not close a menu.
  const start = anchor.getBoundingClientRect();
  on(document, 'scroll', (event) => {
    if (!event.target.contains(anchor)) return;
    const now = anchor.getBoundingClientRect();
    if (Math.abs(now.top - start.top) + Math.abs(now.left - start.left) > FOLLOW) closeOverlay(); else place();
  }, { capture: true });
  on(node, 'keydown', (event) => {
    if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); closeOverlay({ restoreFocus: true }); return; }
    onKey?.(event);
    // Mail shortcuts must not act on the list behind an open menu.
    event.stopPropagation();
  });
  return node;
}

function menuItem(item) {
  const node = document.createElement(item.href ? 'a' : 'button');
  node.className = 'menu-item';
  if (item.danger) node.classList.add('is-danger');
  node.setAttribute('role', item.checked == null ? 'menuitem' : 'menuitemradio');
  if (item.checked != null) node.setAttribute('aria-checked', String(item.checked));
  node.tabIndex = -1;
  if (item.href) { node.href = item.href; if (item.newTab) { node.target = '_blank'; node.rel = 'noopener'; } if (item.download != null) node.download = item.download; }
  else node.type = 'button';
  if (item.icon) node.append(item.icon);
  const text = document.createElement('span');
  text.className = 'menu-label';
  text.textContent = item.label;
  node.append(text);
  if (item.note) {
    const note = document.createElement('span');
    note.className = 'menu-note';
    note.textContent = item.note;
    node.append(note);
  }
  node.addEventListener('click', () => { closeOverlay({ restoreFocus: !item.keepFocus }); item.run?.(); });
  return node;
}

/** `groups` is a list of lists of items, or DOM nodes to show between them. */
export function openMenu(anchor, groups, { label, align = 'end' }) {
  const node = document.createElement('div');
  node.className = 'menu';
  for (const group of groups) {
    if (group instanceof Node) { node.append(group); continue; }
    if (!group.length) continue;
    const box = document.createElement('div');
    box.className = 'menu-group';
    box.setAttribute('role', 'group');
    box.append(...group.map(menuItem));
    node.append(box);
  }
  const items = () => [...node.querySelectorAll('.menu-item, .menu-person')];
  const opened = open(anchor, node, {
    align, label, role: 'menu',
    onKey(event) {
      const all = items();
      const at = all.indexOf(document.activeElement);
      const to = { ArrowDown: (at + 1) % all.length, ArrowUp: (at - 1 + all.length) % all.length, Home: 0, End: all.length - 1 }[event.key];
      if (event.key === 'Tab') closeOverlay({ restoreFocus: true });
      if (to == null || !all.length) return;
      event.preventDefault();
      all[to].focus();
    }
  });
  (items().find((item) => item.getAttribute('aria-checked') === 'true') || items()[0])?.focus({ preventScroll: true });
  return opened;
}

/** A panel holds any content: people, a list of files, a short form. */
export function openPanel(anchor, content, { label, align = 'end' }) {
  const node = document.createElement('div');
  node.className = 'panel';
  node.append(content);
  const opened = open(anchor, node, { align, label, role: 'dialog' });
  opened?.focus({ preventScroll: true });
  return opened;
}

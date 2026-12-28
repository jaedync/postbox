// Movement that follows a choice of the reader. The layout is final at once, and only a transform
// runs on top of it. Text, focus and scroll never wait for an animation.
import { prefersReducedMotion } from './motion.js';

const MOVE_MS = 320;
const SCREEN_MS = 260;
const LEAVE_MS = 120;
const RAPID_MS = 160; // A held arrow key moves the selection at once.
const FAR = 640; // A longer way is a new place, not a movement.

// Each group has one chosen control. Its plate moves from the old one to the new one.
const PLATES = [
  '.thread-row.is-selected > .thread-row-top-wrap',
  '.mail-filter-bar .mail-filter-pill.is-active',
  '.sidebar :is(.nav-item, .mail-filter-pill).is-active',
];

/** The way from the old box to the new one, or null when nothing should move. */
export function wayBetween(from, to) {
  if (!from?.width || !to?.width || !from.height || !to.height) return null;
  const x = from.left - to.left;
  const y = from.top - to.top;
  if (Math.hypot(x, y) < 1 || Math.hypot(x, y) > FAR) return null;
  return { x, y, scaleX: from.width / to.width, scaleY: from.height / to.height };
}

const easing = (name) => getComputedStyle(document.documentElement).getPropertyValue(name).trim() || 'ease-out';
const canMove = (el) => typeof el?.animate === 'function' && !prefersReducedMotion();

let lastPlateMove = -Infinity;

/** Call it before a render that can move a selection. Call the result after the render. */
export function trackPlates() {
  if (prefersReducedMotion()) return () => {};
  const before = PLATES.map((selector) => {
    const el = document.querySelector(selector);
    return { selector, el, box: el?.getBoundingClientRect() };
  });
  return () => {
    const moves = before.flatMap(({ selector, el, box }) => {
      const next = el && document.querySelector(selector);
      if (!next || next === el) return [];
      const way = wayBetween(box, next.getBoundingClientRect());
      return way ? [{ next, way }] : [];
    });
    if (!moves.length) return;
    const now = performance.now();
    const rapid = now - lastPlateMove < RAPID_MS;
    lastPlateMove = now;
    if (!rapid) for (const { next, way } of moves) movePlate(next, way);
  };
}

function movePlate(el, { x, y, scaleX, scaleY }) {
  if (!canMove(el)) return;
  el.classList.add('is-gliding');
  const move = el.animate(
    [{ transform: `translate(${x}px, ${y}px) scale(${scaleX}, ${scaleY})` }, { transform: 'none' }],
    { duration: MOVE_MS, easing: easing('--spring'), pseudoElement: '::before' },
  );
  const rest = () => {
    // The control draws its own plate again. Its color must not fade in a second time.
    el.style.transition = 'none';
    el.classList.remove('is-gliding');
    void el.offsetWidth;
    el.style.transition = '';
  };
  move.finished.then(rest, rest);
}

/** Remembers where the rows on the screen are. The result moves the rows that stay to their new places. */
export function trackRows(rows, pane) {
  if (prefersReducedMotion()) return () => {};
  const view = pane.getBoundingClientRect();
  const before = [];
  for (const row of rows) {
    const box = row.getBoundingClientRect();
    if (box.top >= view.bottom) break;
    if (box.bottom > view.top) before.push({ row, box });
  }
  return () => {
    const spring = easing('--spring');
    const moves = before.filter(({ row }) => row.isConnected)
      .map(({ row, box }) => ({ row, way: wayBetween(box, row.getBoundingClientRect()) }))
      .filter(({ way }) => way);
    for (const { row, way } of moves) {
      row.animate([{ transform: `translateY(${way.y}px)` }, { transform: 'none' }], { duration: MOVE_MS, easing: spring });
    }
  };
}

/** On a phone the reader comes from the right, and the list comes back from the left. */
export function enterScreen(el, direction) {
  if (!canMove(el)) return;
  el.animate(
    [{ transform: `translateX(${direction === 'forward' ? 32 : -20}px)`, opacity: 0.2 }, { transform: 'none', opacity: 1 }],
    { duration: SCREEN_MS, easing: easing('--settle') },
  );
}

/** Takes a floating surface off the page after a short exit. It is out of reach from the first moment. */
export function leaveSurface(node) {
  if (!canMove(node) || !node.isConnected) return node.remove();
  node.inert = true;
  node.removeAttribute('role');
  node.setAttribute('aria-hidden', 'true');
  node.classList.add('is-leaving');
  const sheet = node.classList.contains('is-sheet');
  const exit = node.animate([{}, sheet ? { transform: 'translateY(100%)' } : { opacity: 0 }], {
    duration: sheet ? LEAVE_MS * 1.6 : LEAVE_MS, easing: sheet ? 'cubic-bezier(0.4, 0, 1, 1)' : 'linear', fill: 'forwards',
  });
  const gone = () => node.remove();
  exit.finished.then(gone, gone);
}

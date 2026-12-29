// Movement that follows a choice of the reader. The change is complete at once, and only a short
// transform runs on top of it. A command, text, focus and scroll never wait for an animation.
import { prefersReducedMotion } from './motion.js';

/** The time budget of each movement. A longer one makes a fast page feel slow. */
export const MOTION_MS = Object.freeze({ rows: 110, screen: 120, leave: 80, sheet: 110 });
const EASING = 'cubic-bezier(0.22, 1, 0.36, 1)'; // As --settle, without a read of the computed style.
const FAR = 640; // A longer way is a new place, not a movement.

/** How far a row moved up or down, or 0 when nothing should move. */
export function shiftBetween(from, to) {
  if (!from?.height || !to?.height) return 0;
  const shift = from.top - to.top;
  return Math.abs(shift) < 1 || Math.abs(shift) > FAR ? 0 : shift;
}

const canMove = (el) => typeof el?.animate === 'function' && !prefersReducedMotion();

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
    // Read every box before the first animation starts, so the page is laid out one time.
    const moves = before.filter(({ row }) => row.isConnected)
      .map(({ row, box }) => ({ row, shift: shiftBetween(box, row.getBoundingClientRect()) }))
      .filter(({ shift }) => shift);
    for (const { row, shift } of moves) {
      row.animate([{ transform: `translateY(${shift}px)` }, { transform: 'none' }], { duration: MOTION_MS.rows, easing: EASING });
    }
  };
}

/** On a phone the reader comes from the right, and the list comes back from the left. */
export function enterScreen(el, direction) {
  if (!canMove(el)) return;
  el.animate(
    [{ transform: `translateX(${direction === 'forward' ? 16 : -12}px)`, opacity: 0.5 }, { transform: 'none', opacity: 1 }],
    { duration: MOTION_MS.screen, easing: EASING },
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
    duration: sheet ? MOTION_MS.sheet : MOTION_MS.leave, easing: sheet ? 'cubic-bezier(0.4, 0, 1, 1)' : 'linear', fill: 'forwards',
  });
  const gone = () => node.remove();
  exit.finished.then(gone, gone);
}

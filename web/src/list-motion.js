// The movement of a list of cards. A card that goes fades in its place, and the others glide to where they stand next.
import { prefersReducedMotion } from './motion.js';

const LEAVE_MS = 200;
const GLIDE_MS = 460;
const ENTER_MS = 220;
const ENTER_AFTER_MS = 160; // The others make room first.
const STEP_MS = 22;
const EDGE = 12;
const GLIDE = 'glide';

/** The curve of a spring that settles with almost no overshoot, for `linear()`. */
export function springCurve(damping = 0.9, points = 28) {
  const speed = 6.6 / damping;
  const swing = speed * Math.sqrt(1 - damping ** 2);
  const at = (time) => 1 - Math.exp(-damping * speed * time) * (Math.cos(swing * time) + ((damping * speed) / swing) * Math.sin(swing * time));
  return Array.from({ length: points }, (_, n) => (n === points - 1 ? 1 : Number(at(n / (points - 1)).toFixed(4))));
}

let easing = null;
function springEasing() {
  const curve = `linear(${springCurve().join(', ')})`;
  return (easing ??= globalThis.CSS?.supports?.('animation-timing-function', curve) ? curve : 'cubic-bezier(0.22, 1, 0.36, 1)');
}

/** The cards that go lie behind the list, in a layer that ends where the list ends. */
function leave(flow, frame, gone) {
  const layer = document.createElement('div');
  layer.className = 'leaving';
  layer.setAttribute('aria-hidden', 'true');
  layer.inert = true;
  Object.assign(layer.style, { top: flow.offsetTop + 'px', left: flow.offsetLeft + 'px', width: frame.width + 'px', height: frame.height + 'px' });
  const moves = gone.map(({ node, rect }) => {
    const style = node.getAttribute('style') ?? '';
    Object.assign(node.style, { position: 'absolute', margin: '0', top: rect.top - frame.top + 'px', left: rect.left - frame.left + 'px', width: rect.width + 'px', height: rect.height + 'px' });
    layer.append(node);
    const move = node.animate([{ opacity: 1, transform: 'none' }, { opacity: 0, transform: 'translateY(-18px) scale(0.965)' }], { duration: LEAVE_MS, easing: 'cubic-bezier(0.3, 0, 0.8, 0.4)', fill: 'forwards' });
    return { move, reset: () => { move.cancel(); node.setAttribute('style', style); } };
  });
  flow.before(layer);
  // A hidden tab can cancel an animation, and the layer must go in each case.
  // The page keeps the node of the painting and shows it again, so nothing of the way out stays on a node.
  void Promise.allSettled(moves.map(({ move }) => move.finished)).then(() => { layer.remove(); for (const { reset } of moves) reset(); });
}

/**
 * Runs `change`, which puts other rows in `list`, and shows the way between the two. Each row has a `data-key`.
 * `hold` is a row that must keep its place on the screen, because the reader works in it.
 */
export function moveRows(flow, list, change, { hold = null } = {}) {
  const frame = flow.getBoundingClientRect();
  const isNear = (rect) => rect.bottom > frame.top - frame.height && rect.top < frame.bottom + frame.height;
  const before = new Map([...list.children].map((node) => [node.dataset.key, { node, rect: node.getBoundingClientRect() }]));
  // A glide that still runs goes on from where the row is now.
  for (const { node } of before.values()) for (const move of node.getAnimations()) if (move.id === GLIDE) move.cancel();
  change();
  const now = new Set([...list.children].map((node) => node.dataset.key));
  const gone = [...before].filter(([key]) => !now.has(key)).map(([, row]) => row).filter(({ rect }) => rect.bottom > frame.top && rect.top < frame.bottom);
  const topOf = (node) => node.getBoundingClientRect().top;
  const held = hold && [...list.children].find((node) => node.dataset.key === hold);
  if (held) flow.scrollTop += topOf(held) - before.get(hold).rect.top;
  else if (gone.length && gone[0].rect.top < frame.top) {
    // The reader was at the end of a long card. The card after it starts at the top.
    const next = [...list.children].find((node) => before.get(node.dataset.key)?.rect.top > gone[0].rect.top);
    if (next) flow.scrollTop += topOf(next) - frame.top - EDGE;
  }
  const comes = [...now].some((key) => !before.has(key));
  // A card that only gets its content takes its place at once: a glide would show one card over the other.
  if (prefersReducedMotion() || !(gone.length || comes)) return;
  if (gone.length) leave(flow, frame, gone);
  let step = 0;
  for (const node of list.children) {
    const rect = node.getBoundingClientRect();
    const old = before.get(node.dataset.key)?.rect;
    if (!old) {
      if (isNear(rect)) node.animate([{ opacity: 0, transform: 'translateY(10px)' }, { opacity: 1, transform: 'none' }], { id: GLIDE, duration: ENTER_MS, delay: before.size ? ENTER_AFTER_MS : 0, fill: 'backwards', easing: 'ease-out' });
      continue;
    }
    const way = Math.max(-frame.height, Math.min(frame.height, old.top - rect.top));
    if (Math.abs(way) < 1 || !(isNear(rect) || isNear(old))) continue;
    node.animate([{ transform: `translateY(${way}px)` }, { transform: 'none' }], { id: GLIDE, duration: GLIDE_MS, delay: gone.length ? STEP_MS * Math.min(step++, 6) : 0, fill: 'backwards', easing: springEasing() });
  }
}

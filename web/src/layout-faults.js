// Finds what a reader sees as a broken layout: text that a box cuts, things that lie on each other, a control outside
// the screen, and a row that does not line up. The page looks at itself when it is quiet and tells the hub. A report
// holds the classes and the rectangles, and no text. `data-layout-ok="<reason>"` leaves an element and its content out.
import { reportLayout } from './client-errors.js';

const SKIP = 'script, style, template, noscript, iframe, [hidden], [inert], [data-layout-ok]';
const CONTROL = 'button, a[href], input, textarea, select, summary, [role="button"], [role="tab"], [role="option"], [role="menuitem"], [role="menuitemradio"]';
const PICTURE = 'svg, img, video, canvas';
/** These scroll to the side on purpose: code, and a table that the keyboard can scroll. */
const SIDE = 'pre, [role="region"][tabindex]';
const MAX_NODES = 3000;
const SLACK = 2;
const TOUCH = 3; // Two things lie on each other when they share more than this in both directions.
const LEVEL = 3; // The middles of a row can be this far apart: the middle of a text is not the middle of its letters.
/** Letters fill this part of the font size, on both sides of the middle of their line. */
const LETTERS = 0.36;

const SETTLED_MS = 1500;
const AGAIN_MS = 1000;
const REST_MS = 5000;

const boxOf = ({ left, top, right, bottom }) => ({ left, top, right, bottom });
const meet = (a, b) => ({ left: Math.max(a.left, b.left), top: Math.max(a.top, b.top), right: Math.min(a.right, b.right), bottom: Math.min(a.bottom, b.bottom) });
const join = (a, b) => ({ left: Math.min(a.left, b.left), top: Math.min(a.top, b.top), right: Math.max(a.right, b.right), bottom: Math.max(a.bottom, b.bottom) });
const wide = (box) => box.right - box.left;
const high = (box) => box.bottom - box.top;
const middle = (box) => (box.top + box.bottom) / 2;
const isClear = (color) => color === 'transparent' || /[,/]\s*0\)$/.test(color);
const scrolls = (value) => value === 'auto' || value === 'scroll';

/** The place of an element in the page: the tags, the classes and the roles of the last levels. */
export function pathOf(node) {
  const parts = [];
  for (let at = node; at?.parentElement && parts.length < 4; at = at.parentElement) {
    const names = [...at.classList].filter((name) => /^[a-z][a-z-]{1,30}$/.test(name) && !name.startsWith('language-')).slice(0, 3);
    const role = at.getAttribute('role');
    parts.unshift(at.localName + (names.length ? '.' + names.join('.') : '') + (role ? `[${role.replace(/[^a-z]/g, '')}]` : ''));
    if (at.id && names.length) break;
  }
  return parts.join(' > ');
}

/** The lines of the texts that stand directly in an element, each as high as its letters. */
function linesOf(node, style) {
  const half = parseFloat(style.fontSize) * LETTERS;
  const lines = [];
  for (const text of node.childNodes) {
    if (text.nodeType !== 3 || !text.data.trim()) continue;
    const range = node.ownerDocument.createRange();
    range.selectNodeContents(text);
    for (const rect of range.getClientRects()) if (rect.width > 1) lines.push({ left: rect.left, right: rect.right, top: middle(rect) - half, bottom: middle(rect) + half });
  }
  return lines;
}

const isPainted = (style) => !isClear(style.backgroundColor) || style.backgroundImage !== 'none' || style.boxShadow !== 'none' ||
  ['Top', 'Right', 'Bottom', 'Left'].some((side) => parseFloat(style[`border${side}Width`]) > 0 && style[`border${side}Style`] !== 'none' && !isClear(style[`border${side}Color`]));

/** How far the reader is from an edge of the device that has a notch or a bar. */
function safeEdges(doc) {
  const probe = doc.createElement('div');
  probe.style.cssText = 'position:fixed;visibility:hidden;pointer-events:none;padding:env(safe-area-inset-top) 0 env(safe-area-inset-bottom)';
  doc.body.append(probe);
  const { paddingTop, paddingBottom } = doc.defaultView.getComputedStyle(probe);
  const edges = { top: parseFloat(paddingTop) || 0, bottom: parseFloat(paddingBottom) || 0 };
  probe.remove();
  return edges;
}

/**
 * Each fault: { kind, node, other?, box, by }. `box` is the part that the reader sees wrong, and `by` is what it meets.
 * Kinds: sideways (a page scrolls to the side), cut, overlap, outside, safe-area, uneven.
 */
export function layoutFaults(doc = document) {
  const view = doc.defaultView;
  const screen = { left: 0, top: 0, right: doc.documentElement.clientWidth, bottom: view.innerHeight };
  const edges = safeEdges(doc);
  const faults = [];
  const items = [];
  let count = 0;
  const add = (kind, node, box, by, other = null) => faults.push({ kind, node, other, box, by });

  /** What a reader sees of a control: its own box when it has a color or a line, and else its text and its icon. */
  function walk(node, around) {
    if (count++ > MAX_NODES || node.matches(SKIP)) return null;
    const style = view.getComputedStyle(node);
    if (style.display === 'none' || Number(style.opacity) < 0.05) return null;
    const rect = boxOf(node.getBoundingClientRect());
    const flat = style.display === 'contents';
    if (!flat && (wide(rect) <= 1 || high(rect) <= 1) && style.overflowX !== 'visible') return null; // Only for a screen reader, or folded.
    const isFree = style.position === 'fixed' || node.matches('dialog, [popover]');
    const isAbove = style.position === 'sticky' || (style.position !== 'static' && Number(style.zIndex) > 0);
    const here = isFree ? { seen: screen, clips: [], free: { x: false, y: false }, layer: node } : isAbove ? { ...around, layer: node } : around;
    if (node.matches(PICTURE)) return rect;
    const isControl = node.matches(CONTROL);
    const hidden = style.visibility !== 'visible';
    const faded = style.maskImage && style.maskImage !== 'none';
    const inside = { ...here };
    if (!flat && node !== doc.body) {
      const x = style.overflowX, y = style.overflowY;
      const frame = { left: rect.left + node.clientLeft, top: rect.top + node.clientTop, right: rect.left + node.clientLeft + node.clientWidth, bottom: rect.top + node.clientTop + node.clientHeight };
      const free = { x: scrolls(x) && node.scrollWidth > node.clientWidth + 1, y: scrolls(y) && node.scrollHeight > node.clientHeight + 1 };
      if (free.x && scrolls(y) && (free.y || node.clientHeight > high(screen) / 2) && !node.matches(SIDE)) add('sideways', node, { ...frame, right: frame.left + node.scrollWidth }, frame);
      if (x !== 'visible' || y !== 'visible') {
        // What scrolls away in a direction is not cut in that direction, also not by the boxes around.
        const kept = here.clips.map((clip) => ({ ...clip, x: clip.x && !free.x, y: clip.y && !free.y, isPast: clip.isPast || free.y }));
        const clip = { node, box: frame, x: !scrolls(x) && x !== 'visible' && style.textOverflow !== 'ellipsis' && !faded, y: !scrolls(y) && y !== 'visible' && !(Number(style.webkitLineClamp) > 0) && !faded, isPast: free.y };
        Object.assign(inside, { seen: meet(here.seen, frame), clips: [...kept, clip], free: { x: here.free.x || free.x, y: here.free.y || free.y } });
      }
    }
    if (!flat && !isControl && (rect.bottom < here.seen.top || rect.top > here.seen.bottom) && inside.free.y) {
      // Not in view. What scrolled away still belongs to its row, and what a box folds does not.
      const by = here.clips.findLast(({ box }) => rect.bottom < box.top || rect.top > box.bottom);
      return !by || by.isPast ? rect : null;
    }

    const lines = [];
    for (const line of hidden ? [] : linesOf(node, style)) {
      let rest = line; // What the boxes from the inside to the outside leave of the text.
      for (const clip of inside.clips.toReversed()) {
        const part = meet(rest, clip.box);
        const isGone = wide(part) <= 0 || high(part) <= 0; // Folded or moved away on purpose.
        const { box, x, y, isPast } = clip;
        if (isPast && wide(part) > 0 && high(part) <= 0) { // It scrolled out of view, and its row still has it.
          rest = { ...rest, left: part.left, right: part.right };
          continue;
        }
        if (!isGone && ((x && (rest.left < box.left - SLACK || rest.right > box.right + SLACK)) || (y && (rest.top < box.top - SLACK || rest.bottom > box.bottom + SLACK)))) add('cut', node, line, box, clip.node);
        else if (!isGone) { rest = part; continue; }
        rest = null;
        break;
      }
      // The full height, because a row is level also when it is half out of view.
      if (rest) lines.push({ ...line, left: rest.left, right: rest.right });
    }
    let ink = lines.reduce((all, line) => (all ? join(all, line) : line), null);
    const parts = [];
    for (const child of node.children) {
      const seen = walk(child, inside);
      if (!seen) continue;
      parts.push({ child, ink: seen });
      ink = ink ? join(ink, seen) : seen;
    }
    const own = inside.clips.at(-1);
    const isScroller = own?.node === node && own.isPast; // Its text is longer than the part that a reader sees.
    if (!hidden && node.matches('input, textarea, select') || isPainted(style) || (ink && isScroller)) ink = rect;
    if (hidden) return ink;
    const shown = lines.map((line) => meet(line, inside.seen)).filter((line) => wide(line) > 0 && high(line) > 0);
    if (isControl && ink) {
      const part = meet(ink, here.seen);
      if (!here.free.x && (ink.left < screen.left - SLACK || ink.right > screen.right + SLACK) || !here.free.y && (ink.top < screen.top - SLACK || ink.bottom > screen.bottom + SLACK)) add('outside', node, ink, screen);
      else if (!here.free.y && (ink.top < edges.top - SLACK || ink.bottom > screen.bottom - edges.bottom + SLACK)) add('safe-area', node, ink, { ...screen, top: edges.top, bottom: screen.bottom - edges.bottom });
      if (wide(part) > 0 && high(part) > 0) items.push({ node, layer: here.layer, boxes: [part] });
    } else if (shown.length) items.push({ node, layer: here.layer, boxes: shown });
    if (/flex/.test(style.display) && /^row/.test(style.flexDirection) && style.alignItems === 'center') level(node, parts);
    return ink;
  }

  /** The things of a row have their middles on one line. */
  function level(row, parts) {
    const isBeside = (a, b) => a !== b && Math.min(a.ink.bottom, b.ink.bottom) - Math.max(a.ink.top, b.ink.top) >= Math.min(high(a.ink), high(b.ink)) / 3; // And not on another line of the row.
    const isOff = (a, b) => Math.abs(middle(a.ink) - middle(b.ink)) > LEVEL;
    const odd = parts.filter((part) => {
      const beside = parts.filter((other) => isBeside(part, other));
      return beside.length && beside.filter((other) => isOff(part, other)).length > (beside.length - 1) / 2;
    });
    // Of two things that do not agree, only the last one goes into the report.
    for (const part of odd.length === parts.length ? odd.slice(-1) : odd) {
      const other = parts.find((one) => isBeside(part, one) && isOff(part, one));
      add('uneven', part.child, part.ink, other.ink, other.child);
    }
  }

  walk(doc.body, { layer: doc.body, seen: screen, clips: [], free: { x: false, y: doc.scrollingElement.scrollHeight > screen.bottom + 1 } });
  if (doc.scrollingElement.scrollWidth > screen.right + 1) add('sideways', doc.body, { ...screen, right: doc.scrollingElement.scrollWidth }, screen);

  const all = items.flatMap(({ node, layer, boxes }) => boxes.map((box) => ({ node, layer, box }))).sort((a, b) => a.box.top - b.box.top);
  for (const [n, a] of all.entries()) {
    for (let next = n + 1; next < all.length && all[next].box.top < a.box.bottom - TOUCH; next++) {
      const b = all[next];
      const part = meet(a.box, b.box);
      if (a.layer !== b.layer || wide(part) <= TOUCH || high(part) <= TOUCH || a.node.contains(b.node) || b.node.contains(a.node)) continue;
      add('overlap', b.node, b.box, a.box, a.node);
    }
  }
  return faults;
}

const text = ({ left, top, right, bottom }) => [left, top, right - left, bottom - top].map(Math.round).join(' ');

/** What a report says: the view, the place in the page and the rectangles (left, top, width, height). */
export function describeFault({ kind, node, other, box, by }, doc = document) {
  const { innerWidth, innerHeight } = doc.defaultView;
  return {
    kind,
    path: pathOf(node) + (other ? ' | ' + pathOf(other) : ''),
    detail: `box ${text(box)}; by ${text(by)}; screen ${innerWidth} ${innerHeight}; text ${doc.defaultView.getComputedStyle(doc.documentElement).fontSize}`,
  };
}

const isMoving = (doc) => (doc.getAnimations?.() ?? []).some((move) => move.playState === 'running' && Number.isFinite(move.effect?.getComputedTiming().endTime));

/**
 * Looks at the page when nothing changed for a moment. A fault counts when a second look finds it again, and each one
 * goes to the hub once for a view and a width. `viewOf` names the view, without a name of the reader.
 */
export function watchLayout({ viewOf, report = reportLayout, env = globalThis }) {
  const { document: doc } = env;
  const found = new Map(); // key -> Once | Told
  let timer = null;
  let last = 0;
  function look() {
    timer = null;
    if (doc.hidden) return; // The next change or visit starts a new look.
    if (isMoving(doc)) { settle(); return; }
    last = Date.now();
    const width = env.innerWidth;
    const now = new Map(layoutFaults(doc).map((fault) => { const told = describeFault(fault, doc); return [[viewOf(), width, told.kind, told.path].join(' '), told]; }));
    for (const [key, state] of found) if (state === 'Once' && !now.has(key)) found.delete(key);
    let isNew = false;
    for (const [key, told] of now) {
      const state = found.get(key);
      if (state === 'Told') continue;
      found.set(key, state ? 'Told' : 'Once');
      if (state) void report({ ...told, view: viewOf() }, env); else isNew = true;
    }
    observer.takeRecords(); // The look puts its own probe in the page, and that is no change.
    if (isNew) settle(AGAIN_MS);
  }
  function settle(wait = Math.max(SETTLED_MS, last + REST_MS - Date.now())) {
    clearTimeout(timer);
    timer = setTimeout(look, wait);
  }
  const change = () => settle();
  const observer = new env.MutationObserver(change);
  observer.observe(doc.body, { subtree: true, childList: true, characterData: true, attributes: true, attributeFilter: ['class', 'style', 'hidden', 'open'] });
  env.addEventListener('resize', change);
  env.addEventListener('scroll', change, { capture: true, passive: true });
  doc.addEventListener('visibilitychange', change);
  void doc.fonts?.ready.then(change);
  settle();
}

// The hub orders messages by time and insertion. Reverse both parts together,
// without changing the array used for receipts, replay or latest-message cursors.
export function newestFirst(rows) {
  return [...rows].sort((a,b) => a.at - b.at).reverse();
}

export function arrivals(previous, current) {
  if (previous === null) return [];
  const known = new Set(previous);
  const boundary = current.findIndex(key => known.has(key));
  return boundary < 0 ? current : current.slice(0, boundary);
}

export function nextReading(state, following, count = 0) {
  if (following) return { tag: 'Following' };
  const before = state.tag === 'Reading' ? state.count : 0;
  return { tag: 'Reading', count: before + count };
}

const post = ':scope > article[data-timeline-key]';
const streamSelector = '.agent-forum-stream, #forum-stream, .agents-feed-wrap .exchange-stream';
const bodySelector = '.forum-post-body, .agent-forum-post-body, .exchange-body';
const editorSelector = '.agent-forum-input, #reply-text';
const readings = new WeakMap();

function atLatest(stream, pane) {
  // Ignore subpixel rounding at the top of a kinetic scroll.
  return stream.getBoundingClientRect().top >= pane.getBoundingClientRect().top - 2;
}

function visibleAnchor(stream, pane) {
  const frame = pane.getBoundingClientRect();
  const editor = pane.querySelector(editorSelector);
  const visible = node => {
    const r = node.getBoundingClientRect();
    return r.bottom > frame.top && r.top < frame.bottom;
  };
  if (editor && visible(editor) && editor === document.activeElement) return editor;
  if (atLatest(stream, pane)) return null;
  // Measure the text, not the group heading. A new post from the same writer
  // moves the name to the new group head without moving the reader's text.
  for (const item of stream.children) {
    if (!item.hidden && visible(item)) return item.querySelector(bodySelector) || item;
  }
  return editor && visible(editor) ? editor : null;
}

export function captureReading(pane) {
  const stream = pane.querySelector(streamSelector);
  if (!stream || pane.hidden) return null;
  const anchor = visibleAnchor(stream, pane);
  return {
    stream, anchor, y: anchor?.getBoundingClientRect().top,
    key: anchor?.closest('[data-timeline-key]')?.dataset.timelineKey,
    following: !anchor && atLatest(stream, pane),
    previous: stream.dataset.loading === 'true' ? null :
      Array.from(stream.querySelectorAll(post), item => item.dataset.timelineKey),
  };
}

function restoreAnchor(pane, before) {
  let node = before.anchor;
  if (!node) return;
  if (!node.isConnected && before.key) {
    const replacement = Array.from(before.stream.children).find(el => el.dataset.timelineKey === before.key);
    node = replacement?.querySelector(bodySelector) || replacement;
  }
  if (node?.isConnected) pane.scrollTop += node.getBoundingClientRect().top - before.y;
}

function showPending(pane, stream, state) {
  readings.set(stream, state);
  const bar = document.querySelector('.topbar-left');
  let slot = bar.querySelector('.post-catchup');
  if (!state.count) {
    slot?.remove();
    return;
  }
  if (!slot) {
    slot = document.createElement('div');
    slot.className = 'post-catchup';
    slot.setAttribute('aria-live', 'polite');
    const jump = document.createElement('button');
    jump.className = 'btn btn-primary new-posts';
    jump.type = 'button';
    jump.addEventListener('click', () => {
      pane.scrollTop += stream.getBoundingClientRect().top - pane.getBoundingClientRect().top - 12;
      stream.tabIndex = -1;
      stream.focus({ preventScroll: true });
      showPending(pane, stream, nextReading(state, true));
    });
    slot.append(jump);
    bar.append(slot);
  }
  const text = state.count === 1 ? '1 new post' : state.count + ' new posts';
  if (slot.firstChild.textContent !== text) slot.firstChild.textContent = text;
}

export function resumeAtLatest(pane) {
  const stream = pane.querySelector(streamSelector);
  if (!stream || !readings.get(stream)?.count || !atLatest(stream, pane)) return false;
  showPending(pane, stream, nextReading(readings.get(stream), true));
  return true;
}

export function readingHistory(stream) {
  return Boolean(readings.get(stream)?.count);
}

export function finishReading(pane, before) {
  if (!before || !before.stream.isConnected || pane.hidden) {
    document.querySelector('.post-catchup')?.remove();
    return;
  }
  const {stream, following, previous} = before;
  const nodes = [...stream.querySelectorAll(post)];
  const added = arrivals(previous, nodes.map(n => n.dataset.timelineKey));
  const state = nextReading(readings.get(stream) || {tag:'Following'}, following, added.length);
  showPending(pane, stream, state);
  restoreAnchor(pane, before);
  if (!following || !added.length || matchMedia('(prefers-reduced-motion: reduce)').matches) return;
  // Only animate the visible edge of a burst. Replacing a reaction is not a new post.
  const bottom = pane.getBoundingClientRect().bottom;
  for (const node of nodes.slice(0, Math.min(3, added.length))) {
    if (node.getBoundingClientRect().top >= bottom) break;
    node.classList.add('post-arrived');
    node.addEventListener('animationend', () => node.classList.remove('post-arrived'), {once:true});
  }
}

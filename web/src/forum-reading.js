// The topic list and activity feed use the reverse of conversation order.
export function newestFirst(rows) {
  return [...rows].sort(byTime).reverse();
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

export function byTime(a, b) {
  return a.at - b.at || (a.ordinal ?? 0) - (b.ordinal ?? 0);
}

const streams = '.agent-forum-stream, #forum-stream, .agents-feed-wrap .exchange-stream';
const readings = new WeakMap();
const isFeed = stream => Boolean(stream.closest('.agents-feed-wrap'));
const scroller = (pane, stream) => isFeed(stream) ? pane : stream;
const atLatest = (pane, stream) => isFeed(stream)
  ? stream.getBoundingClientRect().top >= pane.getBoundingClientRect().top - 2
  : stream.scrollHeight - stream.clientHeight - stream.scrollTop <= 2;

function latestFirst(stream) {
  const nodes = Array.from(stream.querySelectorAll(':scope > article[data-timeline-key]'));
  return isFeed(stream) ? nodes : nodes.reverse();
}

function showLatest(pane, stream) {
  if (isFeed(stream)) {
    pane.scrollTop += stream.getBoundingClientRect().top - pane.getBoundingClientRect().top - 12;
  } else {
    stream.scrollTop = stream.scrollHeight;
  }
}

export function captureReading(pane, holdPost = false) {
  const stream = pane.querySelector(streams);
  if (!stream || pane.hidden) return null;
  const frame = scroller(pane, stream);
  const following = !holdPost && atLatest(pane, stream);
  const top = frame.getBoundingClientRect().top;
  let anchor = null;
  if (!following) {
    for (const item of stream.children) {
      if (!item.hidden && item.getBoundingClientRect().bottom > top) {
        anchor = item.querySelector('.forum-post-body, .agent-forum-post-body, .exchange-body') || item;
        break;
      }
    }
  }
  return {stream, frame, following, anchor,
    y: anchor?.getBoundingClientRect().top,
    key: anchor?.closest('[data-timeline-key]')?.dataset.timelineKey,
    previous: stream.dataset.loading === 'true' ? null : latestFirst(stream).map(n => n.dataset.timelineKey),
  };
}

function restoreAnchor(before) {
  let node = before.anchor;
  if (!node) return;
  if (!node.isConnected && before.key) {
    const replacement = Array.from(before.stream.children).find(el => el.dataset.timelineKey === before.key);
    node = replacement?.querySelector('.forum-post-body, .agent-forum-post-body, .exchange-body') || replacement;
  }
  if (node?.isConnected) before.frame.scrollTop += node.getBoundingClientRect().top - before.y;
}

function showPending(pane, stream, state, onJump) {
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
    jump.dataset.direction = isFeed(stream) ? 'up' : 'down';
    jump.addEventListener('click', () => {
      showLatest(pane,stream);
      stream.tabIndex = -1;
      stream.focus({ preventScroll: true });
      showPending(pane, stream, nextReading(state, true));
      // A short stream is already at the end, so no scroll event will fire.
      onJump(stream);
    });
    slot.append(jump);
    bar.append(slot);
  }
  const text = state.count === 1 ? '1 new post' : state.count + ' new posts';
  if (slot.firstChild.textContent !== text) slot.firstChild.textContent = text;
}

export function resumeAtLatest(pane) {
  const stream = pane.querySelector(streams);
  if (!stream || !readings.get(stream)?.count || !atLatest(pane, stream)) return false;
  showPending(pane, stream, nextReading(readings.get(stream), true));
  return true;
}

export function readingHistory(stream) {
  return Boolean(readings.get(stream)?.count);
}

export function finishReading(pane, before, onJump) {
  const stream = pane.querySelector(streams);
  if (!before || before.stream !== stream || pane.hidden) {
    document.querySelector('.post-catchup')?.remove();
    if (stream && !isFeed(stream)) showLatest(pane, stream);
    return;
  }
  const nodes = latestFirst(stream);
  const added = arrivals(before.previous, nodes.map(n => n.dataset.timelineKey));
  const state = nextReading(readings.get(stream) || {tag:'Following'}, before.following, added.length);
  showPending(pane, stream, state, onJump);
  if (!before.following) restoreAnchor(before);
  else if (!isFeed(stream)) showLatest(pane, stream);
  if (!before.following || !added.length || matchMedia('(prefers-reduced-motion: reduce)').matches) return;
  const frame = before.frame.getBoundingClientRect();
  for (const node of nodes.slice(0, Math.min(3, added.length))) {
    const r = node.getBoundingClientRect();
    if (r.bottom <= frame.top || r.top >= frame.bottom) break;
    node.classList.add('post-arrived');
    node.addEventListener('animationend', () => node.classList.remove('post-arrived'), {once:true});
  }
}

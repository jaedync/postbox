// A post belongs to exactly one thread. Never look up a message by text or DOM order.
export function validLinkId(value) {
  return typeof value === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(value);
}

export function isPostAddress(hash) {
  return /^#\/thread\/[^/]*\/post(?:\/|$)/.test(hash);
}

export function parsePostHash(hash) {
  const match = /^#\/thread\/([^/]+)\/post\/([^/]+)$/.exec(hash);
  return match && validLinkId(match[1]) && validLinkId(match[2])
    ? { threadId: match[1], messageId: match[2] } : null;
}

export function postHref({ threadId, messageId }, base) {
  if (!validLinkId(threadId) || !validLinkId(messageId)) return null;
  const url = new URL(base);
  if (!['https:', 'http:'].includes(url.protocol)) return null;
  const demo = url.searchParams.get('demo') === '1' ? '?demo=1' : '';
  return `${url.origin}${url.pathname}${demo}#/thread/${threadId}/post/${messageId}`;
}

const navigation = new Set([
  'NAVIGATE_MAIL', 'NAVIGATE_BUCKET', 'OPEN_AGENTS', 'OPEN_PEERS', 'OPEN_SEARCH', 'OPEN_SETTINGS', 'OPEN_LIBRARY',
  'OPEN_THREAD', 'SELECT_THREAD', 'MOVE_SELECTION', 'SET_SELECTION', 'SEARCH_QUERY_CHANGED',
  'SEARCH_SUBMITTED', 'SET_AGENTS_MODE', 'SELECT_AGENT_CONVERSATION', 'TOGGLE_AGENT_FILTER',
]);

export function leavesPost(link, action, changedView) {
  // keepVisit: an old command result that a newer visit (Back, a link) outran.
  if (action.postVisit || action.keepVisit) return false;
  if (action.type === 'CLOSE_OR_BACK') return changedView;
  if (action.type === 'THREAD_TRASHED' || action.type === 'THREAD_PURGED' ||
      (action.type === 'THREAD_PHASE_CHANGED' && action.state?.phase === 'snoozed')) {
    return action.id === link.target?.threadId;
  }
  return navigation.has(action.type);
}

// Each visit has a fresh target object, even on a second visit to the same URL.
// Ignore completions from another visit. Missing blocks automatic read receipts
// until explicit navigation, including when the split view has a fallback row.
export function nextPostLink(state, action) {
  switch (action.type) {
    case 'VISIT': return { tag: 'Waiting', target: action.target };
    case 'LEAVE': return { tag: 'Idle' };
    case 'AUTH': return state.target ? { tag: 'Waiting', target: { ...state.target } } : state;
    case 'OPEN': return state.tag === 'Waiting' && state.target === action.target
      ? { tag: 'Opening', target: state.target } : state;
    case 'REVEAL': return state.tag === 'Opening' && state.target === action.target
      ? { tag: 'Linked', target: state.target } : state;
    case 'MISSING': return state.target === action.target ? { tag: 'Missing', target: state.target } : state;
    // A shown visit that lost its view opens again, so its reveal binds the link again.
    case 'REOPEN': return (state.tag === 'Linked' || state.tag === 'Opening') && state.target === action.target
      ? { tag: 'Opening', target: state.target } : state;
    default: throw new Error('Unknown post navigation action');
  }
}

export function permitsRead(link, threadId, lastId) {
  return link.tag === 'Idle' || (link.tag === 'Linked' &&
    link.target.threadId === threadId && link.target.messageId === lastId);
}

export function revealPost(article) {
  article.classList.add('linked-post');
  article.tabIndex = -1;
  article.focus({ preventScroll: true });
  // The discussion and the outer document are independent scroll regions.
  article.scrollIntoView({ block: 'start', behavior: 'instant' });
}

// A short or independently scrolling discussion must not clip the menu.
export function showPostMenu(menu, trigger) {
  menu.popover = 'manual';
  menu.showPopover();
  const r = trigger.getBoundingClientRect();
  const x = Math.min(r.left, window.innerWidth - menu.offsetWidth - 8);
  const above = r.top - menu.offsetHeight - 6;
  menu.style.left = `${Math.max(8, x)}px`;
  menu.style.top = `${above >= 8 ? above : r.bottom + 6}px`;
}

export function copyPostAction(url) {
  // A native link also supports copying from the context menu on older devices.
  const link = document.createElement('a');
  link.className = 'copy-post-link';
  link.href = url;
  link.textContent = 'Copy post link';
  link.setAttribute('aria-live', 'polite');
  link.addEventListener('click', async event => {
    if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    try {
      await navigator.clipboard.writeText(url);
      link.textContent = 'Link copied';
    } catch {
      // Leave the URL selected for a manual copy if clipboard access is denied.
      const field = document.createElement('input');
      field.className = 'text-input copy-post-link';
      field.readOnly = true;
      field.value = url;
      field.setAttribute('aria-label', 'Post link');
      link.replaceWith(field);
      field.focus();
      field.select();
    }
  });
  return link;
}

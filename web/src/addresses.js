// Each view has an address, and the address gives the view back. The app writes the address from the
// state, and Back, Forward, a reload and a link read it.
import { LIBRARY_TYPES, activeThreadOf, normalizeMailFilter, parseMailHash } from './state.js';

const LIST = '';
/** A colon needs no escape after #, and the address stays readable. Half of a character has no escape at all. */
const encoded = (text) => encodeURIComponent(text.replace(/\p{Surrogate}/gu, '\uFFFD')).replaceAll('%3A', ':');
const QUERY_LIMIT = 512;
const CONVERSATION = /^(?:thread:[A-Za-z0-9_-]{1,128}|pair:[^\u0000-\u001f]{1,300})$/;

export const mailAddress = (filter) => (filter === 'inbox' ? LIST : `#/mail/${filter}`);

/** The thread that the reader opened in the split view. A row that the app shows by itself is not opened. */
function openedInSplit(state) {
  const { readingId } = state.view;
  return state.viewport === 'split' && readingId && activeThreadOf(state)?.id === readingId ? readingId : null;
}

export function addressOf(state) {
  const { view } = state;
  switch (view.tag) {
    case 'Thread': return `#/thread/${view.id}`;
    case 'Artifact': return `#/artifact/${view.id}`;
    case 'Settings': return '#/settings';
    case 'Library': return view.type ? `#/library/${view.type}` : '#/library';
    case 'Agents': return state.agentsSelectedConversation
      ? `#/agents/${encoded(state.agentsSelectedConversation)}` : '#/agents';
    // Text that the reader still types is not a search yet.
    case 'Search': return view.phase !== 'Idle' && view.query.trim() && view.query.length <= QUERY_LIMIT
      ? `#/search/${encoded(view.query)}` : '#/search';
    default: {
      const opened = openedInSplit(state);
      return opened ? `#/thread/${opened}` : mailAddress(view.filter);
    }
  }
}

function decoded(part) {
  try {
    return decodeURIComponent(part);
  } catch {
    return null;
  }
}

/** The view of an address, or null for a link to a thread, a post or an artifact, and for any other text. */
export function viewOfAddress(hash) {
  if (hash === '' || hash === '#' || hash === '#/') return { tag: 'Mail', filter: 'inbox' };
  const filter = normalizeMailFilter(parseMailHash(hash));
  if (filter) return { tag: 'Mail', filter };
  const [, name, rest] = /^#\/(agents|library|search|settings)(?:\/(.*))?$/.exec(hash) || [];
  if (!name) return null;
  if (name === 'settings') return rest ? null : { tag: 'Settings' };
  if (name === 'library') return !rest || LIBRARY_TYPES.includes(rest) ? { tag: 'Library', type: rest || null } : null;
  const text = rest ? decoded(rest) : '';
  if (name === 'search') return text === null || text.length > QUERY_LIMIT ? null : { tag: 'Search', query: text };
  if (text === '') return { tag: 'Agents', conversation: null };
  return text !== null && CONVERSATION.test(text) ? { tag: 'Agents', conversation: text } : null;
}

export const isThreadAddress = (hash) => /^#\/thread\//.test(hash || '');
export const isSearchAddress = (hash) => /^#\/search(?:\/|$)/.test(hash || '');

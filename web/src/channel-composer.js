// The box at the bottom of a conversation. It always says which agent gets the text, before the reader sends it.

import { holds } from './channel-data.js';
import { onlyNames, recipientsFor } from './channel-model.js';
import { ART, button, face } from './channel-parts.js';
import { BOXES_KEY } from './decisions.js';
import { openMenu } from './overlay.js';
import { el, icon } from './viewers.js';

const MAX_ROWS_PX = 220;
const MAX_NAMES = 6;
const finePointer = () => globalThis.matchMedia?.('(pointer: fine)').matches ?? true;

/** Editing -> Sending -> Editing. A failed send keeps the text. */
export function transitionComposer(state, event) {
  if (state === 'Editing' && event === 'send') return 'Sending';
  if (state === 'Sending' && (event === 'sent' || event === 'failed')) return 'Editing';
  return state;
}

/** The name that the writer types now: the text between the last @ and the caret. */
export function nameAtCaret(text, caret) {
  const found = /(?:^|[\s(])@([\w.-]*)$/.exec(text.slice(0, caret));
  return found ? { query: found[1].toLowerCase(), start: caret - found[1].length } : null;
}

export function matchingAgents(agents, query, near = () => false) {
  const points = (agent) => (agent.handle.toLowerCase().startsWith(query) ? 4 : 0) + (agent.listening ? 2 : 0) + (near(agent) ? 3 : 0);
  return agents.filter((agent) => agent.handle.toLowerCase().includes(query)).sort((a, b) => points(b) - points(a) || a.handle.localeCompare(b.handle)).slice(0, MAX_NAMES);
}

export function recipientText(to) {
  switch (to.tag) {
    case 'Agents': return { lead: 'To', name: to.agents.length > 2 ? to.agents.length + ' agents' : to.agents.map((agent) => agent.handle).join(', ') };
    case 'Away': return { lead: 'Not listening:', name: to.handles.join(', ') };
    default: return { lead: to.why === 'none' ? 'No agent gets this' : 'To nobody', name: null };
  }
}

/** The page goes away. This tab keeps what the reader wrote in each box, and what a send without an answer needs. */
export function stashBoxes(drafts, owner, storage) {
  const boxes = [...drafts].filter(([, draft]) => draft.text.trim() || draft.thread);
  if (boxes.length && owner) storage.setItem(BOXES_KEY, JSON.stringify({ owner, boxes }));
  else storage.removeItem(BOXES_KEY);
}

/** Only the writer gets the texts back, and a box of this page keeps its newer text. */
export function unstashBoxes(drafts, isWriter, storage) {
  const { owner, boxes } = JSON.parse(storage.getItem(BOXES_KEY) ?? '{}');
  storage.removeItem(BOXES_KEY);
  if (boxes && isWriter(owner)) for (const [id, draft] of boxes) if (!drafts.has(id)) drafts.set(id, draft);
}

/**
 * `context()` gives { agents, known, thread, notified, home, near }. `drafts` keeps the text, the choice and an unfinished post for
 * each conversation, so a switch of channel loses nothing.
 */
export function createComposer({ id, placeholder, drafts, context, send, onError }) {
  const draft = drafts.get(id) ?? { text: '', chosen: null, thread: null, open: null };
  drafts.set(id, draft);
  let state = 'Editing';
  let to = { tag: 'Nobody', why: 'none' }; // The agents that the box shows. The post goes to them, also when newer data names others.
  let names = { items: [], at: 0, start: 0 };

  const input = el('textarea', 'composer-input');
  input.rows = 1;
  input.value = draft.text;
  input.placeholder = placeholder;
  input.setAttribute('aria-label', placeholder);
  const list = el('div', 'name-list');
  list.hidden = true;
  list.setAttribute('role', 'listbox');
  const target = button('goes-to', 'Who gets this', chooseTarget, el('span'));
  const submit = button('btn btn-primary composer-send', 'Send', () => void run(), icon(...ART.send));
  const node = el('div', 'composer', list, el('div', 'composer-box', input, el('div', 'composer-foot', target, submit)));

  const recipient = () => recipientsFor({ text: input.value, chosen: draft.chosen, ...context() });

  function grow() {
    if (!input.offsetParent) return; // A box out of view has no height to measure.
    input.style.height = 'auto';
    input.style.height = Math.min(input.scrollHeight, MAX_ROWS_PX) + 'px';
  }

  function sync() {
    if (state !== 'Sending') to = recipient();
    const { lead, name } = recipientText(to);
    const people = to.tag === 'Agents' ? el('span', 'faces', ...to.agents.slice(0, 3).map(({ handle }) => face({ handle, via: 'agent' }, 18))) : icon(...ART.bell);
    target.replaceChildren(...[people, el('span', 'goes-lead', lead), name ? el('strong', null, name) : null].filter(Boolean));
    target.dataset.to = to.why === 'none' ? 'None' : to.tag;
    target.title = to.tag === 'Agents' ? to.agents.map((agent) => agent.handle).join(', ') : to.tag === 'Away' ? 'It can read the post later. Choose an agent that listens to get an answer now.' : 'The post stays in the channel. Name an agent with @ to wake it.';
    submit.disabled = state === 'Sending' || onlyNames(input.value);
    node.classList.toggle('is-sending', state === 'Sending');
  }

  function chooseTarget() {
    const { agents, near } = context();
    const now = recipient();
    const one = now.tag === 'Agents' && now.agents.length === 1 ? now.agents[0].handle : null;
    const all = recipientsFor({ ...context(), chosen: null });
    const items = matchingAgents(agents.filter((agent) => agent.listening), '', near).map((agent) => ({ label: agent.handle, note: agent.state === 'Working' ? 'works' : '', checked: one === agent.handle, icon: face(agent, 22), run: () => choose(agent.handle) }));
    const several = all.tag === 'Agents' && all.agents.length > 1
      ? [[{ label: `All ${all.agents.length} agents`, note: all.why === 'thread' ? 'in this thread' : 'in this channel', icon: icon(...ART.people), checked: now.tag === 'Agents' && !one, run: () => choose(null) }]] : [];
    openMenu(target, [...several, items, [{ label: 'Nobody', icon: icon(...ART.bell), checked: now.tag === 'Nobody', run: () => choose('nobody') }]], { label: 'Who gets this', align: 'start' });
  }

  function choose(handle) {
    draft.chosen = handle;
    sync();
    input.focus();
  }

  function closeNames() {
    names = { items: [], at: 0, start: 0 };
    list.hidden = true;
    list.replaceChildren();
  }

  function showNames() {
    const typed = nameAtCaret(input.value, input.selectionStart);
    if (!typed) return closeNames();
    const { agents, near } = context();
    const items = matchingAgents(agents, typed.query, near);
    if (!items.length) return closeNames();
    names = { items, at: 0, start: typed.start };
    list.hidden = false;
    paintNames();
    return undefined;
  }

  function paintNames() {
    list.replaceChildren(...names.items.map((agent, at) => {
      const row = button('name-row', agent.handle, () => take(agent), face(agent, 24), el('span', 'name-handle', agent.handle), el('span', 'name-note', agent.listening ? agent.note ?? '' : 'does not listen'));
      row.setAttribute('role', 'option');
      row.setAttribute('aria-selected', String(at === names.at));
      row.tabIndex = -1;
      // The keyboard of a phone closes when the text field loses the focus.
      row.addEventListener('pointerdown', (event) => event.preventDefault());
      return row;
    }));
  }

  function take(agent) {
    const caret = input.selectionStart;
    input.setRangeText(agent.handle + ' ', names.start, caret, 'end');
    closeNames();
    changed();
    input.focus();
  }

  function changed() {
    draft.text = input.value;
    // The reader took the text back, so the same words later are another post (sendText).
    if (state !== 'Sending' && !draft.text.trim()) draft.open = null;
    grow();
    sync();
  }

  async function run() {
    const text = input.value.trim();
    const next = transitionComposer(state, 'send');
    if (next === state || onlyNames(text)) return;
    state = next;
    sync();
    try {
      await send(text, to, draft);
      state = transitionComposer(state, 'sent');
      if (input.value.trim() === text) input.value = '';
      draft.chosen = null;
      changed();
    } catch (error) {
      state = transitionComposer(state, 'failed');
      changed();
      onError(error);
    }
  }

  input.addEventListener('input', () => { changed(); showNames(); });
  input.addEventListener('click', showNames);
  input.addEventListener('blur', () => setTimeout(closeNames, 150));
  input.addEventListener('keydown', (event) => {
    if (event.isComposing) return;
    if (names.items.length) {
      const move = { ArrowDown: 1, ArrowUp: -1 }[event.key];
      if (move) {
        event.preventDefault();
        names.at = (names.at + move + names.items.length) % names.items.length;
        return paintNames();
      }
      if (event.key === 'Enter' || event.key === 'Tab') { event.preventDefault(); return take(names.items[names.at]); }
      if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); return closeNames(); }
    }
    // Enter sends with a real keyboard. On a touch keyboard it makes a new line, and the button sends.
    if (event.key === 'Enter' && !event.shiftKey && !event.repeat && (finePointer() || event.metaKey || event.ctrlKey)) {
      event.preventDefault();
      void run();
    }
    return undefined;
  });
  // On a phone the pane hides this box, and the text can change while it is out of view.
  let width = 0;
  new ResizeObserver(([entry]) => { if (entry.contentRect.width !== width) { width = entry.contentRect.width; grow(); } }).observe(node);
  sync();
  return {
    id, node, sync, grow,
    focus: () => input.focus(),
    isSending: () => state === 'Sending',
    /** Takes the text of a box that went away. `open` is that text when it had no answer. */
    add(text, open) {
      const empty = !input.value.trim();
      input.value = empty ? text : `${input.value}\n\n${text}`;
      changed();
      if (empty) draft.open = open;
    },
    /** The text that had no answer is in the thread now, so it is not waiting here. */
    settle(messages, me) {
      if (state === 'Sending' || !draft.open || !holds({ messages, viewer_handle: me }, draft.open.text, draft.open.known)) return;
      if (input.value.trim() === draft.open.text) input.value = '';
      draft.open = null;
      changed();
    },
    /** Starts a post to one agent, from its row in a list. */
    address(handle) {
      if (!input.value.includes('@' + handle)) input.value = `@${handle} ${input.value}`;
      changed();
      input.focus();
    },
  };
}

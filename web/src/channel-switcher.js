// Quick switch: channels, agents and threads by name, and then the text of all posts. It is a dialog on a wide
// screen and a page of its own on a phone.

import { ago, channelOf, switchTargets } from './channel-model.js';
import { ART, button, face } from './channel-parts.js';
import { el, icon } from './viewers.js';

const SEARCH_AFTER_MS = 250;
const MIN_QUERY = 3;

export function createSwitcher(ctx, api, { go }) {
  let order = 0;

  function build(onDone) {
    const input = el('input', 'switch-input');
    Object.assign(input, { type: 'search', placeholder: 'Channel, agent, thread or text', autocapitalize: 'off', spellcheck: false, enterKeyHint: 'go' });
    input.setAttribute('aria-label', 'Search');
    const list = el('div', 'switch-list');
    list.setAttribute('role', 'listbox');
    let items = [];
    let at = 0;
    let timer = null;

    const choose = (item) => {
      onDone();
      if (item.type === 'channel') go({ place: { tag: 'Channel', name: item.name } });
      else if (item.type === 'agent') ctx.act.address(ctx.agentsByName.get(item.name.toLowerCase()));
      else go({ place: { tag: 'Channel', name: item.channel }, pane: { tag: 'Thread', id: item.id, tab: 'replies' } });
    };

    function paint() {
      const groups = [['channel', 'Channels'], ['agent', 'Agents'], ['thread', 'Threads'], ['post', 'In the text']];
      const nodes = [];
      for (const [type, title] of groups) {
        const some = items.filter((item) => item.type === type);
        if (some.length) nodes.push(el('p', 'switch-title', title));
        for (const item of some) {
          const index = items.indexOf(item);
          const lead = type === 'channel' ? icon(...ART.hash) : type === 'agent' ? face({ handle: item.name, via: 'agent' }, 24) : icon(...ART.reply);
          const note = type === 'agent' ? item.detail ?? item.state.toLowerCase() : type === 'channel' ? item.detail : `#${item.channel}${item.at ? ' · ' + ago(ctx.now() - item.at) : ''}`;
          const row = button('switch-row', item.name, () => choose(item), el('span', 'switch-lead', lead), el('span', 'switch-name', item.name), el('span', 'switch-note', note ?? ''));
          row.setAttribute('role', 'option');
          row.setAttribute('aria-selected', String(index === at));
          nodes.push(row);
        }
      }
      if (!nodes.length) nodes.push(el('p', 'pane-note', input.value.trim() ? 'Nothing has this name or text.' : 'Type a name.'));
      list.replaceChildren(...nodes);
      list.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: 'nearest' });
    }

    async function searchText(query) {
      const turn = ++order;
      let hits = [];
      try {
        hits = await api.search(query);
      } catch (error) {
        console.warn('Search failed:', error?.status ?? error?.name);
        return;
      }
      if (turn !== order || input.value.trim() !== query) return;
      const known = new Set(items.map((item) => item.id));
      const found = (Array.isArray(hits) ? hits : hits?.hits ?? []).filter((hit) => !known.has(hit.thread_id) && known.add(hit.thread_id)).map((hit) => ({ hit, thread: ctx.store.thread(hit.thread_id) })).filter(({ thread }) => thread);
      items = [...items, ...found.slice(0, 8).map(({ thread }) => ({ type: 'post', id: thread.id, name: thread.title, channel: channelOf(thread, ctx.data.directory), at: thread.updated_at }))];
      paint();
    }

    function update() {
      clearTimeout(timer);
      items = switchTargets(input.value, { channels: ctx.channels, agents: ctx.agents, threads: ctx.threads, directory: ctx.data.directory });
      at = 0;
      paint();
      const query = input.value.trim();
      if (query.length >= MIN_QUERY && !/^[#@]/.test(query)) timer = setTimeout(() => void searchText(query), SEARCH_AFTER_MS);
    }

    input.addEventListener('input', update);
    input.addEventListener('keydown', (event) => {
      if (event.isComposing) return;
      const step = { ArrowDown: 1, ArrowUp: -1 }[event.key];
      if (step && items.length) { event.preventDefault(); at = (at + step + items.length) % items.length; paint(); }
      if (event.key === 'Enter' && items[at]) { event.preventDefault(); choose(items[at]); }
    });
    update();
    return { node: el('div', 'switch', el('div', 'switch-head', icon(...ART.search), input), list), input };
  }

  return {
    page: () => build(() => {}).node,
    close: () => document.querySelector('dialog.switch-dialog')?.close(),
    open() {
      if (document.querySelector('dialog.switch-dialog')) return;
      const dialog = el('dialog', 'switch-dialog');
      dialog.setAttribute('aria-label', 'Search and switch');
      const { node, input } = build(() => dialog.close());
      dialog.append(node);
      dialog.addEventListener('close', () => dialog.remove());
      dialog.addEventListener('click', (event) => { if (event.target === dialog) dialog.close(); });
      document.body.append(dialog);
      dialog.showModal();
      input.focus();
    },
  };
}

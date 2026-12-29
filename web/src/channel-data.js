// The data of the channel page: what the hub said last, and one refresh at a time for each part of it.

import { normalizeActivityPayload } from './agents-view.js';
import { normalizeArtifact } from './api.js';

const SETTLE_MS = 120;
const PARTS = Object.freeze(['threads', 'directory', 'peers', 'talk']);
const TALK_KINDS = new Set(['send', 'ask', 'reply', 'peer_send', 'peer_ask', 'peer_reply']);

/** Which parts one event can change. An unknown event reloads everything. */
export function partsOf(type) {
  switch (type) {
    case 'channel_updated': return ['directory', 'threads'];
    case 'peer_updated': return ['peers', 'directory'];
    case 'peer_message': case 'peer_send': case 'peer_ask': case 'peer_reply': case 'ask_replied': case 'ask_failed': return ['talk'];
    case 'peer_activity': return ['peers', 'talk'];
    case 'thread_created': case 'thread_updated': case 'thread_state_changed': case 'thread_reply': case 'thread_read':
    case 'message_reaction': case 'form_answered': case 'delivery_updated': case 'artifact_updated': case 'artifact_reviewed': return ['threads'];
    default: return [...PARTS];
  }
}

/**
 * Loading: the first answer did not come yet. Live: the event stream works. Late: the stream is down, and the page
 * shows the last answer. SignedOut: the hub ended the session.
 */
export function transitionLink(link, event) {
  if (link === 'SignedOut') return link;
  switch (event) {
    case 'live': return 'Live';
    case 'loaded': return link === 'Loading' ? 'Late' : link;
    case 'lost': return link === 'Loading' ? 'Loading' : 'Late';
    case 'refused': return 'SignedOut';
    default: throw new Error('Unknown link event');
  }
}

export function createChannelData(api, { onChange, onError }) {
  const data = {
    link: 'Loading', me: null, threads: [], peers: [], talk: [],
    directory: { channels: [], placements: {}, work: [], views: [] },
  };
  const details = new Map(); // thread id -> { sig, messages, promise }
  const files = new Map(); // artifact id -> { sig, artifact, promise }
  const lists = new Map();
  const dirty = new Set();
  let timer = null;
  let running = false;

  const move = (event) => {
    const next = transitionLink(data.link, event);
    if (next === data.link) return;
    data.link = next;
    onChange('link');
  };

  const loaders = {
    threads: async () => { data.threads = (await api.listThreads()).filter((thread) => thread.trashed_at == null); },
    directory: async () => { data.directory = await api.listChannels(); },
    peers: async () => { data.peers = await api.listPeers(); },
    talk: async () => {
      const { items } = normalizeActivityPayload(await api.getActivity());
      data.talk = items.filter((item) => TALK_KINDS.has(item.kind) && item.from_handle && item.to_handle && !item.thread_id);
    },
  };

  async function flush() {
    timer = null;
    if (running || !dirty.size) return;
    running = true;
    const parts = [...dirty];
    dirty.clear();
    const results = await Promise.allSettled(parts.map((part) => loaders[part]()));
    running = false;
    const failed = results.findIndex((result) => result.status === 'rejected');
    if (failed >= 0) {
      const { reason } = results[failed];
      if (reason?.sessionEnded || reason?.status === 401) return move('refused');
      onError(reason, 'The hub did not answer. The page tries again.');
      parts.forEach((part, at) => { if (results[at].status === 'rejected') dirty.add(part); });
      timer = setTimeout(flush, 3000);
    }
    onChange('data');
    if (dirty.size && !timer) timer = setTimeout(flush, SETTLE_MS);
    return undefined;
  }

  function refresh(parts = PARTS) {
    parts.forEach((part) => dirty.add(part));
    if (!timer && !running) timer = setTimeout(flush, SETTLE_MS);
  }

  /** One cache entry for each id. `sig` names the version, and an entry with an older version loads again. */
  function cached(store, id, sig, load) {
    const entry = store.get(id) ?? { sig: null, value: null, promise: null, wanted: null };
    store.set(id, entry);
    if (entry.sig === sig || (entry.promise && entry.wanted === sig)) return entry;
    entry.wanted = sig;
    entry.promise = load().then((value) => {
      if (entry.wanted !== sig) return;
      Object.assign(entry, { sig, value, promise: null, error: null });
      onChange('detail');
    }, (error) => {
      if (entry.wanted !== sig) return;
      Object.assign(entry, { sig, promise: null, error });
      onChange('detail');
    });
    return entry;
  }

  async function loadFile(id, rev) {
    const raw = await api.getArtifact(id, rev);
    const kind = raw?.revision?.kind ?? raw?.artifact?.kind ?? raw?.kind;
    if (kind === 'form') return normalizeArtifact(raw, { answersEnvelope: await api.getArtifactAnswers(id) });
    return normalizeArtifact(raw);
  }

  async function loadMessages(id) {
    const messages = (await api.getThreadTimeline(id)).messages ?? [];
    // Only a post of a person has a delivery, so a thread between agents needs no second request.
    if (!messages.some((message) => message.via === 'human')) return { messages, notices: [] };
    const notices = await api.listNotifications(id);
    return { messages, notices: Array.isArray(notices) ? notices : notices?.notifications ?? [] };
  }

  const threadSig = (thread, stamp) => [thread.message_count, thread.updated_at, stamp].join(':');
  const stamps = new Map();
  let stop = null;

  return {
    get: () => data,
    loadFile,
    async start() {
      const [me] = await Promise.all([api.getMe(), ...PARTS.map((part) => loaders[part]())]);
      data.me = me;
      move('loaded');
      onChange('data');
      stop = api.subscribeEvents({
        onLive: (_, { reconnected } = {}) => { move('live'); if (reconnected) refresh(); },
        onReconnecting: () => move('lost'),
        onOffline: () => move('lost'),
        onAuthRequired: () => move('refused'),
        onEvent: (event, type) => {
          const id = event?.thread_id;
          if (id) stamps.set(id, (stamps.get(id) ?? 0) + 1); // A reaction changes no count and no time.
          refresh(partsOf(type));
        },
      });
    },
    stop: () => stop?.(),
    resume: () => { stop?.checkLiveness?.(); refresh(); },
    refresh,
    thread: (id) => data.threads.find((thread) => thread.id === id) ?? null,
    messages(thread) {
      if (!thread.message_count) return { value: [], notices: [], error: null, sig: 'empty' };
      const entry = cached(details, thread.id, threadSig(thread, stamps.get(thread.id) ?? 0), () => loadMessages(thread.id));
      return { value: entry.value?.messages ?? null, notices: entry.value?.notices ?? [], error: entry.error ?? null, sig: entry.sig };
    },
    /** All files of a thread, or null before they load. The list of threads has only the newest one. */
    files(thread) {
      if (!thread.artifact_id) return [];
      const sig = [thread.artifact_id, thread.artifact_rev, thread.artifact_server_rev].join(':');
      return cached(lists, thread.id, sig, async () => (await api.listArtifacts({ thread_id: thread.id })).artifacts ?? []).value;
    },
    file(thread) {
      const sig = [thread.artifact_rev, thread.artifact_server_rev, thread.delivery?.stage === 'waiting_human'].join(':');
      return cached(files, thread.artifact_id, sig, () => loadFile(thread.artifact_id));
    },
    /** The page changed a form before the hub did: an edit, a conflict or an answer that it just sent. */
    putFile(artifact, sig) {
      const entry = files.get(artifact.id);
      if (!entry) return;
      entry.value = artifact;
      if (sig) Object.assign(entry, { sig, wanted: sig });
      onChange('detail');
    },
    /** A saved change shows at once. The next list from the hub replaces it. */
    patchThread(id, change) {
      data.threads = data.threads.map((thread) => (thread.id === id ? { ...thread, ...change } : thread));
      onChange('data');
    },
    /** A reaction changes neither the count nor the time of a thread. */
    touch(id) {
      stamps.set(id, (stamps.get(id) ?? 0) + 1);
      onChange('data');
    },
    reloadFile(id) {
      const entry = files.get(id);
      if (entry) Object.assign(entry, { sig: null, wanted: null });
      onChange('detail');
    },
  };
}

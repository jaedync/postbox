// The data of the channel page: what the hub said last, and one refresh at a time for each part of it.

import { normalizeActivityPayload } from './agents-view.js';
import { isTransientError, normalizeArtifact } from './api.js';
import { GENERAL, MAX_FILES, newestFileOf, withQuestion } from './channel-model.js';
import { noAnswer } from './decisions.js';

const SETTLE_MS = 120;
const RETRY_MS = 4000;
const MAX_RETRY_MS = 60_000;
const FIRST_WAIT_MS = 500;
const MAX_WAIT_MS = 2000;
const PARTS = Object.freeze(['threads', 'directory', 'peers', 'talk']);
const TALK_KINDS = new Set(['send', 'ask', 'reply', 'peer_send', 'peer_ask', 'peer_reply']);

/**
 * Runs `load` until the hub answers, because a hub that restarts gives no answer for some seconds. `onWait` gets the
 * number of tries before each wait. A refusal is an answer and throws. The result is null after `goesOn` says no.
 */
export async function untilAnswer(load, { goesOn = () => true, onWait = () => {}, firstMs = FIRST_WAIT_MS } = {}) {
  for (let tries = 1; goesOn(); tries++) {
    try {
      return await load();
    } catch (error) {
      if (!isTransientError(error)) throw error;
      if (!goesOn()) break;
      onWait(tries);
      await new Promise((done) => setTimeout(done, Math.min(firstMs * 2 ** (tries - 1), MAX_WAIT_MS)));
    }
  }
  return null;
}

/** Which parts one event can change. An unknown event reloads everything. */
export function partsOf(type, threadId = null) {
  switch (type) {
    case 'channel_updated': return ['directory', 'threads'];
    case 'work_updated': return ['directory'];
    case 'peer_updated': return ['peers', 'directory'];
    case 'peer_message': case 'peer_send': case 'peer_ask': case 'peer_reply': case 'ask_replied': case 'ask_failed': return ['talk'];
    case 'peer_activity': return threadId ? ['peers', 'talk', 'threads'] : ['peers', 'talk']; // With a thread, an agent put a file in it.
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

/** True when I wrote this text in the thread, in a message that is not in `known`. */
export const holds = ({ messages = [], viewer_handle: me }, text, known = []) => messages.some((message) =>
  message.via === 'human' && (!me || message.author_handle === me) && !known.includes(message.id) && message.body.trim() === text.trim());

/** Asks the hub for a text that had no answer. */
export const textCame = async (api, { id, text, known }) => holds(await api.getThreadTimeline(id), text, known);

/**
 * Sends a text to a thread one time. When the answer gets lost, the messages of the thread say whether the text came,
 * at once or before the next try. `draft.open` is the text that has no answer yet, also after a new load of the page.
 * `known` has the messages of before, or null when the page does not have them all: only new words count as sent.
 */
export async function sendText(api, draft, { id, text, known = [], deliver }) {
  const before = draft.open?.id === id && draft.open.text === text ? draft.open : null;
  const came = () => textCame(api, draft.open);
  if (before && await came()) { draft.open = null; return; }
  draft.open = before ?? { id, text, known: known ?? ((await api.getThreadTimeline(id)).messages ?? []).map((message) => message.id) };
  try {
    await deliver(id);
  } catch (error) {
    if (!noAnswer(error)) draft.open = null;
    let sent = false;
    // Without an answer here too, the next try asks again.
    try { sent = draft.open !== null && await came(); } catch (lookup) { console.warn('The thread did not say if the text came:', lookup?.status ?? lookup?.name); }
    if (!sent) throw error;
  }
  draft.open = null;
}

const isGone = (error) => error?.status === 404 || error?.status === 409; // It is gone, or it is in the trash.

/** The thread of an earlier try. `Sent`: it has my text. `Empty`: it waits for a text. `None`: it is gone or in use. */
async function earlierTry(api, thread, text) {
  if (!thread) return 'None';
  const timeline = await api.getThreadTimeline(thread.id).catch((error) => { if (isGone(error)) return null; throw error; });
  if (!timeline) return 'None';
  if (holds(timeline, text)) return 'Sent';
  return timeline.messages?.length ? 'None' : 'Empty';
}

/**
 * A post in a channel is three writes: the thread, its place and its text. The draft keeps the thread, so a second
 * try goes on with it. Other words need another title, so then the empty thread goes to the trash.
 */
export async function sendPost(api, draft, { title, text, channel, deliver }) {
  const { thread } = draft;
  const earlier = await earlierTry(api, thread, text);
  if (earlier === 'Empty' && thread.title !== title) await api.trashThread(thread.id).catch((error) => { if (!isGone(error)) throw error; });
  if (earlier !== 'Empty' || thread.title !== title) Object.assign(draft, { thread: null, open: null });
  if (earlier === 'Sent') return thread.id;
  draft.thread ??= { id: (await api.createThread({ title })).id, title, placed: channel === GENERAL };
  const { id } = draft.thread;
  try {
    if (!draft.thread.placed) {
      await api.placeThread(id, channel);
      draft.thread.placed = true;
    }
    await sendText(api, draft, { id, text, deliver });
  } catch (error) {
    const { placed } = draft.thread;
    if (placed ? error?.status !== 404 : !isGone(error)) throw error;
    Object.assign(draft, { thread: null, open: null }); // The thread is gone, or its channel is closed.
    if (placed) throw error;
    await api.trashThread(id).catch((failure) => console.warn('The empty thread is still there:', failure?.status ?? failure?.name));
    throw Object.assign(new Error(`#${channel} takes no new posts. The text is still in the box.`), { shown: true, status: error.status });
  }
  draft.thread = null;
  return id;
}

/** A file without a thread, in the shape of a thread, so each view of a file can show it. */
export function aloneAsThread(id, artifact, version) {
  const { title = '', kind = null, view = null, author_handle: handle, artifact_rev: rev = 1 } = artifact ?? {};
  return {
    id: null, alone: version, title, artifact_id: id, artifact_kind: kind, artifact_view: view, artifact_rev: rev, message_count: 0,
    artifact_author: handle || artifact?.author ? { handle: handle ?? artifact.author, via: artifact.via ?? 'agent' } : null,
    created_at: artifact?.created_at ?? 0, updated_at: artifact?.updated_at ?? artifact?.created_at ?? 0, contributors: [], record: null, delivery: null,
  };
}

/** `onFiles` runs when the list of files can have changed at the hub. */
export function createChannelData(api, { onChange, onError, onFiles = null, retryMs = RETRY_MS }) {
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

  /**
   * One cache entry for each id. `sig` names the version of the value, and an entry with an older version loads again.
   * After a failure the entry keeps its old value and version, and it waits longer before each next try.
   */
  function cached(store, id, sig, load) {
    const entry = store.get(id) ?? { sig: null, value: null, promise: null, wanted: null, error: null, tries: 0, wait: null };
    store.set(id, entry);
    if (entry.sig === sig || (entry.wanted === sig && (entry.promise || entry.wait))) return entry;
    clearTimeout(entry.wait);
    Object.assign(entry, { wanted: sig, wait: null });
    entry.promise = load().then((value) => {
      if (entry.wanted !== sig) return;
      Object.assign(entry, { sig, value, promise: null, error: null, tries: 0 });
      onChange('detail');
    }, (error) => {
      if (entry.wanted !== sig) return;
      const wait = setTimeout(() => { entry.wait = null; onChange('detail'); }, Math.min(retryMs * 2 ** entry.tries, MAX_RETRY_MS));
      Object.assign(entry, { promise: null, error, tries: entry.tries + 1, wait });
      onChange('detail');
    });
    return entry;
  }

  /** The network is back, or the reader looks at the page again: each failed load tries again now. */
  function retryNow() {
    for (const store of [details, files, lists]) {
      for (const entry of store.values()) {
        clearTimeout(entry.wait);
        Object.assign(entry, { wait: null, tries: 0 });
      }
    }
  }

  async function loadFile(id, rev) {
    const raw = await api.getArtifact(id, rev);
    const kind = raw?.revision?.kind ?? raw?.artifact?.kind ?? raw?.kind;
    if (kind === 'form') return normalizeArtifact(raw, { answersEnvelope: await api.getArtifactAnswers(id) });
    return normalizeArtifact(raw);
  }

  async function loadMessages(id) {
    const messages = (await api.getThreadTimeline(id)).messages ?? [];
    const notices = await api.listNotifications(id, { agents: true }).catch((error) => {
      if (error?.status !== 403) throw error;
      return []; // This reader may see the posts, and not who has them.
    });
    return { messages, notices: Array.isArray(notices) ? notices : notices?.notifications ?? [] };
  }

  const filesOf = (thread) => cached(lists, thread.id, newestFileOf(thread), async () => (await api.listArtifacts({ thread_id: thread.id, limit: MAX_FILES })).artifacts ?? []);
  /** Only a question below a newer file needs the other files of its thread. */
  const asked = (thread) => (withQuestion(thread) === thread ? thread : withQuestion(thread, filesOf(thread).value));

  const threadSig = (thread, stamp) => [thread.message_count, thread.updated_at, stamp].join(':');
  const stamps = new Map();
  let looseFiles = 0;
  let lastChange = Promise.resolve();
  let stop = null;

  return {
    get: () => data,
    loadFile,
    async start({ onWait } = {}) {
      const [me] = await untilAnswer(() => Promise.all([api.getMe(), ...PARTS.map((part) => loaders[part]())]), { onWait });
      data.me = me;
      move('loaded');
      onChange('data');
      stop = api.subscribeEvents({
        // The lists came before the stream, so a change between the two shows only after one more load.
        // Each event says that the stream is live, and only `opened` says that it is a new stream.
        onLive: (_, { opened = false } = {}) => {
          move('live');
          if (!opened) return;
          retryNow();
          refresh();
        },
        onReconnecting: () => move('lost'),
        onOffline: () => move('lost'),
        onAuthRequired: () => move('refused'),
        onEvent: (event, type) => {
          const id = event?.thread_id;
          if (id) stamps.set(id, (stamps.get(id) ?? 0) + 1); // A reaction changes no count and no time.
          else if (type === 'artifact_updated') looseFiles += 1; // The event of a file without a thread does not name it.
          const parts = partsOf(type, id);
          if (parts.includes('threads')) onFiles?.();
          refresh(parts);
        },
      });
    },
    stop: () => stop?.(),
    resume: () => { stop?.checkLiveness?.(); retryNow(); refresh(); },
    refresh,
    /** Loads these parts now, for a link to something that the page does not have yet. */
    async reload(parts) {
      await Promise.all(parts.map((part) => loaders[part]()));
      onChange('data');
    },
    threads: () => data.threads.map(asked),
    thread(id) {
      const thread = data.threads.find((entry) => entry.id === id);
      return thread ? asked(thread) : null;
    },
    messages(thread) {
      if (!thread.message_count) return { value: [], notices: [], error: null, sig: 'empty', current: false };
      const entry = cached(details, thread.id, threadSig(thread, stamps.get(thread.id) ?? 0), () => loadMessages(thread.id));
      return { value: entry.value?.messages ?? null, notices: entry.value?.notices ?? [], error: entry.error ?? null, sig: entry.sig, current: entry.sig === threadSig(thread, stamps.get(thread.id) ?? 0) };
    },
    /** All files of a thread: `value` is null before they load. The list of threads has only the newest one. */
    files(thread) {
      if (!thread.artifact_id) return { value: [], error: null };
      return filesOf(thread);
    },
    file(thread) {
      if (thread.alone) return cached(files, thread.artifact_id, thread.alone, () => loadFile(thread.artifact_id));
      const sig = [thread.artifact_rev, thread.artifact_server_rev, (thread.delivery?.before ?? thread.delivery?.stage) === 'waiting_human'].join(':');
      return cached(files, thread.artifact_id, sig, async () => {
        const fresh = await loadFile(thread.artifact_id);
        // The reader opened the form again. A newer version of the same answer must not close it.
        const now = files.get(thread.artifact_id)?.value;
        return now?.editing && now.server_rev === fresh.server_rev ? { ...fresh, editing: true } : fresh;
      });
    },
    /** A file that has no thread. Its value is null until it loads. */
    alone(id) {
      const version = 'alone:' + looseFiles;
      return aloneAsThread(id, cached(files, id, version, () => loadFile(id)).value, version);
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
    /**
     * Changes a mark, a mute or a push choice, one after the other: the last choice of the reader is then also the last
     * one at the hub. The hub answers with the new view.
     */
    changeView(name, change) {
      const saved = lastChange.then(async () => {
        const view = await api.changeChannelView(name, change);
        data.directory = { ...data.directory, views: [...data.directory.views.filter(({ channel }) => channel !== view.channel), view] };
        onChange('data');
      });
      lastChange = Promise.allSettled([saved]);
      return saved;
    },
    /** A reaction changes neither the count nor the time of a thread. */
    touch(id) {
      stamps.set(id, (stamps.get(id) ?? 0) + 1);
      onChange('data');
    },
    reloadFile(id) {
      const entry = files.get(id);
      if (entry) Object.assign(entry, { sig: null, wanted: null, tries: 0 });
      onChange('detail');
    },
  };
}

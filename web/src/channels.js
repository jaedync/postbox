// Postbox: For you, the channels, and the list of artifacts. It shows the same threads, forms and files as Mail, and
// it writes through the same API. The address holds the state (channel-route.js), and one draw follows each change.

import { createApiClient } from './api.js';
import { OPEN, answeredView, askKey, isSecondTap, transitionAsk } from './ask-state.js';
import { createAttention } from './attention.js';
import { createChannelData, sendPost, sendText, textCame, untilAnswer } from './channel-data.js';
import { createComposer, stashBoxes, unstashBoxes } from './channel-composer.js';
import { GENERAL, ago, agentRows, asksInForm, asksMe, authorOf, channelOf, channelRows, clockTime, dayLabel, homesOf, isAgent, isPosted, knownAgents, replyCount, repliesOf, seenAtOf, titleFrom, withFile } from './channel-model.js';
import { createFilePane } from './channel-file.js';
import { reportError, reportRefusal, watchErrors } from './client-errors.js';
import { watchLayout } from './layout-faults.js';
import { ART, button, face, iconButton, kindOf, reconcile } from './channel-parts.js';
import { START, hashOf, linkOf, parentOf, viewOf } from './channel-route.js';
import { createSettings } from './channel-settings.js';
import { createSwitcher } from './channel-switcher.js';
import { agentListRows, channelRow, emptyChannel, fileRows, flowRows, levelOf, postsOf, repliesRows, sideRows, talkRows } from './channel-views.js';
import { asksOf, createPainting, sentText, youRows } from './channel-you.js';
import { dropDrafts, forgetStash, hasDrafts, noAnswer, returnDrafts, stashDrafts, unstashDrafts } from './decisions.js';
import { createLibrary } from './library.js';
import { moveRows } from './list-motion.js';
import { closeOverlay, openMenu, openPanel } from './overlay.js';
import { createProfilePhotos } from './profile-photos.js';
import { DEFAULT_FAMILY, THEME_PAIRS, applyThemeTokens, loadCustomTheme, resolveActiveTheme } from './themes.js';
import { isStageArtifact } from './stage.js';
import { viewerChanged } from './state.js';
import { closePostAlerts, deviceGetsPush, initPush } from './push.js';
import { createScrollRest } from './tap-guard.js';
import { createUiVersionController, hasUnsavedFormDraft } from './ui-version.js';
import { el, icon } from './viewers.js';

const PAGE = 40;
const NEAR_END = 60;
const SEEN_AFTER_MS = 1100; // More than a second: the hub compares the seconds of a file and of the read mark after it.
const CLOCK_MS = 30_000;
const MAX_FRESH = 200;
/** A new release loads the page again only when the reader did nothing for this time. */
const REST_MS = 60_000;
const FILL_MS = 1200;
const QUIET_TRIES = 3;
const PUSHES = Object.freeze([['all', 'Push all posts', ART.reply], ['questions', 'Push only questions', ART.form], ['none', 'Push nothing', ART.close]]);
const PHONE = matchMedia('(max-width: 767.98px)');

const $ = (id) => document.getElementById(id);
const dom = Object.fromEntries(['shell', 'side-you', 'side-artifacts', 'side-me', 'side-list', 'side-link', 'side-add', 'side-search', 'head', 'news-bar', 'flow', 'flow-list', 'dock', 'pane', 'pane-head', 'pane-body', 'pane-list', 'pane-dock', 'tabs', 'notice'].map((id) => [id, $(id)]));

const savedTheme = (key) => { try { return localStorage.getItem(key)?.trim() || null; } catch { return null; } };
const resolvedTheme = () => resolveActiveTheme({ mode: savedTheme('postbox_theme') ?? 'system', presetId: savedTheme('postbox_theme_preset') ?? DEFAULT_FAMILY, customScheme: loadCustomTheme(), systemPrefersDark: matchMedia('(prefers-color-scheme: dark)').matches });

function applyTheme() {
  const { compiled } = resolvedTheme();
  applyThemeTokens(document.documentElement, compiled);
  for (const meta of document.querySelectorAll('meta[name="theme-color"]')) meta.content = compiled['--bg'];
}

/** The colors of this device. Mail reads the same choice. */
const theme = {
  read() {
    const { mode, presetId } = resolvedTheme();
    const family = Object.keys(THEME_PAIRS).find((key) => Object.values(THEME_PAIRS[key]).includes(presetId)) ?? null;
    return { mode, family, dark: document.documentElement.style.colorScheme === 'dark' };
  },
  choose({ mode, family }) {
    try {
      if (mode) localStorage.setItem('postbox_theme', mode);
      if (family) localStorage.setItem('postbox_theme_preset', family);
    } catch (error) {
      console.warn('This browser did not save the colors:', error?.name);
    }
    applyTheme();
  },
};

const SIGN_IN_KEY = 'postbox.sign_in_at';
/** The hub shows its sign-in page to a browser without a session. When that did not help, Mail has a sign-in form. */
function goToSignIn() {
  let last = 0;
  try { last = Number(sessionStorage.getItem(SIGN_IN_KEY)); sessionStorage.setItem(SIGN_IN_KEY, String(Date.now())); } catch { last = Date.now(); }
  if (Date.now() - last > 20_000) { location.reload(); return; }
  const link = el('a', 'btn btn-primary', 'Sign in');
  link.href = '/mail';
  dom['flow-list'].replaceChildren(el('div', 'empty', el('h2', null, 'You are signed out'), link));
}

export function startChannels(api) {
  const ui = { asks: new Map(), askedAt: new Map(), kind: null, goal: null, expanded: new Set(), quietOpen: false, full: false, limits: new Map(), scroll: new Map(), drafts: new Map(), marks: new Map() };
  const attention = createAttention();
  const photos = createProfilePhotos(api);
  const painting = createPainting(api);
  let link = linkOf(location.hash, location.search);
  let view = link ? START : viewOf(location.hash);
  let queued = false;
  let noticeTimer = null;
  let awayNotice = false; // The notice on the page says that the hub does not answer.

  const store = createChannelData(api, { onChange: draw, onFiles: () => libraryRest(), onError: (error, text) => { console.warn('Refresh failed:', error?.status ?? error?.name); notice(text, true); } });

  // ---------------------------------------------------------------- context for the views

  const ctx = {
    ui, store, view, viewer: null, data: store.get(), threads: [], channels: [], agents: [], agentsByName: new Map(), homes: new Map(),
    now: () => Math.floor(Date.now() / 1000),
    phone: () => PHONE.matches,
    redraw: draw,
    closeMenu: () => closeOverlay(),
    open,
    openThread: (thread, tab) => open({ place: ctx.view.place, pane: { tag: 'Thread', id: thread.id, tab, ...(tab === 'file' && (thread.newest_file || store.thread(thread.id)?.artifact_id !== thread.artifact_id) ? { file: thread.artifact_id } : {}) } }),
  };

  function notice(text, isError = false, action = null) {
    clearTimeout(noticeTimer);
    awayNotice = false;
    dom.notice.replaceChildren(el('span', 'notice-text', text), ...(action ? [button('notice-action', action.label, () => { dom.notice.hidden = true; action.run(); })] : []));
    dom.notice.className = 'notice-bar' + (isError ? ' is-error' : '');
    dom.notice.hidden = false;
    noticeTimer = setTimeout(() => { dom.notice.hidden = true; }, isError || action ? 6000 : 2600);
  }

  /** Runs one action. A failure says what to do and changes nothing on the page. */
  async function attempt(run, failure) {
    try {
      return await run();
    } catch (error) {
      console.warn(failure, error?.status ?? error?.name);
      if (!error?.status) void reportError('action', failure, error);
      notice(failure, true);
      return null;
    }
  }

  async function post(threadId, text, to) {
    const woken = to.tag === 'Agents' ? to.agents : [];
    try {
      await api.postMessage(threadId, text, 'comment', woken.map((agent) => agent.address));
    } catch (error) {
      if (error?.status !== 409 || !woken.length) throw error;
      const who = woken.length === 1 ? woken[0].handle : 'All of these agents';
      throw Object.assign(new Error(`${who} stopped listening. Choose another agent, or wake nobody.`), { shown: true, status: 409 });
    }
  }

  function posted(threadId) {
    stampSeen(threadId);
    store.refresh(['directory', 'threads']);
  }

  /** Moves a question to its next state (ask-state.js). The page shows the threads as if the hub has each answer. */
  function moveAsk(id, event) {
    const next = transitionAsk(ui.asks.get(id) ?? OPEN, event);
    if (next === OPEN) ui.asks.delete(id); else ui.asks.set(id, next);
  }

  let lastAnswer = null; // Its time and the place of its tap (isSecondTap).
  let place = { x: 0, y: 0 };
  const touchedAt = new Map();
  for (const type of ['click', 'input']) dom['flow-list'].addEventListener(type, (event) => {
    const id = event.target.closest('.ask')?.dataset.thread;
    if (!id) return;
    const sends = Boolean(event.target.closest('.form-actions, .composer-send'));
    const tap = { at: Date.now(), x: event.clientX ?? 0, y: event.clientY ?? 0, sends, touched: touchedAt.get(id) ?? 0 };
    if (type === 'click' && isSecondTap(lastAnswer, tap)) {
      event.preventDefault();
      event.stopPropagation();
    } else if (sends) place = { x: tap.x, y: tap.y };
    else touchedAt.set(id, tap.at);
  }, true);

  /** The question goes off the page at once. When the hub does not take the answer, it comes back with its text. */
  async function answering(thread, send) {
    moveAsk(thread.id, { type: 'send', key: askKey(store.thread(thread.id) ?? thread) });
    lastAnswer = { at: Date.now(), ...place };
    draw();
    let taken = false;
    try {
      taken = await send();
      return taken;
    } finally {
      moveAsk(thread.id, taken ? { type: 'sent', at: ctx.now() } : { type: 'failed' });
      if (taken) touchedAt.delete(thread.id); // The next question of this thread is a new card.
      else lastAnswer = null; // The same card is back, and the reader can send it again.
      draw();
    }
  }

  const ASK_BOX = 'y:';
  const askBoxOf = (thread) => `${ASK_BOX}${thread.id}:${askKey(thread)}`;

  /**
   * The box of a question goes away with it, and the next question of the thread starts with an empty one. A text that
   * is on its way keeps its box until the hub answers.
   */
  function dropClosedBoxes() {
    if (store.get().link === 'Loading') return;
    const { threads } = store.get();
    const open = new Set(threads.filter((thread) => thread.record?.approval?.pending).map(askBoxOf));
    for (const id of [...ui.drafts.keys()].filter((key) => key.startsWith(ASK_BOX) && !open.has(key) && !boxes.get(key)?.isSending())) {
      const draft = ui.drafts.get(id);
      boxes.delete(id);
      ui.drafts.delete(id);
      if (draft.text.trim()) queueMicrotask(() => void keepText(id.split(':')[1], draft));
    }
  }

  /** The reader wrote this text for a question that is closed now. It goes to the box of the thread, unless the hub has it. */
  async function keepText(threadId, draft) {
    const text = draft.text.trim();
    const open = draft.open?.text === text ? draft.open : null;
    const came = open && await textCame(api, open).catch((error) => { console.warn('The thread did not say if the text came:', error?.status ?? error?.name); return false; });
    if (came || !store.thread(threadId)) return;
    replyBox(threadId).add(text, open);
    notice('The question is closed. Your unsent text is in its thread.', false, { label: 'Open', run: () => ctx.act.showThread(store.thread(threadId)) });
  }

  /** The box of a question in words. The page keeps it, so the text stays when the card comes back. */
  ctx.answerBox = (host, thread) => {
    const id = askBoxOf(thread);
    const box = boxOf(id, 'Reply', { context: askContext(thread.id), send: async (text, to, draft) => {
      await answering(thread, async () => { await sendReply(thread.id, text, to, draft); return true; });
      boxes.delete(id);
      ui.drafts.delete(id);
      notice(`Sent to ${to.tag === 'Agents' ? to.agents.map((agent) => agent.handle).join(', ') : 'the thread'}`, false, { label: 'Open', run: () => ctx.act.showThread(thread) });
    } });
    // The card on the page has the box already, and the reader can write in it now.
    if (!dom['flow-list'].contains(box.node)) { host.append(box.node); requestAnimationFrame(box.grow); }
    box.sync();
  };

  ctx.act = {
    react: (thread, message, emoji) => attempt(async () => { await api.toggleReaction(thread.id, message.id, emoji); store.touch(thread.id); }, 'The reaction was not saved. Try again.'),
    snooze: (thread, wakeAt) => attempt(async () => { await api.sendCommand(thread.id, 'snooze', { wakeAt }); store.refresh(['threads']); const day = dayLabel(wakeAt, ctx.now()); notice(`Reminder set for ${day === 'Today' ? '' : new Date(wakeAt * 1000).toLocaleDateString(undefined, { weekday: 'long' }) + ', '}${clockTime(wakeAt)}.`); }, 'The reminder was not set. Try again.'),
    settle: (thread) => attempt(async () => { await api.sendCommand(thread.id, 'settle'); store.refresh(['threads']); }, 'This thread cannot be marked as done now.'),
    copyLink: (thread) => attempt(async () => { await navigator.clipboard.writeText(new URL(hashOf({ place: { tag: 'Channel', name: channelOf(thread, ctx.data.directory) }, pane: { tag: 'Thread', id: thread.id, tab: 'replies' } }), location.href).href); notice('Link copied.'); }, 'The browser did not allow the copy.'),
    move: (thread, anchor) => openMenu(anchor, [ctx.channels.filter((row) => row.name !== GENERAL).map((row) => ({ label: row.name, icon: icon(...ART.hash), checked: channelOf(thread, ctx.data.directory) === row.name,
      run: () => attempt(async () => { await api.placeThread(thread.id, row.name); store.refresh(['directory']); notice('Moved to #' + row.name + '.'); }, 'The thread did not move. Try again.') }))], { label: 'Move to a channel' }),
    address(agent) {
      const name = agent.channel ?? (ctx.view.place.tag === 'Channel' ? ctx.view.place.name : ctx.channels[0]?.name);
      if (!name) return;
      open({ place: { tag: 'Channel', name } });
      drawNow();
      docks.main?.address(agent.handle);
    },
    showThread: (thread) => open({ place: { tag: 'Channel', name: channelOf(thread, ctx.data.directory) }, pane: { tag: 'Thread', id: thread.id, tab: 'replies' } }),
    async answer(thread, artifact, payload) {
      if (ui.asks.get(thread.id)?.tag === 'Sending') return;
      const here = view.place.tag === 'You' && view.pane.tag === 'None';
      let result = null;
      await answering(thread, async () => {
        result = await attempt(() => api.submitArtifactAnswers(artifact.id, payload), 'Your answer was not sent. It is still in the form. Try again.');
        return Boolean(result && !result.conflict);
      });
      if (!result) return;
      if (result.conflict) { store.putFile({ ...artifact, conflict: { server_rev: result.server_rev } }); return; }
      dropDrafts(artifact.id);
      store.putFile({ ...artifact, server_rev: result.server_rev, submittedAt: result.answer?.created_at ?? ctx.now(), answers: { ...(result.answer?.answers ?? payload.answers) },
        feedback: result.answer?.feedback ?? '', unanswered: result.answer?.unanswered ?? [], editing: false, reloaded: false, conflict: null });
      store.patchThread(thread.id, { ...result.thread, delivery: result.delivery ?? result.thread?.delivery ?? { stage: 'sent', artifact_id: artifact.id } });
      if (here) notice(sentText(thread), false, { label: 'Change', run: () => { store.putFile({ ...store.file(thread).value, editing: true }); ctx.openThread(thread, 'file'); } });
      store.refresh(['threads']);
    },
  };

  // ---------------------------------------------------------------- addresses

  function open(next, { replace = false } = {}) {
    const hash = hashOf({ pane: { tag: 'None' }, ...next });
    if (hash === hashOf(view) && !link) return;
    closeOverlay();
    history[replace ? 'replaceState' : 'pushState']({ from: replace ? history.state?.from ?? null : hashOf(view) }, '', hash);
    arrive();
  }

  function arrive() {
    closeOverlay();
    switcher.close(); // An alert can open its thread while the reader searches.
    link = linkOf(location.hash);
    if (!link) view = viewOf(location.hash);
    ctx.view = view;
    draw();
  }

  /**
   * A link from outside names a thread or an artifact. It opens at the place where the reader finds that thing. The
   * address keeps the link until the hub answers.
   */
  async function follow(target) {
    let signedOut = false;
    // The first refusal can be the end of the session. When the lists still come, a second one is a fault of the link.
    const place = () => placeOf(target).catch((error) => {
      signedOut = !target.refused && (error?.sessionEnded || error?.status === 401);
      if (!signedOut) throw error;
      target.refused = true;
      return null;
    });
    const found = await attempt(async () => ({ place: await untilAnswer(place, { goesOn: () => link === target, onWait: hubIsAway }) }), 'The link did not open. Try again.');
    if (link !== target) return; // The reader went on, or a newer link came.
    // The refusal of this list starts the sign-in, and the address keeps the link. A list that comes tries the link again.
    if (signedOut) { target.busy = false; store.refresh(['threads']); return; }
    if (found) hubIsBack();
    link = null;
    view = found?.place ?? START;
    ctx.view = view;
    history.replaceState(history.state, '', location.pathname + hashOf(view));
    if (found && !found.place) notice(target.tag === 'Thread' ? 'This thread is in the trash or does not exist.' : 'This file is in the trash or does not exist.', true);
    draw();
  }

  const gone = (error) => { if (error?.status === 404 || error?.status === 409) return null; throw error; };

  /** Asks the hub for a thread that the list does not have. A push can come before the list has its thread. */
  async function findThread(id) {
    if (!store.thread(id) && await api.getThread(id).catch(gone)) await store.reload(['threads', 'directory']);
    return store.thread(id);
  }

  async function placeOf(target) {
    let { id } = target;
    let file = null;
    if (target.tag === 'Artifact') {
      const raw = await api.getArtifact(id).catch(gone);
      if (!raw) return null;
      file = id;
      id = raw.artifact?.thread_id ?? raw.thread_id ?? null;
      if (!id) return { place: { tag: 'Artifacts' }, pane: { tag: 'Artifact', id: file } };
    }
    // The list can be older than the alert of a question, and then its thread does not ask yet.
    if (!target.post && !file && store.thread(id) && !asksMe(store.thread(id))) await store.reload(['threads']);
    const thread = await findThread(id);
    if (!thread) return null;
    const asks = asksMe(thread) && !target.post && (!file || file === thread.artifact_id);
    if (asks) { ui.goal = { tag: 'Ask', id }; return START; }
    if (target.post) ui.goal = { tag: 'Post', id: target.post };
    const tab = file || (!target.post && thread.artifact_id && !replyCount(thread)) ? 'file' : 'replies';
    return { place: { tag: 'Channel', name: channelOf(thread, store.get().directory) }, pane: { tag: 'Thread', id, tab, ...(file && file !== thread.artifact_id ? { file } : {}) } };
  }

  /** Back goes to the screen that the reader came from. A page that opened from a link has none, so there it closes. */
  function back() {
    if (history.state?.from) history.back();
    else up();
  }

  /** Close goes where the address says, and it uses the history of the browser when that is the same place. */
  function up() {
    const parent = parentOf(view);
    if (history.state?.from === hashOf(parent)) history.back();
    else open(parent, { replace: true });
  }

  addEventListener('popstate', arrive);
  addEventListener('postbox-reopen', arrive); // A push for the address that is open now.
  document.addEventListener('click', (event) => {
    const anchor = event.target.closest?.('a[href^="#/"]');
    if (!anchor || event.metaKey || event.ctrlKey || event.shiftKey || event.button) return;
    event.preventDefault();
    open(viewOf(anchor.getAttribute('href')));
  });

  // ---------------------------------------------------------------- drawing

  function draw() {
    if (queued) return;
    queued = true;
    const run = () => { queued = false; drawNow(); };
    // A tab in the background draws no frames, and its title and count must still change.
    if (document.hidden) setTimeout(run, 0); else requestAnimationFrame(run);
  }

  function derive() {
    const now = ctx.now();
    const threads = store.threads().filter(isPosted);
    for (const id of [...ui.asks.keys()]) {
      const thread = threads.find((entry) => entry.id === id);
      moveAsk(id, { type: 'data', asks: Boolean(thread) && asksMe(thread), key: thread ? askKey(thread) : null, now });
    }
    const data = { ...store.get(), threads: threads.map((thread) => (ui.asks.has(thread.id) ? answeredView(thread, ui.asks.get(thread.id)) : thread)) };
    ui.askedAt = new Map(threads.filter(asksMe).map((thread) => {
      const [key, old] = [askKey(thread), ui.askedAt.get(thread.id)];
      return [thread.id, old?.key === key ? old : { key, at: thread.question?.asked_at ?? thread.updated_at }];
    }));
    dropClosedBoxes();
    const agents = agentRows({ peers: data.peers, directory: data.directory, threads: data.threads, now });
    Object.assign(ctx, { data, viewer: data.me, threads: data.threads, agents, agentsByName: new Map(agents.map((agent) => [agent.handle.toLowerCase(), agent])), homes: homesOf(data) });
    ctx.known = knownAgents(data.peers, ctx.homes);
    ctx.channels = channelRows({ directory: data.directory, threads: data.threads, viewer: data.me, now, agents });
  }

  const docks = { main: null, pane: null };

  // Waiting: first-paint.js shows the word mark. Filling: the lists are here, and the first questions load, so that
  // nothing grows under the finger. Shown: the page.
  let start = { tag: 'Waiting' };
  function appear() {
    if (start.tag === 'Filling') clearTimeout(start.timer);
    start = { tag: 'Shown' };
    dispatchEvent(new Event('postbox-ready'));
  }
  /** A hub that restarts is back after a moment, so the page says something only when it takes longer. */
  function hubIsAway(tries) {
    if (tries < QUIET_TRIES) return;
    appear();
    notice('The hub did not answer. The page tries again.', true);
    awayNotice = true;
  }
  function hubIsBack() {
    if (awayNotice) dom.notice.hidden = true;
  }
  const isFilled = (thread) => { const { value, error } = asksInForm(thread) ? store.file(thread) : store.messages(thread); return Boolean(value ?? error); };
  function fill() {
    if (start.tag === 'Shown') return;
    if (view.place.tag !== 'You' || view.pane.tag !== 'None' || asksOf(ctx).slice(0, 2).every(isFilled)) appear();
    else if (start.tag === 'Waiting') start = { tag: 'Filling', timer: setTimeout(appear, FILL_MS) };
  }

  function drawNow() {
    if (store.get().link === 'SignedOut') { if (!leaving) { leaving = true; goToSignIn(); } return; }
    if (store.get().me) takeDrafts();
    derive();
    if (link && store.get().link !== 'Loading') { if (!link.busy) { link.busy = true; void follow(link); } }
    else if (!link && view.place.tag === 'You' && !location.hash) history.replaceState(null, '', hashOf(view));
    ui.full &&= view.pane.tag === 'Thread' && view.pane.tab === 'file';
    dom.shell.toggleAttribute('data-full', ui.full);
    dom.shell.dataset.place = view.place.tag;
    dom.shell.dataset.pane = view.pane.tag === 'None' ? 'none' : view.pane.tag === 'Thread' && view.pane.tab === 'file' ? 'wide' : 'side';
    drawSide();
    drawHead();
    drawFlow();
    drawPane();
    drawTabs();
    if (store.get().link !== 'Loading') attention.update(ctx.channels.reduce((sum, row) => sum + row.needs, 0));
    armSeen();
    if (store.get().link !== 'Loading' && !link) fill();
    void push?.reconcile(new Set(ctx.threads.filter((thread) => !asksMe(thread)).map((thread) => thread.id)));
  }

  let leaving = false;
  const needs = () => ctx.channels.reduce((sum, row) => sum + row.needs, 0);

  function drawSide() {
    const total = needs();
    for (const [id, tag] of [['side-you', 'You'], ['side-artifacts', 'Artifacts'], ['side-me', 'Settings']]) dom[id].classList.toggle('is-here', view.place.tag === tag);
    dom['side-you'].querySelector('.count')?.remove();
    if (total) dom['side-you'].append(el('span', 'count', String(total)));
    const { viewer } = ctx;
    if (viewer) reconcile(dom['side-me'], [{ key: 'me', sig: viewer.handle }], () => el('span', 'side-person', face(viewer, 24), el('span', 'side-name', viewer.handle)));
    reconcile(dom['side-list'], sideRows(ctx), (row) => row.build());
    const late = store.get().link === 'Late';
    dom['side-link'].hidden = !late;
  }

  function drawTabs() {
    const total = needs();
    const news = ctx.channels.some((row) => row.news);
    for (const tab of dom.tabs.children) {
      const place = viewOf(tab.getAttribute('href')).place.tag;
      const here = place === view.place.tag || (place === 'Channels' && view.place.tag === 'Channel');
      if (here) tab.setAttribute('aria-current', 'page'); else tab.removeAttribute('aria-current');
      tab.querySelector('.count, .tab-dot')?.remove();
      if (place === 'You' && total) tab.firstElementChild.append(el('span', 'count', String(total)));
      if (place === 'Channels' && news) tab.firstElementChild.append(el('span', 'tab-dot'));
    }
  }

  function drawHead() {
    const { place } = view;
    const row = place.tag === 'Channel' ? ctx.channels.find((entry) => entry.name === place.name) : null;
    const members = place.tag === 'Channel' ? ctx.agents.filter((agent) => agent.channel === place.name) : [];
    const working = members.filter((agent) => agent.state === 'Working').length;
    const sig = JSON.stringify([place, row?.purpose, row?.muted, row?.push, members.length, working, view.pane.tag, ctx.viewer?.handle]);
    reconcile(dom.head, [{ key: 'head', sig }], () => {
      if (!row && place.tag !== 'Channel') return el('div', 'head-row', place.tag === 'Settings' ? iconButton('Back', ART.back, back, 'head-back phone-only') : null,
        el('h1', 'head-title', { You: 'For you', Channels: 'Channels', Artifacts: 'Artifacts', Settings: 'Settings', Agents: 'Agents', Search: 'Search' }[place.tag]),
        place.tag === 'Channels' ? iconButton('New channel', ART.plus, (_, node) => newChannel(node)) : null,
        ctx.viewer && place.tag !== 'Settings' ? button('btn btn-quiet icon-btn head-me phone-only', 'Settings', () => open({ place: { tag: 'Settings' } }), face(ctx.viewer, 28)) : null);
      const pane = (tag) => open(view.pane.tag === tag ? parentOf(view) : { place, pane: { tag } });
      const people = button('btn btn-quiet head-people' + (view.pane.tag === 'Members' ? ' is-active' : ''), `${members.length} agents, ${working} at work`, () => pane('Members'), icon(...ART.people), working || members.length ? el('span', null, working ? working + ' at work' : String(members.length)) : null);
      return el('div', 'head-row', iconButton('Back', ART.back, back, 'head-back phone-only'),
        el('div', 'head-text', el('h1', 'head-title', el('span', 'head-hash', '#'), place.name), row?.purpose ? el('p', 'head-purpose', row.purpose) : null),
        people, iconButton('Files', ART.folder, () => pane('Files'), view.pane.tag === 'Files' ? 'is-active' : ''), iconButton('Channel options', ART.more, (_, node) => channelMenu(node, row)));
    });
  }

  function channelMenu(anchor, row) {
    if (!row) return;
    openMenu(anchor, [
      [{ label: row.muted ? 'Unmute' : 'Mute', icon: icon(...ART.bell), run: () => attempt(() => changeView(row.name, { muted: !row.muted }), 'The mute was not saved. Try again.') },
        { label: 'Mark as read', icon: icon(...ART.check), run: () => markSeen(row.name) }],
      PUSHES.map(([push, label, art]) => ({ label, icon: icon(...art), checked: row.push === push, run: () => choosePush(row.name, push) })),
    ], { label: 'Channel options' });
  }

  async function changeView(name, change) {
    await store.changeView(name, change);
    return true;
  }

  async function choosePush(name, push) {
    if (!await attempt(() => changeView(name, { push }), 'The choice was not saved. Try again.')) return;
    if (push !== 'none' && !deviceGetsPush()) notice('Push notifications are off on this device', false, { label: 'Turn on', run: () => open({ place: { tag: 'Settings' } }) });
  }

  function newChannel(anchor) {
    const name = el('input', 'text-input');
    const purpose = el('input', 'text-input');
    Object.assign(name, { placeholder: 'project-name', maxLength: 40, autocapitalize: 'off', spellcheck: false });
    Object.assign(purpose, { placeholder: 'What it is for', maxLength: 200 });
    name.setAttribute('aria-label', 'Name');
    purpose.setAttribute('aria-label', 'Purpose');
    const save = button('btn btn-primary', 'Create channel', () => {});
    save.type = 'submit';
    const form = el('form', 'new-channel', el('h2', null, 'New channel'), name, purpose, save);
    form.addEventListener('submit', (event) => {
      event.preventDefault();
      const clean = name.value.trim().toLowerCase().replace(/^#/, '').replace(/\s+/g, '-');
      if (!clean) { name.focus(); return; }
      void attempt(async () => { const made = await api.createChannel(clean, purpose.value); store.refresh(['directory']); closeOverlay(); open({ place: { tag: 'Channel', name: made.name } }); }, 'That name is taken, or it has a character that a channel name cannot have.');
    });
    openPanel(anchor, form, { label: 'New channel', align: 'start' });
    name.focus();
  }

  // ---------------------------------------------------------------- the conversation

  function scrollKey() { return view.place.tag + ':' + (view.place.name ?? ''); }

  let shown = null; // the scroll state of the screen that is on the page
  function enterFlow(key) {
    if (shown?.key === key) return;
    if (shown) ui.scroll.set(shown.key, shown.pinned ? null : dom.flow.scrollTop);
    const name = view.place.name;
    shown = { key, pinned: view.place.tag === 'Channel', opening: true, back: ui.scroll.get(key) ?? null };
    if (view.place.tag === 'Channel') {
      const seen = seenAtOf(name, ctx.data.directory);
      const fresh = ctx.threads.filter((thread) => channelOf(thread, ctx.data.directory) === name && thread.created_at > seen && isAgent(authorOf(thread))).sort((a, b) => a.created_at - b.created_at);
      ui.marks.set(name, fresh[0]?.id ?? null);
      ui.limits.set(name, Math.max(ui.limits.get(name) ?? PAGE, Math.min(fresh.length + 5, MAX_FRESH)));
    }
    dom['flow-list'].replaceChildren();
    dom['flow-list'].dataset.place = view.place.tag;
  }

  function drawFlow() {
    if (store.get().link === 'Loading') return;
    enterFlow(scrollKey());
    const list = dom['flow-list'];
    const { place } = view;
    const page = { Search: () => switcher.page(), Settings: () => settings.open(), Artifacts: () => library.node }[place.tag];
    if (page) {
      dom.dock.hidden = true;
      dom['news-bar'].hidden = true;
      const fresh = !list.firstElementChild;
      if (fresh) list.append(page());
      if (place.tag === 'Artifacts') library.show(ui.kind, new Set(ctx.threads.filter((thread) => thread.artifact_unread === true).map((thread) => thread.id)), fresh);
      if (shown.opening) { dom.flow.scrollTop = shown.back ?? 0; shown.opening = false; }
      return;
    }
    if (place.tag === 'You') { drawYou(list); return; }
    if (place.tag !== 'Channel') {
      const rows = { Agents: () => agentListRows(ctx, ctx.agents), Channels: () => sideRows(ctx, { detail: true }) }[place.tag]();
      if (!rows.length) rows.push({ key: 'none', sig: '', build: () => el('div', 'empty', el('h2', null, place.tag === 'Agents' ? 'No agent is online' : 'No channels yet')) });
      reconcile(list, rows, (row) => row.build());
      if (shown.opening) { dom.flow.scrollTop = shown.back ?? 0; shown.opening = false; }
      dom.dock.hidden = true;
      dom['news-bar'].hidden = true;
      return;
    }
    const limit = ui.limits.get(place.name) ?? PAGE;
    const { rows, loading, whole, more, total } = flowRows(ctx, place.name, { limit, firstNew: ui.marks.get(place.name) });
    const all = [...(more ? [{ key: '~older', sig: String(more), build: () => button('fold', 'Show older posts', () => { ui.limits.set(place.name, limit + PAGE); draw(); }, `Show older posts (${more})`) }] : []), ...rows];
    if (!total && !rows.length) all.push({ key: '~empty', sig: '', build: () => emptyChannel(ctx, place.name) });
    keepPlace(() => reconcile(list, all, (row) => row.build()));
    if (shown.opening && !loading) { shown.opening = false; shown.pinned &&= !shown.long; }
    if (shown.goal && !loading) shown.goal = null;
    shown.loaded = whole;
    drawNews(place.name);
    drawDock('main', dom.dock, boxOf('c:' + place.name, 'Message #' + place.name, {
      context: () => ({ agents: ctx.agents, known: ctx.known, home: place.name, near: (agent) => agent.channel === place.name }),
      send: async (text, to, draft) => {
        const id = await sendPost(api, draft, { title: titleFrom(text), text, channel: place.name, deliver: (thread) => post(thread, text, to) });
        if (shown.key === 'Channel:' + place.name) shown.pinned = true; // The reader can be in another channel by now.
        posted(id);
      },
    }));
  }

  /** The cards of the questions. A card that the reader answered goes, and the next one comes up to its place. */
  function drawYou(list) {
    dom.dock.hidden = true;
    dom['news-bar'].hidden = true;
    const change = () => reconcile(list, youRows(ctx, painting), (row) => row.build());
    if (shown.opening) {
      change();
      dom.flow.scrollTop = shown.back ?? 0;
      shown.opening = false;
    } else {
      // The card with the focus keeps its place when another card comes, and so does the first card in view.
      const top = dom.flow.getBoundingClientRect().top;
      const cards = [...list.children];
      const used = cards.find((node) => node.contains(document.activeElement)) ?? (dom.flow.scrollTop > 8 ? cards.find((node) => node.getBoundingClientRect().bottom > top + 40) : null);
      moveRows(dom.flow, list, change, { hold: used?.dataset.key ?? null });
    }
    if (ui.goal?.tag !== 'Ask') return;
    const card = postNode(ui.goal.id);
    ui.goal = null;
    if (card) dom.flow.scrollTop += card.getBoundingClientRect().top - dom.flow.getBoundingClientRect().top - 12;
  }

  const settings = createSettings(api, { photos, theme, notice, leave });
  /** The reader signed out. The next one at this tab must not find any text. */
  function leave() {
    dropDrafts();
    ui.drafts.clear();
    inTab(forgetStash);
    texts = 'Gone';
    location.reload();
  }
  const library = createLibrary({
    load: api.listLibrary, pane: dom.flow, age: (at) => ago(Math.max(0, ctx.now() - at)),
    onType: (kind) => { ui.kind = kind; dom.flow.scrollTop = 0; draw(); },
    hrefOf: (item) => hashOf({ place: { tag: 'Artifacts' }, pane: item.thread_id ? { tag: 'Thread', id: item.thread_id, tab: 'file', file: item.id } : { tag: 'Artifact', id: item.id } }),
  });
  /** Many files can change at once, and one request then gets them all. */
  let libraryTimer = null;
  function libraryRest() {
    libraryTimer ??= setTimeout(() => { libraryTimer = null; if (view.place.tag === 'Artifacts') void library.refresh(); }, 600);
  }

  /** New content must not move what the reader reads. At the end, the newest post stays in view. */
  function keepPlace(change) {
    const { flow } = dom;
    const top = flow.getBoundingClientRect().top;
    // The line of agent talk moves to its newest message, so it holds no place.
    const anchor = shown.pinned || shown.opening ? null : [...dom['flow-list'].children].find((node) => node.getBoundingClientRect().bottom > top && !node.matches('.talk-line'));
    const before = anchor?.getBoundingClientRect().top;
    const last = dom['flow-list'].lastElementChild;
    const started = !last || last.getBoundingClientRect().top >= top - 1;
    change();
    shown.follow = started || dom['flow-list'].lastElementChild?.dataset.key !== last.dataset.key;
    settleScroll();
    if (!anchor) return;
    const now = dom['flow-list'].querySelector(`:scope > [data-key="${CSS.escape(anchor.dataset.key)}"]`);
    if (now) flow.scrollTop += now.getBoundingClientRect().top - before;
    if (shown.goal) showGoal();
  }

  /** The posts of the bar above the conversation can be out of the loaded part, so a jump loads up to its post. */
  function jumpTo(id) {
    const { name } = view.place;
    const posts = postsOf(ctx, name);
    ui.limits.set(name, Math.max(ui.limits.get(name) ?? PAGE, posts.length - posts.findIndex((thread) => thread.id === id) + 5));
    Object.assign(shown, { pinned: false, opening: false, goal: id });
    draw();
  }

  /** A long text can stand above the form of a post, and the reader wants the form. */
  function showGoal() {
    const node = postNode(shown.goal);
    const card = node?.querySelector('.form-card');
    if (node) dom.flow.scrollTop += (card ?? node).getBoundingClientRect().top - dom.flow.getBoundingClientRect().top - (card ? 128 : 56);
  }

  const postNode = (id) => dom['flow-list'].querySelector(`:scope > [data-key="${CSS.escape(id)}"]`);

  function settleScroll() {
    const { flow } = dom;
    const mark = shown.opening && dom['flow-list'].querySelector('.new-line');
    if (mark) {
      flow.scrollTop += mark.getBoundingClientRect().top - flow.getBoundingClientRect().top - 72;
      shown.pinned = flow.scrollHeight - flow.scrollTop - flow.clientHeight < NEAR_END;
    } else if (shown.opening && shown.back !== null) {
      flow.scrollTop = shown.back;
      shown.pinned = false;
    } else if (shown.pinned) {
      flow.scrollTop = flow.scrollHeight;
      // A long form that comes in shows its first line, not its last button. A reader who is further down stays there.
      const over = dom['flow-list'].lastElementChild?.getBoundingClientRect().top - flow.getBoundingClientRect().top;
      if (shown.follow && over < 0) { flow.scrollTop += over - (dom['news-bar'].hidden ? 12 : 56); shown.long = true; }
    }
  }

  /** `Above`, `Here` or `Below`: where a part of a post is. A post that is not loaded is older, so it is above. */
  function whereIs(id, part) {
    const node = postNode(id);
    const rect = (node?.querySelector(part) ?? node)?.getBoundingClientRect();
    const box = dom.flow.getBoundingClientRect();
    if (!rect || rect.bottom < box.top + 40) return 'Above';
    return rect.top > box.bottom - 40 ? 'Below' : 'Here';
  }

  /** The bar is only for posts that are out of view. A question comes before news, because an agent waits for it. */
  function drawNews(name) {
    const posts = postsOf(ctx, name).filter((thread) => thread.id !== view.pane.id);
    const asks = posts.filter((thread) => levelOf(ctx, thread) === 'Needs').map((thread) => ({ id: thread.id, at: whereIs(thread.id, '.form-card') })).filter((ask) => ask.at !== 'Here');
    if (asks.length) {
      const next = asks.findLast((ask) => ask.at === 'Above') ?? asks[0];
      const text = asks.length === 1 ? '1 question waits for you' : `${asks.length} questions wait for you`;
      dom['news-bar'].hidden = false;
      reconcile(dom['news-bar'], [{ key: 'news', sig: JSON.stringify([text, next]) }], () => button('news-btn is-ask', text, () => jumpTo(next.id), icon(...(next.at === 'Above' ? ART.up : ART.down)), el('span', null, text)));
      return;
    }
    const threads = posts.filter((thread) => thread.unread_for_human && replyCount(thread) > 0 && levelOf(ctx, thread) === 'News' && whereIs(thread.id, '.reply-bar') !== 'Here');
    dom['news-bar'].hidden = !threads.length;
    if (!threads.length) return;
    const text = threads.length === 1 ? 'New reply: ' + threads[0].title : `New replies in ${threads.length} threads`;
    reconcile(dom['news-bar'], [{ key: 'news', sig: text + threads.map((thread) => thread.id) }], () => button('news-btn', text, (_, node) => {
      if (threads.length === 1) ctx.openThread(threads[0], 'replies');
      else openMenu(node, [threads.slice(0, 9).map((thread) => ({ label: thread.title, icon: icon(...ART.reply), run: () => ctx.openThread(thread, 'replies') }))], { label: 'Threads with new replies', align: 'start' });
    }, icon(...ART.reply), el('span', null, text)));
  }

  /** One box for each conversation. It lives as long as the page, so a post that is on its way knows its box. */
  const boxes = new Map();
  function boxOf(id, placeholder, wiring) {
    if (!boxes.has(id)) boxes.set(id, createComposer({ id, placeholder, drafts: ui.drafts, ...wiring, onError: (error) => notice(error?.shown ? error.message : `${noAnswer(error) ? 'The hub did not answer.' : 'The post was not sent.'} The text is still in the box. Try again.`, true) }));
    return boxes.get(id);
  }

  /** The agents of a thread, for a box that replies in it. */
  const threadContext = (id) => () => {
    const thread = store.thread(id);
    return { agents: ctx.agents, known: ctx.known, thread, notified: thread ? store.messages(thread).notices.map((entry) => entry.notify_peer) : [], near: (agent) => (thread?.contributors ?? []).some((person) => person.handle === agent.handle) };
  };

  /** The agent that asks gets the answer, and the other agents of the thread do not. */
  const askContext = (id) => () => {
    const thread = store.thread(id);
    const messages = thread?.question ? store.messages(thread).value : null;
    return { ...threadContext(id)(), asker: messages?.find(({ author }) => author === thread.question.author)?.author_handle ?? null };
  };

  /** The box of a thread, also when the thread is not open. */
  const replyBox = (id) => boxOf('t:' + id, 'Reply', { context: threadContext(id), send: async (text, to, draft) => {
    await sendReply(id, text, to, draft);
    // From the end, the pane follows to the new reply. The reader can be in another thread by now.
    if (view.pane.tag === 'Thread' && view.pane.id === id && view.pane.tab === 'replies') dom['pane-body'].scrollTop = dom['pane-body'].scrollHeight;
  } });

  async function sendReply(id, text, to, draft) {
    const { value, current } = store.messages(store.thread(id));
    await sendText(api, draft, { id, text, known: current && store.get().link === 'Live' ? value.map((message) => message.id) : null, deliver: (thread) => post(thread, text, to) });
    posted(id);
  }

  function drawDock(slot, host, box) {
    host.hidden = false;
    if (docks[slot] !== box) {
      docks[slot] = box;
      host.replaceChildren(docks[slot].node);
      docks[slot].grow();
    }
    docks[slot].sync();
  }

  /** What is in view changes with each scroll and with each picture that loads. */
  const newsRest = createScrollRest(() => { if (view.place.tag === 'Channel' && shown) drawNews(view.place.name); });

  function flowScrolled() {
    if (!shown) return;
    shown.pinned = dom.flow.scrollHeight - dom.flow.scrollTop - dom.flow.clientHeight < NEAR_END;
    if (shown.pinned && dom['flow-list'].lastElementChild?.getBoundingClientRect().top < dom.flow.getBoundingClientRect().top) shown.follow = false;
    armSeen();
    newsRest.scrolled();
  }
  dom.flow.addEventListener('scroll', flowScrolled, { passive: true });
  dom['pane-body'].addEventListener('scroll', armSeen, { passive: true });
  for (const type of ['wheel', 'touchmove', 'keydown']) dom.flow.addEventListener(type, () => { if (shown) Object.assign(shown, { opening: false, goal: null }); }, { passive: true });
  // The keyboard of a phone makes the page low. The reader then stays at the form, not at the end of the channel.
  dom.flow.addEventListener('focusin', (event) => { if (shown && event.target.closest('.form-card')) Object.assign(shown, { pinned: false, opening: false }); });
  // A picture that loads makes a post taller after the draw.
  const grown = new ResizeObserver(() => { if (shown && view.place.tag === 'Channel') { settleScroll(); newsRest.scrolled(); } });
  grown.observe(dom['flow-list']);
  grown.observe(dom.flow);

  // ---------------------------------------------------------------- seen marks

  let seenTimer = null;
  function armSeen() {
    clearTimeout(seenTimer);
    if (store.get().link === 'Loading') return;
    seenTimer = setTimeout(() => {
      if (document.hidden) return;
      if (view.place.tag === 'Channel' && shown?.loaded && !ui.full && !(ctx.phone() && view.pane.tag !== 'None')) {
        if (shown.pinned) markSeen(view.place.name, { quiet: true });
        for (const thread of postsOf(ctx, view.place.name)) if (callsHere(thread)) markThread({ id: thread.id, tab: 'replies' });
      }
      const body = dom['pane-body'];
      const atEnd = body.scrollHeight - body.scrollTop - body.clientHeight < NEAR_END;
      if (view.pane.tag === 'Thread' && (atEnd || view.pane.tab === 'file')) markThread(view.pane);
    }, SEEN_AFTER_MS);
  }

  /** A post that names the reader and has no replies is read when it is in view. */
  const callsHere = (thread) => levelOf(ctx, thread) === 'Needs' && !asksMe(thread) && replyCount(thread) === 0 && whereIs(thread.id, '.post-body') === 'Here';

  /** The channel shows the post, and only the thread shows its replies. */
  const hasNewReplies = (id) => { const thread = store.thread(id); return thread?.unread_for_human === true && replyCount(thread) > 0; };

  function markSeen(name, { quiet = false } = {}) {
    const here = ctx.threads.filter((thread) => channelOf(thread, ctx.data.directory) === name);
    const newest = here.reduce((at, thread) => Math.max(at, thread.created_at), 0);
    if (newest <= seenAtOf(name, ctx.data.directory)) return;
    // The time of the newest post, not of this device: a clock that is behind would leave the post new, and mark it again and again.
    const save = async () => { await changeView(name, { seen_at: newest }); await closePostAlerts((alert) => alert.channel === name && !hasNewReplies(alert.threadId)); };
    if (quiet) save().catch((error) => console.warn('The mark was not saved:', error?.status ?? error?.name));
    else void attempt(save, 'The channel was not marked as read. Try again.');
  }

  const marking = new Set();
  const markedFiles = new Map(); // thread -> the file that it had at the last read mark of its replies
  function markThread({ id, tab, file }) {
    const thread = store.thread(id);
    if (!thread || marking.has(id)) return;
    const messages = store.messages(thread).value;
    // The push of a file opens the replies. The mark of the thread tells the hub that I came after that file.
    const fileNow = thread.artifact_id + '/' + thread.artifact_rev;
    const newFile = thread.artifact_unread === true && markedFiles.get(id) !== fileNow;
    const reads = tab === 'file' && (!file || file === thread.artifact_id) && thread.artifact_unread === true && store.file(thread).value?.artifact_rev === thread.artifact_rev ? () => api.markArtifactRead(thread.artifact_id, thread.artifact_rev).then(() => store.patchThread(id, { artifact_unread: false }))
      : tab === 'replies' && messages && (newFile || (thread.unread_for_human && messages.length)) ? () => api.markThreadRead(id, messages.at(-1)?.id).then(() => { markedFiles.set(id, fileNow); store.patchThread(id, { unread_for_human: false }); }) : null;
    if (!reads) return;
    marking.add(id);
    reads().then(() => closePostAlerts((alert) => alert.threadId === id)).catch((error) => console.warn('The read mark was not saved:', error?.status ?? error?.name)).finally(() => marking.delete(id));
  }

  /** My own post is not new to me. */
  function stampSeen(threadId) {
    const thread = store.thread(threadId);
    if (thread && repliesOf(thread, store.messages(thread).value ?? []).length) api.markThreadRead(threadId).catch((error) => console.warn('The read mark was not saved:', error?.status ?? error?.name));
  }

  // ---------------------------------------------------------------- the side pane

  const filePane = createFilePane(ctx, api);
  let paneKey = null;
  let paneToEnd = false; // The pane waits for the replies, and then it shows the newest one.
  /** The thread that the address names and the list does not have. Loading: the hub looks for it. Gone: it has none. */
  let search = { id: null, tag: 'Loading' };

  function searchFor(id) {
    if (search.id === id) return search.tag;
    const mine = { id, tag: 'Loading' };
    search = mine;
    const wanted = () => search === mine && view.pane.id === id;
    untilAnswer(() => findThread(id), { goesOn: wanted, onWait: hubIsAway }).then(() => { if (wanted()) hubIsBack(); }, (error) => console.warn('The thread did not load:', error?.status ?? error?.name))
      .finally(() => { mine.tag = 'Gone'; if (search === mine && !wanted()) search = { id: null, tag: 'Loading' }; draw(); });
    return mine.tag;
  }

  /**
   * The thread of the pane, seen with the file that the address names. `Loading` and `Gone` say that this file is not
   * here (yet), so the pane never shows another file in its place.
   */
  function threadOf(pane) {
    if (pane.tag === 'Artifact') return { tag: 'Here', thread: store.alone(pane.id) };
    const thread = pane.tag === 'Thread' ? store.thread(pane.id) : null;
    // The list of artifacts also has the files of threads that the list of threads does not have.
    if (!thread && pane.file && store.get().link !== 'Loading') return { tag: 'Here', thread: store.alone(pane.file) };
    if (!thread) return { tag: store.get().link === 'Loading' ? 'Loading' : searchFor(pane.id), thread: null };
    search = { id: null, tag: 'Loading' };
    if (!pane.file || pane.file === thread.artifact_id) return { tag: 'Here', thread };
    const files = store.files(thread).value;
    const file = files?.find((entry) => entry.id === pane.file);
    return file ? { tag: 'Here', thread: withFile(thread, file) } : { tag: files ? 'Gone' : 'Loading', thread };
  }

  function drawPane() {
    const { pane, place } = view;
    dom.pane.hidden = pane.tag === 'None';
    if (pane.tag === 'None') { paneKey = null; filePane.close(); dom['pane-list'].replaceChildren(); dom['pane-dock'].hidden = true; docks.pane = null; return; }
    const key = JSON.stringify([pane.tag, pane.id, pane.tab, pane.file, place.name]);
    const fresh = key !== paneKey;
    const { tag, thread } = ['Thread', 'Artifact'].includes(pane.tag) ? threadOf(pane) : { tag: 'Here', thread: null };
    const atEnd = !fresh && dom['pane-body'].scrollHeight - dom['pane-body'].scrollTop - dom['pane-body'].clientHeight < NEAR_END;
    if (fresh) { paneKey = key; filePane.close(); dom['pane-list'].replaceChildren(); dom['pane-body'].scrollTop = 0; }
    drawPaneHead(thread);
    dom['pane-dock'].hidden = !(thread?.id && pane.tab === 'replies');
    if (tag !== 'Here') {
      const text = tag === 'Loading' ? 'Loading' : thread ? 'This file is not in the thread.' : 'This thread is in the trash or does not exist.';
      reconcile(dom['pane-list'], [{ key: 'gone', sig: text }], () => el('p', 'pane-note', text));
      return;
    }
    if (thread?.alone || (pane.tag === 'Thread' && pane.tab === 'file' && thread.artifact_id)) { filePane.draw(dom['pane-list'], thread); return; }
    const rows = { Thread: () => repliesRows(ctx, thread), Talk: () => talkRows(ctx, pane.id), Files: () => fileRows(ctx, place.name), Members: () => memberRows(place.name) }[pane.tag]();
    const newest = dom['pane-list'].lastElementChild?.dataset.key;
    reconcile(dom['pane-list'], rows, (row) => row.build());
    if (thread) {
      const count = replyCount(thread, ctx.store.messages(thread).value);
      showPost();
      if (fresh && !ui.goal) paneToEnd = count > 3 || thread.unread_for_human === true;
      if (paneToEnd && store.messages(thread).value) { showNewest(); paneToEnd = false; }
      else if (atEnd && newest !== dom['pane-list'].lastElementChild?.dataset.key) showNewest();
      else if (atEnd) dom['pane-body'].scrollTop = dom['pane-body'].scrollHeight;
      replyBox(thread.id).settle(store.messages(thread).value ?? [], ctx.viewer?.handle);
      drawDock('pane', dom['pane-dock'], replyBox(thread.id));
    }
  }

  /** A link can name one reply. The pane opens its fold, shows it and marks it. */
  function showPost() {
    if (ui.goal?.tag !== 'Post') return;
    const { value: messages } = store.messages(store.thread(view.pane.id) ?? {});
    const node = dom['pane-list'].querySelector(`[data-message="${CSS.escape(ui.goal.id)}"]`) ?? (messages?.[0]?.id === ui.goal.id ? dom['pane-list'].querySelector('.post') : null);
    if (!node && !messages) return; // The replies are on their way.
    ui.goal = null;
    paneToEnd = false;
    if (!node) return;
    node.classList.add('is-target');
    node.scrollIntoView({ block: 'center' });
  }

  /** The newest reply comes into view. When it is taller than the pane, its first line does. */
  function showNewest() {
    const body = dom['pane-body'];
    body.scrollTop = body.scrollHeight;
    const over = dom['pane-list'].lastElementChild?.getBoundingClientRect().top - body.getBoundingClientRect().top;
    if (over < 0) body.scrollTop += over - 12;
  }

  function memberRows(name) {
    const rows = agentListRows(ctx, ctx.agents.filter((agent) => agent.channel === name));
    return rows.length ? rows : [{ key: 'none', sig: '', build: () => el('p', 'pane-note', 'No agent of this channel is online.') }];
  }

  function drawPaneHead(thread) {
    const { pane, place } = view;
    const file = thread?.artifact_id;
    const count = thread ? replyCount(thread, ctx.store.messages(thread).value) : 0;
    const label = file ? kindOf(thread).label : null;
    const staged = Boolean(file) && isStageArtifact(store.file(thread).value ?? { kind: thread.artifact_kind });
    const sig = JSON.stringify([pane, count, label, thread?.title, ui.full, staged, thread && channelOf(thread, ctx.data.directory)]);
    reconcile(dom['pane-head'], [{ key: 'pane-head', sig }], () => {
      const title = { Members: 'Agents', Files: 'Files', Talk: 'Between agents', Thread: 'Thread', Artifact: label }[pane.tag];
      const tab = (name, text) => {
        const node = button('tab', text, () => open({ place, pane: { ...pane, tab: name, ...(name === 'file' ? {} : { file: undefined }) } }, { replace: true }));
        node.setAttribute('aria-pressed', String(pane.tab === name));
        return node;
      };
      const channel = thread ? thread.id && channelOf(thread, ctx.data.directory) : place.name;
      const middle = file && thread.id ? el('div', 'tabs', tab('file', label), tab('replies', count ? `Replies ${count}` : 'Reply')) : el('h2', 'pane-title', title, channel ? el('span', 'pane-place phone-only', '#' + channel) : null);
      const wide = file && (thread.alone || pane.tab === 'file') ? iconButton(ui.full ? 'Leave full screen' : 'Full screen', ART.full, () => filePane.full(), staged ? '' : 'wide-only' + (ui.full ? ' is-active' : '')) : null;
      return el('div', 'head-row', iconButton('Back', ART.back, back, 'head-back phone-only'), middle, el('span', 'head-space'), wide, iconButton('Close', ART.close, up, 'wide-only'));
    });
  }

  // ---------------------------------------------------------------- keys, clock, size

  const switcher = createSwitcher(ctx, api, { go: (next) => open(next) });
  dom['side-search'].addEventListener('click', () => switcher.open());
  dom['side-add'].addEventListener('click', () => newChannel(dom['side-add']));

  document.addEventListener('keydown', (event) => {
    if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k') { event.preventDefault(); switcher.open(); return; }
    if (event.key === 'Escape' && view.pane.tag !== 'None' && !event.defaultPrevented && !document.querySelector('dialog:modal')) {
      if (ui.full) filePane.full(); else up();
      return;
    }
    const step = event.altKey && { ArrowDown: 1, ArrowUp: -1 }[event.key];
    if (!step) return;
    event.preventDefault();
    const names = ctx.channels.filter((row) => !row.quiet).map((row) => row.name);
    const at = names.indexOf(view.place.name);
    const next = names[(at + step + names.length) % names.length];
    if (next) open({ place: { tag: 'Channel', name: next } });
  });

  // ---------------------------------------------------------------- texts that wait, and a new release

  // Who has the texts: Before (the last page left them in the tab), Here (this page), Moved (the next page has them now),
  // Gone (the reader signed out).
  let texts = 'Before';
  /** The tab can refuse its storage. The texts then live only as long as the page. */
  const inTab = (run) => { try { run(sessionStorage); return true; } catch (error) { console.warn('The unsent texts did not move:', error?.name); return false; } };
  function takeDrafts() {
    if (texts !== 'Before') return;
    texts = 'Here';
    const isWriter = (writer) => !viewerChanged(writer, store.get().me);
    inTab((storage) => { unstashDrafts(storage); unstashBoxes(ui.drafts, isWriter, storage); });
    returnDrafts(isWriter);
  }
  // A reload asks for the address that the page had at its start. The next page takes the one that it had at its end
  // (first-paint.js), so a tap on an alert in between is not lost.
  addEventListener('pagehide', () => version.saveNavigation({ href: location.href, held: false, notice: globalThis.postboxNoticeAt, hidden: Date.now() }));
  addEventListener('pagehide', () => {
    if (texts === 'Here' && inTab((storage) => { stashDrafts(store.get().me, storage); stashBoxes(ui.drafts, store.get().me, storage); })) texts = 'Moved';
  });
  // The browser kept this page. The reader, the texts and the lists can be others now.
  addEventListener('pageshow', (event) => {
    if (!event.persisted) return;
    if (texts === 'Here') store.resume(); // The tab refused its storage, so only this page has the texts.
    else location.reload();
  });

  let touched = 0; // An open page that nobody touched is not in use, so it moves to a new release at once.
  for (const type of ['pointerdown', 'keydown', 'wheel', 'touchmove']) addEventListener(type, () => { touched = Date.now(); }, { passive: true, capture: true });
  const typed = () => [...document.querySelectorAll('.text-input:not(.artifact-find-input)')].some((field) => field.value !== field.defaultValue && field.value.trim());
  // The page cannot see what the reader types in a frame, so a frame with the focus counts as in use.
  const inUse = () => Date.now() - touched < REST_MS || document.activeElement?.tagName === 'IFRAME';
  const version = createUiVersionController({ isBusy: inUse, hasDraft: () => hasDrafts() || hasUnsavedFormDraft() || typed() || [...ui.drafts.values()].some((draft) => draft.text.trim()) });

  setInterval(() => { version.flushPendingIfIdle(); draw(); }, CLOCK_MS);
  PHONE.addEventListener('change', draw);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) { store.resume(); void photos.refresh(store.get().me); draw(); } });
  matchMedia('(prefers-color-scheme: dark)').addEventListener('change', applyTheme);
  // The keyboard of a phone covers the page and does not change its height.
  const fit = () => document.documentElement.style.setProperty('--page-h', visualViewport.height + 'px');
  if (globalThis.visualViewport) { visualViewport.addEventListener('resize', () => { fit(); scrollTo(0, 0); }); fit(); }

  const push = initPush({ api });
  const ready = store.start({ onWait: hubIsAway }).then(() => { hubIsBack(); void photos.refresh(store.get().me); draw(); }, (error) => {
    appear();
    if (error?.sessionEnded || error?.status === 401) { goToSignIn(); return; }
    dom['flow-list'].replaceChildren(el('div', 'empty', el('h2', null, 'The hub did not answer'), button('btn btn-secondary', 'Try again', () => location.reload())));
  });
  /** The view without the name of a channel or a thread. */
  const viewName = () => [view.place.tag, view.pane.tag, view.pane.tab].filter((part) => part && part !== 'None').join(' ');
  return { ctx, open, ready, draw, version, viewName };
}

applyTheme();
if (!globalThis.postboxChannelsManual) {
  watchErrors();
  globalThis.postboxChannels = startChannels(createApiClient({ onRefusal: reportRefusal, onServerUiVersion: (found) => globalThis.postboxChannels?.version.observeServerVersion(found) }));
  watchLayout({ viewOf: globalThis.postboxChannels.viewName });
}
export { applyTheme, channelRow };

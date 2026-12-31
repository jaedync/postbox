import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { Script, createContext } from 'node:vm';
import { BUILTIN_THEMES, THEME_PAIRS, resolveActiveTheme } from '../src/themes.js';

const script = new Script(readFileSync(new URL('../first-paint.js', import.meta.url), 'utf8'));

function start(mode, preset, dark, custom) {
  const storage = {postbox_theme:mode,postbox_theme_preset:preset,'postbox.custom_theme.v1':custom};
  const style = {setProperty(key, value) {this[key]=value;}};
  const root = {style,dataset:{startup:'loading'},hasAttribute:()=>true};
  const listeners = new Map();
  let deadline;
  script.runInNewContext({
    document: {documentElement:root,querySelectorAll:()=>[],addEventListener(){}},
    window: {addEventListener:(type, fn)=>listeners.set(type,fn),removeEventListener:type=>listeners.delete(type)},
    getComputedStyle:()=>({getPropertyValue:()=> '1'}),
    setTimeout:fn=>{deadline=fn;}, clearTimeout:()=>{deadline=null;},
    matchMedia:()=>({matches:dark}),localStorage:{getItem:key=>storage[key]},
  });
  return {root, fire(event) {
    if (event==='slow') deadline?.();
    if (event==='ready') listeners.get('postbox-ready')?.();
    if (event==='error') listeners.get('error')?.({target:{matches:()=>true}});
    return root.dataset.startup;
  }};
}

test('the first frame matches the full compiler for every family, fixed palette and system mode', () => {
  const presets = [...BUILTIN_THEMES.map(s=>s.id), ...Object.keys(THEME_PAIRS), 'unknown','constructor','__proto__','custom'];
  for (const presetId of presets) for (const mode of ['system','dark','light','unknown']) {
    for (const systemPrefersDark of [false,true]) {
      const {compiled} = resolveActiveTheme({mode,presetId,systemPrefersDark});
      const {root} = start(mode,presetId,systemPrefersDark,'{');
      for (const key of ['--bg','--fg','colorScheme']) assert.equal(root.style[key],compiled[key],presetId);
    }
  }
});

test('delayed startup can finish but an error cannot reveal a partial interface', () => {
  const events = ['slow','ready','error'];
  for (let i=0;i<81;i++) {
    const {fire} = start('system','letterpress',false);
    let expected='loading';
    for(let n=0;n<4;n++) {
      const event=events[Math.floor(i/3**n)%3];
      if (!['ready','failed'].includes(expected)) expected={slow:'delayed',ready:'ready',error:'failed'}[event];
      assert.equal(fire(event),expected);
    }
  }
});

// WebKit can use a sheet some milliseconds after its media change.
test('the app starts when the styles apply late, and stops when a sheet stays without its mark', async () => {
  const launch = async (appliesAfter) => {
    const root = {style:{setProperty(){}},dataset:{startup:'loading'},hasAttribute:()=>true};
    const sheets = ['styles','channels'].map(name=>({href:name + '.css',dataset:{mark:'--postbox-' + name}}));
    const marks = [];
    const scripts = [];
    let asked = 0;
    let started;
    script.runInNewContext({
      document: {
        documentElement: root, querySelector:()=>({href:'app.js'}), createElement:()=>({}),
        querySelectorAll:selector=>selector.includes('as="style"') ? sheets : [],
        addEventListener:(type, fn)=>{if (type==='DOMContentLoaded') started=fn;},
        head: {append(node) {if (node.rel) node.onload(); else scripts.push(node.src);}},
      },
      window: {addEventListener(){},removeEventListener(){}},
      getComputedStyle:()=>({getPropertyValue:mark=>{marks.push(mark); return asked++ < appliesAfter ? '' : '1';}}),
      setTimeout:(fn, ms)=>{if (ms < 1000) queueMicrotask(fn);}, clearTimeout(){},
      matchMedia:()=>({matches:false}),localStorage:{getItem:()=>null},
    });
    await started();
    assert.deepEqual([...new Set(marks)].toSorted(), appliesAfter === Infinity ? ['--postbox-styles'] : ['--postbox-channels','--postbox-styles']);
    return {scripts, phase:root.dataset.startup};
  };
  assert.deepEqual(await launch(0), {scripts:['app.js'],phase:'loading'});
  assert.deepEqual(await launch(5), {scripts:['app.js'],phase:'loading'});
  assert.deepEqual(await launch(Infinity), {scripts:[],phase:'failed'});
});

// Notification clicks: the worker can message the page before app modules run, on
// the sign-in page, or while a reload that the page started is in flight.
function startClicks({ hash = '', reloading = false, router = false } = {}) {
  const location = { origin: 'https://hub.test', hash, reloads: 0, reload() { this.reloads++; } };
  const fired = [];
  const listeners = {};
  let onMessage = null;
  const window = {
    addEventListener(type, fn) { (listeners[type] ||= []).push(fn); }, removeEventListener(){},
    dispatchEvent: event => fired.push(event.type), postboxReloadPending: reloading, postboxRouter: router,
  };
  script.runInNewContext({
    document: {documentElement:{style:{setProperty(){}},dataset:{startup:'loading'},hasAttribute:()=>true},querySelectorAll:()=>[],addEventListener(){}},
    window, getComputedStyle:()=>({getPropertyValue:()=> '1'}),
    setTimeout(){}, clearTimeout(){}, matchMedia:()=>({matches:false}), localStorage:{getItem:()=>null},
    Event: class { constructor(type) { this.type = type; } }, location,
    navigator: { serviceWorker: { addEventListener(type, fn) { if (type === 'message') onMessage = fn; } } },
  });
  return {
    location, fired, window, send: (data, origin = location.origin) => onMessage({ origin, data }),
    move: type => listeners[type]?.forEach(fn => fn()),
  };
}

test('a notification click sets the thread address or starts a new visit for the open one', () => {
  const page = startClicks({ hash: '#/mail/all' });
  page.send({ type: 'postbox:open-thread', threadId: 't_3' });
  assert.equal(page.location.hash, '#/thread/t_3');
  page.send({ type: 'postbox:open-thread', threadId: 't_3' });
  // The service worker opens a new window with the older form of the address.
  page.location.hash = '#thread/t_3';
  page.send({ type: 'postbox:open-thread', threadId: 't_3' });
  assert.equal(page.location.hash, '#thread/t_3', 'the same thread');
  page.location.hash = '#/thread/t_3';
  // Each click also records its time for the app to save (postbox-notice).
  const clicks = ['postbox-notice', 'postbox-reopen', 'postbox-notice', 'postbox-reopen', 'postbox-notice'];
  assert.deepEqual(page.fired, clicks, 'a click for the open address starts a new visit');
  assert.equal(typeof page.window.postboxNoticeAt, 'number');
  const noticeAt = page.window.postboxNoticeAt;
  page.send({ type: 'postbox:open-thread', threadId: 't_4' }, 'https://other.test');
  page.send({ type: 'postbox:open-thread', threadId: '../t_4' });
  page.send({ type: 'postbox:refresh-push' });
  assert.equal(page.location.hash, '#/thread/t_3');
  assert.deepEqual(page.fired, clicks);
  assert.equal(page.window.postboxNoticeAt, noticeAt, 'a refused message records no time');
  assert.equal(page.location.reloads, 0, 'no reload without one in flight');
});

test('a click on a post sets the address of its channel', () => {
  const page = startClicks({ hash: '#/you' });
  page.send({ type: 'postbox:open-post', threadId: 't_3', channel: 'infra' });
  assert.equal(page.location.hash, '#/c/infra/t/t_3');
  for (const channel of ['../x', 'Infra', '', null, undefined]) page.send({ type: 'postbox:open-post', threadId: 't_4', channel });
  page.send({ type: 'postbox:open-post', threadId: '../t_4', channel: 'infra' });
  page.send({ type: 'toString', threadId: 't_4', channel: 'infra' });
  assert.equal(page.location.hash, '#/c/infra/t/t_3');
});

test('a history move during a reload that a page without the app router started restarts it', () => {
  for (const type of ['hashchange', 'popstate']) {
    const page = startClicks();
    page.window.postboxStartReload();
    assert.equal(page.location.reloads, 1);
    page.send({ type: 'postbox:open-thread', threadId: 't_3' });
    assert.equal(page.location.hash, '#/thread/t_3');
    page.move(type);
    assert.equal(page.location.reloads, 2, type);
  }
  const idle = startClicks();
  idle.move('hashchange');
  idle.move('popstate');
  assert.equal(idle.location.reloads, 0, 'no history listener without a reload in flight');
  const app = startClicks({ router: true });
  app.window.postboxStartReload();
  app.move('popstate');
  assert.equal(app.location.reloads, 1, 'the app router decides');
});

const STARTED = 1_800_000_000_000.4;
const pad = n => String(n).padStart(13, '0');
// A state that the app page saved and then left (pagehide) after this navigation began.
const left = (state, { hidden = STARTED + 900, notice = 0 } = {}) => ({ ...state, notice: pad(notice), hidden: pad(Math.floor(hidden)) });

function startTarget(saved, { hash = '', origin = 'https://hub.test', navigation = 'reload', timeOrigin = STARTED } = {}) {
  const store = new Map(saved === undefined ? [] : [['postbox.reload_target.v1', typeof saved === 'string' ? saved : JSON.stringify(saved)]]);
  const location = { origin, href: origin + '/' + hash, hash, reload() {} };
  const replaced = [];
  const window = { addEventListener(){}, removeEventListener(){}, dispatchEvent(){} };
  script.runInNewContext({
    document: {documentElement:{style:{setProperty(){}},dataset:{startup:'loading'},hasAttribute:()=>true},querySelectorAll:()=>[],addEventListener(){}},
    window, getComputedStyle:()=>({getPropertyValue:()=> '1'}),
    setTimeout(){}, clearTimeout(){}, matchMedia:()=>({matches:false}), localStorage:{getItem:()=>null},
    Event: class {}, location, URL, JSON,
    performance: { timeOrigin, getEntriesByType: type => type === 'navigation' ? [{ type: navigation }] : [] },
    history: { state: { k: 1 }, replaceState(state, _t, url) { replaced.push([state, url]); } },
    sessionStorage: { getItem: k => store.get(k) ?? null, removeItem: k => store.delete(k) },
    navigator: { serviceWorker: { addEventListener(){} } },
  });
  return { replaced, store, window };
}

test('only a load that replaces the app page takes its saved state: a reload, or a notification newer than the load', () => {
  const held = { href: 'https://hub.test/#/thread/', held: true };
  // An error page between the app and this reload: the app page left before it began.
  for (const saved of [left(held, { hidden: STARTED - 1000 }), left(held, { hidden: 0 })]) {
    const between = startTarget(saved);
    assert.deepEqual(between.replaced, [], JSON.stringify(saved));
    assert.equal(between.window.postboxStartHeld, undefined);
    assert.equal(between.store.size, 0);
  }
  // A notification after this navigation began is newer than the address it carries.
  for (const navigation of ['navigate', 'back_forward']) {
    const newer = startTarget(left(held, { notice: STARTED + 300 }), { navigation });
    assert.deepEqual(newer.replaced, [[{ k: 1 }, 'https://hub.test/#/thread/']], navigation);
    assert.equal(newer.window.postboxStartHeld, true);
    const older = startTarget(left(held, { notice: STARTED - 300 }), { navigation });
    assert.deepEqual(older.replaced, [], navigation);
  }
});

test('a saved state without the time the page left is not applied', () => {
  // Releases before 8f1ac0c saved { href, held } (and earlier also 'at'). Production
  // runs 8f1ac0c, which records 'hidden'; such a state cannot show which page saved it.
  for (const saved of [{ href: 'https://hub.test/#thread/t_9', held: true }, { href: 'https://hub.test/#thread/t_9', held: true, at: 1 }]) {
    for (const navigation of ['reload', 'navigate']) {
      const page = startTarget(saved, { navigation });
      assert.deepEqual(page.replaced, [], navigation);
      assert.equal(page.window.postboxStartHeld, undefined);
      assert.equal(page.store.size, 0);
    }
  }
});

test('only a reload of the page takes its saved navigation state, and any page load clears it', () => {
  const page = startTarget(left({ href: 'https://hub.test/#/thread/', held: true }));
  assert.deepEqual(page.replaced, [[{ k: 1 }, 'https://hub.test/#/thread/']]);
  assert.equal(page.window.postboxStartHeld, true);
  assert.equal(page.store.size, 0);
  const same = startTarget(left({ href: 'https://hub.test/', held: false }));
  assert.deepEqual(same.replaced, []);
  assert.equal(same.window.postboxStartHeld, undefined);
  for (const navigation of ['navigate', 'back_forward', 'prerender']) {
    const other = startTarget(left({ href: 'https://hub.test/#/thread/', held: true }), { navigation });
    assert.deepEqual(other.replaced, [], navigation);
    assert.equal(other.window.postboxStartHeld, undefined);
    assert.equal(other.store.size, 0);
  }
  for (const saved of [left({ href: 'https://other.test/#/thread/', held: true }), left({ href: 42, held: true }), 'junk']) {
    const bad = startTarget(saved);
    assert.deepEqual(bad.replaced, [], JSON.stringify(saved));
    assert.equal(bad.window.postboxStartHeld, undefined);
    assert.equal(bad.store.size, 0);
  }
});

test('first-paint boots and registers reload and notification handlers when sessionStorage and localStorage getters throw SecurityError', (t) => {
  const warn = t.mock.method(console, 'warn', () => {});
  const location = { origin: 'https://hub.test', href: 'https://hub.test/', hash: '#/mail/inbox', reloads: 0, reload() { this.reloads += 1; } };
  const listeners = {};
  let onMessage = null;
  const window = {
    addEventListener(type, fn) { (listeners[type] ||= []).push(fn); },
    removeEventListener() {},
    dispatchEvent() {},
  };
  const sandbox = {
    document: { documentElement: { style: { setProperty() {} }, dataset: { startup: 'loading' }, hasAttribute: () => true }, querySelectorAll: () => [], addEventListener() {} },
    window,
    console,
    DOMException,
    getComputedStyle: () => ({ getPropertyValue: () => '1' }),
    setTimeout() {},
    clearTimeout() {},
    matchMedia: () => ({ matches: false }),
    Event: class { constructor(type) { this.type = type; } },
    location,
    URL,
    JSON,
    navigator: { serviceWorker: { addEventListener(type, fn) { if (type === 'message') onMessage = fn; } } },
  };
  const ctx = createContext(sandbox);
  new Script(`
    const proto = Object.getPrototypeOf(globalThis);
    for (const name of ['localStorage', 'sessionStorage']) {
      Object.defineProperty(proto, name, {
        get() { throw new DOMException('Storage disabled', 'SecurityError'); },
        enumerable: true,
        configurable: true,
      });
    }
  `).runInContext(ctx);
  assert.doesNotThrow(() => script.runInContext(ctx));
  assert.equal(typeof window.postboxStartReload, 'function', 'postboxStartReload must still be registered');
  assert.equal(typeof onMessage, 'function', 'service worker message handler must still be registered');
  onMessage({ origin: location.origin, data: { type: 'postbox:open-thread', threadId: 't_9' } });
  assert.equal(location.hash, '#/thread/t_9');
  assert.equal(warn.mock.callCount(), 1);
});

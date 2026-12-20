import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { Script } from 'node:vm';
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

// Notification clicks: the worker can message the page before app modules run, on
// the sign-in page, or while a reload is in flight.
function startClicks({ hash = '', saved = null, now = 1_000_000 } = {}) {
  const store = new Map(saved ? [['postbox.open_thread.v1', JSON.stringify(saved)]] : []);
  const location = { origin: 'https://hub.test', hash };
  const fired = [];
  const replaced = [];
  let onMessage = null;
  const DateNow = class extends Date { static now() { return now; } };
  script.runInNewContext({
    document: {documentElement:{style:{setProperty(){}},dataset:{startup:'loading'},hasAttribute:()=>true},querySelectorAll:()=>[],addEventListener(){}},
    window: {addEventListener(){},removeEventListener(){},dispatchEvent:event=>fired.push(event.type)},
    getComputedStyle:()=>({getPropertyValue:()=> '1'}),
    setTimeout(){}, clearTimeout(){}, matchMedia:()=>({matches:false}), localStorage:{getItem:()=>null},
    Event: class { constructor(type) { this.type = type; } }, Date: DateNow, JSON,
    location,
    history: { state: { keep: 1 }, replaceState(state, _title, url) { replaced.push([state, url]); location.hash = url; } },
    sessionStorage: { getItem: key => store.get(key) ?? null, setItem: (key, value) => store.set(key, value), removeItem: key => store.delete(key) },
    navigator: { serviceWorker: { addEventListener(type, fn) { if (type === 'message') onMessage = fn; } } },
  });
  return { location, fired, replaced, store, send: (data, origin = location.origin) => onMessage({ origin, data }) };
}

test('a notification click sets the thread address and keeps it for a reload in flight', () => {
  const page = startClicks({ hash: '#/mail/all' });
  page.send({ type: 'postbox:open-thread', threadId: 't_3' });
  assert.equal(page.location.hash, '#thread/t_3');
  assert.deepEqual(JSON.parse(page.store.get('postbox.open_thread.v1')), { id: 't_3', at: 1_000_000 });
  page.send({ type: 'postbox:open-thread', threadId: 't_3' });
  assert.deepEqual(page.fired, ['postbox-reopen'], 'a click for the open address starts a new visit');
  page.send({ type: 'postbox:open-thread', threadId: 't_4' }, 'https://other.test');
  page.send({ type: 'postbox:open-thread', threadId: '../t_4' });
  page.send({ type: 'postbox:refresh-push' });
  assert.equal(page.location.hash, '#thread/t_3');
  assert.deepEqual(page.fired, ['postbox-reopen']);
});

test('a new document applies a recent saved click once and drops an old one', () => {
  const recent = startClicks({ saved: { id: 't_3', at: 1_000_000 - 2000 } });
  assert.deepEqual(recent.replaced, [[{ keep: 1 }, '#thread/t_3']]);
  assert.equal(recent.store.size, 0);
  const same = startClicks({ hash: '#thread/t_3', saved: { id: 't_3', at: 1_000_000 - 2000 } });
  assert.deepEqual(same.replaced, []);
  for (const saved of [{ id: 't_3', at: 1_000_000 - 60_000 }, { id: 't_3', at: 1_000_000 + 5000 }, { id: '../x', at: 1_000_000 }, 'junk']) {
    const page = startClicks({ hash: '#/mail/all', saved });
    assert.deepEqual(page.replaced, [], JSON.stringify(saved));
    assert.equal(page.store.size, 0);
  }
});

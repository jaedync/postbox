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

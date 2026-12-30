import assert from 'node:assert/strict';
import { test } from 'node:test';
import { listenersFor, nextRoute, destination } from '../src/forum-delivery.js';

const agent = handle => ({handle,via:'agent'});
const peer = handle => ({handle,address:handle+'@desk',forum_listening:true,status:'online'});
const topic = {
  owner_handle:'editor', participants:[agent('reader'), {handle:'human',via:'human'}],
  contributors:[agent('proof'),agent('editor')],
};
const all = ['proof','reader','editor','other','human'].map(peer);
const update = peers => ({type:'refresh', listeners:listenersFor(topic, peers)});

test('only a listening participant qualifies, and a lead takes priority over the last writer', () => {
  const route = nextRoute(null, update(all));
  assert.equal(destination(route), 'editor@desk');
  assert.deepEqual(route.listeners.map(p=>p.handle), ['editor','proof','reader']);
  for (const change of [{status:'offline'}, {status:'stale'}, {forum_listening:false},
    {forum_listening:undefined}, {forum_listening:'true'}, {address:'editor'}]) {
    assert.equal(destination(nextRoute(null,update([{...peer('editor'),...change},peer('proof')]))), 'proof@desk');
  }
  assert.throws(()=>destination(nextRoute(null,update([peer('reader')]))), /Choose/);
});

test('first reply and a waiting assignment use the verified address rather than a label', () => {
  const active = {messages:[{via:'agent',author_handle:'editor'}]};
  assert.equal(listenersFor(active, all)[0].address,'editor@desk');
  const assigned = {record:{state:{phase:'waiting_agent',target:{agent:'proof@desk'}}}};
  assert.equal(listenersFor(assigned, all)[0].address,'proof@desk');
  const handoff = {...topic,record:{state:{phase:'waiting_agent',target:{agent:'team::editor@desk'}}}};
  const options = listenersFor(handoff,all);
  assert.equal(destination(nextRoute(null,{type:'refresh',listeners:options})), 'editor@desk');
  const missing = listenersFor(handoff,[peer('proof')]);
  assert.throws(()=>destination(nextRoute(null,{type:'refresh',listeners:missing})), /Choose/);
  assert.deepEqual(listenersFor({messages:[{via:'human',author_handle:'editor'}]},all),[]);
});

test('two listeners with one label need an explicit address, including after a disconnect', () => {
  const pair = [peer('editor'), {...peer('editor'),address:'editor@lab'}];
  const initial = nextRoute(null,update(pair));
  assert.throws(()=>destination(initial), /Choose/);
  const selected = nextRoute(initial,{type:'choose',value:'editor@lab'});
  assert.equal(destination(selected), 'editor@lab');
  const lost = nextRoute(selected, update(all));
  assert.throws(()=>destination(lost), /unavailable/);
  assert.throws(()=>destination(nextRoute(lost,update([{...peer('proof'),address:'editor@lab'}]))), /unavailable/);
  assert.equal(destination(nextRoute(lost,{type:'choose',value:'post'})), undefined);
});

test('post only applies to one submission, and new listeners do not change a draft', () => {
  const empty = nextRoute(null, update([]));
  assert.throws(()=>destination(nextRoute(empty,{...update(all),editing:true})), /Choose/);
  const silent = nextRoute(empty,{type:'choose',value:'post'});
  const returned = nextRoute(silent,update(all));
  assert.equal(destination(returned),undefined);
  assert.equal(destination(nextRoute(returned,{type:'saved'})), 'editor@desk');
  assert.throws(()=>destination(nextRoute(silent,{type:'saved'})),/Choose/);
});

test('a text that is in the box before the first list of listeners gets the same recipient as an empty box', () => {
  const early = nextRoute(null, { type: 'refresh', listeners: null, editing: true });
  assert.equal(early.tag, 'Waiting');
  assert.throws(() => destination(early), /Choose/);
  assert.equal(nextRoute(early, { type: 'refresh', listeners: null, editing: true }).tag, 'Waiting');
  assert.equal(destination(nextRoute(early, { ...update(all), editing: true })), 'editor@desk');
  // After the first list, the box waits for the choice of its writer.
  const nobody = nextRoute(early, { ...update([]), editing: true });
  assert.equal(nobody.tag, 'Choose');
  assert.equal(nextRoute(nobody, { ...update(all), editing: true }).tag, 'Choose');
  // A choice before the first list stays.
  const silent = nextRoute(early, { type: 'choose', value: 'post' });
  assert.equal(destination(nextRoute(silent, { ...update(all), editing: true })), undefined);
});

test('a text that comes back keeps the recipient that its writer saw', () => {
  const back = (value, route = null) => nextRoute(route, { type: 'restore', value });
  assert.throws(() => destination(back('proof@desk')), /Choose/);
  assert.equal(destination(nextRoute(back('proof@desk'), { ...update(all), editing: true })), 'proof@desk');
  assert.equal(nextRoute(back('proof@desk'), { ...update([peer('editor')]), editing: true }).tag, 'Choose', 'another agent does not take its place');
  assert.equal(destination(nextRoute(back('post'), update(all))), undefined);
  // The list can come before the text. The page then has a first recipient that nobody chose.
  const first = nextRoute(null, update(all));
  assert.equal(destination(back('proof@desk', first)), 'proof@desk');
  assert.equal(destination(back('post', first)), undefined);
  assert.equal(destination(back('proof@desk', nextRoute(first, { type: 'choose', value: 'reader@desk' }))), 'reader@desk', 'a choice on this page is newer');
});

test('a reply that goes out before the first list leaves the next one to that list', () => {
  const silent = nextRoute(nextRoute(null, { type: 'refresh', listeners: null }), { type: 'choose', value: 'post' });
  assert.equal(destination(silent), undefined);
  const sent = nextRoute(silent, { type: 'saved', submitted: silent });
  assert.equal(sent.tag, 'Waiting');
  assert.equal(destination(nextRoute(sent, { ...update(all), editing: true })), 'editor@desk');
});

test('an expired recipient cannot silently change if a different handle takes the address', () => {
  const old = nextRoute(null,update(all));
  const changed = nextRoute(old,update([{...peer('proof'),address:'editor@desk'}]));
  assert.throws(()=>destination(changed),/unavailable/);
  const bad = nextRoute(null,update([{...peer('proof'),address:'bad/name@desk'}]));
  assert.throws(()=>destination(bad),/Choose/);
});

test('a newer Post only choice survives a delayed response to the previous post', () => {
  const first = nextRoute(nextRoute(null,update(all)), {type:'choose',value:'post'});
  const again = nextRoute(first,{type:'choose',value:'post'});
  const saved = nextRoute(again,{type:'saved',submitted:first});
  assert.equal(destination(saved),undefined);
});

test('refresh sequences never redirect a draft or silently switch to post only', () => {
  let seed = 72;
  let route = nextRoute(null,update(all));
  for(let i=0; i<2048; i++) {
    seed = (Math.imul(seed,1664525)+1013904223)>>>0;
    const peers = all.filter((_,j)=>seed & (1<<j));
    route = nextRoute(route,update(peers));
    if (peers.some(p=>p.handle==='editor')) assert.equal(destination(route),'editor@desk');
    else assert.throws(()=>destination(route),/unavailable/);
    const silent = nextRoute(route,{type:'choose',value:'post'});
    assert.equal(destination(nextRoute(silent,update(all))),undefined);
  }
});

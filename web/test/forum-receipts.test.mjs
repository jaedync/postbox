import { test } from 'node:test';
import assert from 'node:assert/strict';
import { receiptView, receiptState } from '../src/forum-receipts.js';

const row = (n,peer='lead@desk',picked=false) => ({
  message_id:'m'+n, delivery_id:'d'+n, thread_id:'topic', notify_peer:peer, requested_at:100+n,
  status:picked?'picked_up':'waiting', picked_up_at:picked?110+n:null,
});
const live = ['lead','proof'].map(handle=>({handle,address:handle+'@desk'}));
const initial = () => receiptState(null, {type:'open',id:'topic'});
const loaded = records => receiptState(initial(),{type:'listed',records});

test('the receipt distinguishes a request from confirmed pickup and groups only waiting ids', () => {
  const recent = loaded([row(4,'lead@desk',true),row(3),row(2,'proof@desk'),row(1)]);
  const waiting = receiptView(recent,live,110);
  assert.equal(waiting.tag,'Waiting');
  assert.equal(waiting.until,146);
  assert.equal(receiptView(recent,live,146).tag,'Missed');
  const offline = receiptView(recent,live.slice(1),111);
  assert.equal(offline.tag,'Missed');
  assert.equal(offline.backup.address,'proof@desk');
  assert.deepEqual(offline.ids,['d3','d1']);
  assert.equal(receiptView(loaded([row(1,'lead@desk',true)]),[],500,'m1').tag,'PickedUp');
  assert.equal(receiptView(loaded([]),[],500).tag,'Empty');
});

test('stale lists cannot replace a newer attempt or return after the user changes views', () => {
  let state=loaded([row(1)]);
  const old=state.version;
  const updated={...row(1,'proof@desk'),delivery_id:'second'};
  state=receiptState(state,{type:'rerouting',ids:['d1']});
  assert.equal(receiptView(state,live,201).tag,'Rerouting');
  state=receiptState(state,{type:'sent',records:[updated]});
  state=receiptState(state,{type:'listed',version:old,records:[row(1)]});
  assert.equal(state.records[0].delivery_id,'second');
  assert.deepEqual(receiptState(state,{type:'open',id:'different'}).records,[]);
});

test('a post to several agents is not missed when one of them has it, and it moves only to an agent without it', () => {
  const at = (peer, picked) => ({ ...row(1, peer, picked), delivery_id: 'd-' + peer });
  assert.equal(receiptView(loaded([at('lead@desk'), at('proof@desk', true)]), live, 500, 'm1').tag, 'PickedUp');
  const third = { handle: 'third', address: 'third@desk' };
  const missed = receiptView(loaded([at('lead@desk'), at('proof@desk')]), [...live, third], 500);
  assert.deepEqual([missed.tag, missed.to, missed.backup.address], ['Missed', 'lead@desk', 'third@desk']);
  assert.equal(receiptView(loaded([at('lead@desk'), at('proof@desk')]), live, 500).backup, undefined);
});

test('one newly picked up post cannot hide an older missed request', () => {
  const records = [row(3,'proof@desk',true),row(2,'lead@desk',true),row(1)];
  const view=receiptView(loaded(records),live,300);
  assert.equal(view.tag,'Missed');
  assert.deepEqual(view.ids,['d1']);
  assert.equal(view.to,'lead@desk');
});

test('a pickup needs a known latest comment, including while a new timeline loads', () => {
  const state = loaded([row(1,'lead@desk',true)]);
  assert.equal(receiptView(state,live,111).tag,'Empty');
  assert.equal(receiptView(state,live,112,'m1').tag,'PickedUp');
  assert.equal(receiptView(state,live,113,undefined).tag,'Empty');
  assert.equal(receiptView(state,live,114,'post-only').tag,'Empty');
  assert.equal(receiptView(loaded([row(1)]),live,158,'post-only').tag,'Missed');
});

test('the waiting count is specific to the named peer and does not include other assignments', () => {
  const state = loaded([row(4,'proof@desk'),row(3),row(2)]);
  assert.deepEqual(receiptView(state,live,112),{tag:'Waiting',count:2,to:'lead@desk',until:147});
});

test('a lost reroute race requires a fresh receipt, not a duplicate send', () => {
  const pending=receiptState(loaded([row(7)]),{type:'rerouting',ids:['d7']});
  const conflict=receiptState(pending,{type:'failed'});
  assert.equal(receiptView(conflict,live,200).tag,'Failed');
  const current=receiptState(conflict,{type:'listed',records:[row(7,'lead@desk',true)]});
  assert.equal(receiptView(current,live,200,'m7').tag,'PickedUp');
});

test('only outstanding ids for one address can enter a recovery request', () => {
  let seed=935;
  const random = n => (seed=(Math.imul(seed,1664525)+1013904223)>>>0)%n;
  for (let i=0;i<2048;i++) {
    const records=Array.from({length:random(20)},(_,n)=>row(n,'agent'+random(5)+'@desk',random(3)===0));
    const view=receiptView(loaded(records),live,999,records.at(-1)?.message_id);
    const open=records.filter(r=>r.status==='waiting');
    if (!open.length) {assert.equal(view.tag,records.length?'PickedUp':'Empty');continue;}
    assert.equal(view.tag,'Missed');
    assert.deepEqual(view.ids,open.filter(r=>r.notify_peer===view.to).map(r=>r.delivery_id));
    assert.ok(view.ids.length>0);
    assert.notEqual(view.backup.address,view.to);
  }
});

import { test } from "node:test";
import assert from "node:assert/strict";
import { createInitialState, reduce, visibleThreads, isRequest, nextRequest } from "../src/state.js";
import { normalizeArtifact } from "../src/api.js";
import { validateFormSubmission } from "../src/renderers.js";
import { answerRows, draftFor, saveDraft, dropDrafts } from "../src/decisions.js";

const thread = (n, pending = n >= 32) => ({
  id: 't-' + n, updated_at: 1000 - n,
  record: { state: { phase: 'inbox' }, approval: { pending } },
});
const queue = Array.from({ length: 40 }, (_, n) => thread(n));
const inbox = (threads) => reduce(createInitialState(), { type: 'THREADS_LOADED', threads });

test('eight requests precede the 32 newer informational items, only in Inbox', () => {
  const s = inbox(queue);
  assert.deepEqual(visibleThreads(s).slice(0, 8), queue.slice(32));
  assert.equal(s.activeThreadId, 't-32');
  assert.deepEqual(visibleThreads(reduce(s, { type: 'NAVIGATE_MAIL', filter: 'all' })), queue);
  assert.equal(nextRequest(s, 't-32').id, 't-33');
  assert.equal(nextRequest(inbox(queue.slice(0, 33)), 't-32'), null);
});

test('only the explicit override sends an incomplete answer, never a repeated submit or a stale review', async () => {
  const {transitionSubmission: step} = await import('../src/decisions.js');
  let mode = 'editing';
  let seed = 73;
  for (let i = 0; i < 1000; i++) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    const event = ['input','complete','incomplete','override','cancel','finish'][seed % 6];
    const next = step(mode,event);
    assert.ok(['editing','review','sending'].includes(next));
    if (mode === 'sending') assert.equal(next,event === 'finish' ? 'editing' : 'sending');
    else if (next === 'sending') assert.ok(event === 'complete' || (event === 'override' && mode === 'review'));
    else if (event === 'incomplete') assert.equal(next,'review');
    else if (event === 'input' || event === 'cancel') assert.equal(next,'editing');
    mode = next;
  }
  assert.equal(step(step('editing','incomplete'),'override'),'sending');
});

test('a submit override covers only unanswered required fields, never approval', () => {
  const schema = { ...form, fields: [fields[0], {...fields[1],required:true}, fields[2],
    {kind:'multi',id:'tags',required:true}, {kind:'scale',id:'score',required:true}] };
  const input = {target:'No', why:'   ', ok:true, tags:[], score:0};
  const feedback = 'Not this version.\nUse <draft> instead.';
  const first = validateFormSubmission(schema,input,{feedback});
  assert.deepEqual(first.errors.map(e=>e.field),['why','tags']);
  assert.equal(first.payload,undefined);
  const send = validateFormSubmission(schema,input,{feedback,allowPartial:true});
  assert.equal(send.ok,true);
  assert.deepEqual(send.payload,{ server_rev:5, artifact_rev:3, answers:{target:'No',ok:true,score:0},
    feedback, allow_partial:true, human_confirmed:false });
  const full = validateFormSubmission(schema,{...input,why:'later',tags:['start']},{feedback:'  ',allowPartial:true});
  assert.equal(full.payload.allow_partial,undefined);
  assert.equal(full.payload.feedback,undefined);
  assert.equal(full.payload.human_confirmed,true);
});

test('free feedback stays separate from a named answer in drafts, edits and history', () => {
  const request = { ...form, fields: [{kind:'text',id:'feedback',label:'Test outcome'}] };
  const answers = {feedback:'Not ready'};
  saveDraft(request, answers, 'Please retry.');
  assert.equal(draftFor(request).feedback,'Please retry.');
  assert.equal(draftFor({...request,artifact_rev:4}).feedback,undefined);
  assert.deepEqual(draftFor(request).values,answers);
  dropDrafts(request.id);
  const raw = {artifact:{id:'a',kind:'form',current_rev:3},revision:{rev:3,payload:request}};
  const saved = {answers,artifact_rev:3,feedback:'Try again',unanswered:['target'],created_at:20};
  const loaded = normalizeArtifact(raw,{answersEnvelope:{server_rev:6,answers:[saved]}});
  assert.equal(loaded.feedback,saved.feedback);
  assert.deepEqual(loaded.unanswered,saved.unanswered);
});

test('an unread update and a delivered answer are not requests', () => {
  assert.ok(!isRequest({ ...thread(0), unread_for_human: true }));
  assert.ok(isRequest({ ...thread(0), delivery: { stage: 'waiting_human' } }));
  assert.ok(!isRequest({ ...thread(0), delivery: { stage: 'picked_up' } }));
  for (const phase of ['snoozed', 'settled']) {
    assert.ok(!isRequest({ record: { state: { phase }, approval: { pending: true } } }));
  }
  assert.ok(!isRequest({ ...thread(33), trashed_at: 1 }));
});

test('arbitrary interleavings preserve the selected request and the queue partition', () => {
  let s = inbox(queue);
  let seed = 0x76543210;
  for (let i=0; i<500; i++) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    const n = seed % 40;
    if (n === 32) continue;
    const change = { ...thread(n, Boolean(seed & 128)), updated_at: seed % 10000 };
    s = reduce(s, { type: 'THREAD_UPSERT', thread: change });
    const list = visibleThreads(s);
    const requests = list.filter(isRequest);
    assert.equal(list.length,40);
    assert.deepEqual(list.slice(0,requests.length),requests);
    assert.equal(s.activeThreadId,'t-32');
    assert.equal(list[s.selectedIndex].id, 't-32');
  }
});

const fields = [
  { kind: 'choice', id:'target', label:'Deploy?', options:['Yes','No'], required:true },
  { kind: 'text', id:'why', label:'Note' },
  { kind: 'confirm', id:'ok', label:'Confirm' },
];
const form = { id:'a', fields, artifact_rev:3, server_rev:5, kind:'form' };
test('required confirmation can be declined deliberately, never by omission', () => {
  const request = { ...form, fields: [{ ...fields[2],required:true }] };
  assert.equal(validateFormSubmission(request, {}).ok, false);
  assert.equal(validateFormSubmission(request, {ok:null}).ok, false);
  const refusal=validateFormSubmission(request, {ok:false});
  assert.equal(refusal.ok, true);
  assert.equal(refusal.payload.human_confirmed,false);
  assert.equal(refusal.payload.answers.ok,false);
  assert.equal(validateFormSubmission(request,{ok:true}).payload.human_confirmed,true);
});

test('a choice is not consent, even when it says Yes', () => {
  for (const target of ['Yes','No']) {
    const result = validateFormSubmission({ ...form, fields:fields.slice(0,1) }, {target});
    assert.equal(result.payload.human_confirmed, false);
    assert.equal(result.payload.artifact_rev, 3);
  }
  assert.equal(validateFormSubmission(form,{target:'No',ok:false}).payload.human_confirmed,false);
});

test('a receipt uses literal values, including false, zero, punctuation and line breaks', () => {
  const schema = [...fields,{id:'num',label:'Count',kind:'scale'},{id:'tags',kind:'multi',label:'Tags'}];
  const answers = {target:'No',why:'<stage>\nnext',ok:false,num:0,tags:['one, two','three']};
  assert.deepEqual(answerRows(schema,answers).map(r=>r.values),[['No'],[answers.why],['Decline'],['0'],['one, two','three']]);
  assert.deepEqual(answerRows(fields,{target:'No'}),[{label:'Deploy?',values:['No']}]);
});

test('same-revision drafts survive navigation, changed scope retains only equivalent answers, never consent', () => {
  dropDrafts();
  const values = { target:'No', why:'review', ok:true };
  saveDraft(form,values);
  assert.deepEqual(draftFor(form).values,values);
  const revised = {...form, artifact_rev:4,fields:[{...fields[0],label:'Publish?'},...fields.slice(1)]};
  const draft = draftFor(revised);
  assert.equal(draft.changed,true);
  assert.deepEqual(draft.values,{why:'review'});
  assert.deepEqual(draftFor({...form,id:'b'}).values,{});
  dropDrafts('a');
  assert.deepEqual(draftFor(form).values,{});
});

test('a past revision cannot prefill or authorize a new one', () => {
  const raw={artifact:{id:'a',kind:'form',current_rev:3},revision:{rev:3,payload:{fields}}};
  const prior={artifact_rev:2,created_at:10,answers:{ok:true}};
  const current={artifact_rev:3,created_at:20,answers:{target:'No'}};
  const read=answers=>normalizeArtifact(raw,{answersEnvelope:{server_rev:6,answers}});
  assert.deepEqual(read([prior]).answers,{});
  assert.equal(read([prior]).submittedAt,null);
  assert.deepEqual(read([current,prior]).answers,current.answers);
});

test('an outstanding load cannot put an old form back after a live revision or answer', async () => {
  const { supersededLoad } = await import('../src/decisions.js');
  const row = { ...thread(32), artifact_id:'a', artifact_rev:2, artifact_server_rev:4 };
  for (const change of [{artifact_id:'b'}, {artifact_id:null}, {artifact_rev:3}, {artifact_server_rev:5}]) {
    assert.ok(supersededLoad(row, {...row, ...change}));
  }
  assert.ok(!supersededLoad(row, {...row, updated_at:1501, message_count:1}));
});

test('thread refresh invalidates cached data when a different request replaces it', () => {
  const prior={...thread(33),artifact_id:'a',artifact:form};
  for(const change of [{artifact_id:'b'},{artifact_id:'a',artifact_rev:4},{artifact_id:'a',artifact_server_rev:6}]){
    const refreshed=reduce(inbox([prior]),{type:'THREADS_LOADED', threads:[{...thread(33),...change}]});
    assert.ok(!refreshed.threads[0].artifact);
  }
});

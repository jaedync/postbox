import { test } from "node:test";
import assert from "node:assert/strict";
import { createInitialState, reduce, visibleThreads, isRequest, nextRequest } from "../src/state.js";
import { normalizeArtifact } from "../src/api.js";
import { validateFormSubmission } from "../src/renderers.js";
import { answerRows, draftFor, saveDraft, dropDrafts, hasDrafts, holdDrafts, returnDrafts, stashDrafts, unstashDrafts } from "../src/decisions.js";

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

test('pending replies preserve later edits and a repeated shortcut cannot post twice', async () => {
  const { bindReply } = await import('../src/decisions.js');
  const calls = [];
  const handle = new Map();
  const listen = (name, cb) => handle.set(name, cb);
  const form = { addEventListener:listen };
  const input = { value:'', addEventListener:listen };
  const button = {};
  let pending;
  const errors = [];
  bindReply(form,input,button,{
    send: body => { calls.push(body); pending = Promise.withResolvers(); return pending.promise; },
    onError: err => errors.push(err.message),
  });
  const key = {ctrlKey:true,key:'Enter',preventDefault(){}};
  for (let i = 0; i < 36; i++) {
    input.value = 'Text ' + i;
    handle.get('input')();
    handle.get('keydown')({...key,repeat:true});
    handle.get('keydown')({...key,isComposing:true});
    assert.equal(calls.length,i);
    const done = handle.get('submit')(key);
    handle.get('keydown')(key);
    assert.equal(calls.length,i+1);
    assert.equal(button.disabled,true);
    if (i%2) { input.value = 'Follow up'; handle.get('input')(); }
    if (i%3) pending.resolve(); else pending.reject(new Error('Offline'));
    await done;
    assert.equal(input.value,i%2 ? 'Follow up' : i%3 ? '' : 'Text ' + i);
    assert.equal(button.disabled,input.value === '');
  }
  assert.equal(errors.length,12);
});

test('remounts share pending replies, not edits after a send or a user change', async () => {
  const { bindReply, hasDrafts } = await import('../src/decisions.js');
  dropDrafts();
  const request = Promise.withResolvers();
  let count = 0;
  const mount = (threadId = 'first') => {
    const handlers = {};
    const editor = {value: '', addEventListener(name, cb) { handlers[name] = cb; }};
    const button = {};
    bindReply(editor, editor, button, {threadId, send: () => { count++; return request.promise; }, onError:assert.fail});
    return {editor, button, write(value) {editor.value = value; handlers.input();}, send: () => handlers.submit({preventDefault(){}})};
  };
  const past = mount();
  past.write('Before');
  const flight = past.send();
  assert.ok(hasDrafts());
  assert.equal(mount('second').editor.value, '');
  const next = mount();
  assert.equal(next.editor.value, 'Before');
  assert.ok(next.button.disabled);
  const repeated = next.send();
  next.write('After');
  request.resolve();
  await Promise.all([flight, repeated]);
  assert.equal(count, 1);
  assert.equal(next.button.disabled, false);
  assert.equal(mount().editor.value, 'After');
  dropDrafts();
  assert.equal(hasDrafts(), false);
  assert.equal(mount().editor.value, '');
});

test('a failed reply remains visible on return to the original topic', async () => {
  const { bindReply } = await import('../src/decisions.js');
  dropDrafts();
  const pending = Promise.withResolvers();
  function mount(threadId) {
    const handlers = {};
    const editor = {value:'', addEventListener(name, fn) { handlers[name] = fn; }};
    const display = e => {editor.error=e.message;};
    bindReply(editor,editor,{}, {threadId,send:()=>pending.promise,onError:display,onRestoreError:display});
    return {editor,handlers};
  }
  const a = mount('a');
  a.editor.value = 'Save my place';
  a.handlers.input();
  const flight = a.handlers.submit({preventDefault(){}});
  const b = mount('b');
  pending.reject(new Error('Try again'));
  await flight;
  assert.equal(b.editor.error,undefined);
  const back = mount('a');
  assert.equal(back.editor.value,'Save my place');
  assert.equal(back.editor.error,'Try again');
  dropDrafts();
});

test('reply transitions preserve later input and permit only one pending send', async () => {
  const { transitionReply } = await import('../src/decisions.js');
  let state = { tag: 'Editing', text: '' };
  let text = '', pending = false, edited = false, seed = 184;
  for (let i = 0; i < 2048; i++) {
    seed = (Math.imul(1664525, seed) + 1013904223) >>> 0;
    const type = ['input', 'submit', 'input', 'saved', 'failed', 'submit', 'mount'][seed % 7];
    const value = ['', 'Again', 'Again', 'Other', ' '][seed % 5];
    if (type === 'input') {
      text = value;
      edited = true;
    } else if (type === 'submit' && !pending && text.trim()) {
      pending = true;
      edited = false;
    } else if (pending && (type === 'saved' || type === 'failed')) {
      if (type === 'saved' && !edited) text = '';
      pending = false;
    }
    state = transitionReply(state, {type, value, editor: i});
    assert.equal(state.text, text);
    assert.equal(state.tag, pending ? 'Sending' : 'Editing');
    if (!pending) assert.equal(state.editor, undefined);
  }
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

test('answers wait through a sign-in for the same person and for nobody else', () => {
  const form = { id: 'held', artifact_rev: 1, server_rev: 0, fields: [{ id: 'why', kind: 'text' }] };
  const start = () => { dropDrafts(); saveDraft(form, { why: 'typed' }); };
  start();
  holdDrafts('ana');
  assert.equal(hasDrafts(), true, 'an update of the page must not lose the answers that wait');
  assert.deepEqual(draftFor(form).values, {}, 'nobody reads the answers before a sign-in');
  holdDrafts(null);
  assert.equal(returnDrafts(owner => owner === 'ana'), true);
  assert.deepEqual(draftFor(form).values, { why: 'typed' });
  assert.equal(returnDrafts(() => true), false, 'the answers come back once');
  start();
  holdDrafts('ana');
  assert.equal(returnDrafts(owner => owner === 'ben'), false);
  assert.equal(returnDrafts(owner => owner === 'ana'), false, 'another person ends the wait');
  start();
  holdDrafts(null);
  assert.equal(returnDrafts(() => true), false, 'answers without a known writer do not wait');
  start();
  holdDrafts('ana');
  dropDrafts();
  assert.equal(returnDrafts(() => true), false, 'a sign-out forgets the answers');
});

test('answers go to the next page of the tab, without a consent and only for their writer', () => {
  const kept = new Map();
  const storage = { getItem: key => kept.get(key) ?? null, setItem: (key, value) => kept.set(key, value), removeItem: key => kept.delete(key) };
  const form = { id: 'moved', artifact_rev: 1, server_rev: 0, fields: [{ id: 'why', kind: 'text' }, { id: 'ok', kind: 'confirm' }] };
  const isAna = owner => owner.handle === 'ana';
  const leave = () => { dropDrafts(); saveDraft(form, { why: 'typed', ok: true }, 'More'); stashDrafts({ handle: 'ana' }, storage); dropDrafts(); };
  leave();
  unstashDrafts(storage);
  assert.equal(kept.size, 0, 'only one page has the answers');
  assert.deepEqual(draftFor(form).values, {}, 'the reader is not known yet');
  assert.equal(returnDrafts(isAna), true);
  assert.deepEqual([draftFor(form).values, draftFor(form).feedback], [{ why: 'typed' }, 'More']);
  assert.deepEqual(draftFor({ ...form, artifact_rev: 2 }).values, { why: 'typed' }, 'a new version of the form still knows its questions');
  leave();
  unstashDrafts(storage);
  stashDrafts(null, storage);
  assert.equal(kept.size, 1, 'a page without a sign-in gives them on');
  dropDrafts();
  unstashDrafts(storage);
  assert.equal(returnDrafts(owner => owner.handle === 'ben'), false);
  assert.equal(hasDrafts(), false);
  leave();
  stashDrafts({ handle: 'ana' }, storage);
  assert.equal(kept.size, 0, 'a page without drafts leaves nothing behind');
  unstashDrafts(storage);
  assert.equal(returnDrafts(() => true), false);
});

test('free feedback stays separate from a named answer in drafts, edits and history', () => {
  const request = { ...form, fields: [{kind:'text',id:'feedback',label:'Test outcome'}] };
  const answers = {feedback:'Not ready'};
  saveDraft(request, answers, 'Please retry.');
  assert.equal(draftFor(request).feedback,'Please retry.');
  // The reader sees the text in the box again, and can change it before it goes out.
  assert.equal(draftFor({...request,artifact_rev:4}).feedback,'Please retry.','a new revision keeps what the reader wrote');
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

test('a reply waits through a sign-in, and a consent does not', async () => {
  const { bindReply } = await import('../src/decisions.js');
  const mount = text => {
    const handlers = {};
    const input = { value: '', addEventListener(name, fn) { handlers[name] = fn; } };
    bindReply({ addEventListener() {} }, input, {}, { threadId: 't-1', send: async () => {} });
    if (text != null) { input.value = text; handlers.input(); }
    return input;
  };
  const form = { id: 'held', artifact_rev: 1, server_rev: 0, fields: [{ id: 'why', kind: 'text' }, { id: 'ok', type: 'confirm' }] };
  dropDrafts();
  mount('Not sent yet');
  holdDrafts('ana');
  assert.equal(mount().value, '', 'nobody reads the reply before a sign-in');
  assert.equal(returnDrafts(owner => owner === 'ana'), true, 'a reply alone also waits');
  assert.equal(mount().value, 'Not sent yet');
  dropDrafts();
  saveDraft(form, { why: 'typed', ok: true });
  holdDrafts('ana');
  returnDrafts(() => true);
  assert.deepEqual(draftFor(form).values, { why: 'typed' });
  dropDrafts();
  assert.equal(mount().value, '');
});

test('the page hears that a reply without an answer came, so that its recipient can end with it', async () => {
  const { bindReply, settleReplies } = await import('../src/decisions.js');
  const handlers = {};
  const input = { value: '', addEventListener(name, fn) { handlers[name] = fn; } };
  const came = [];
  const shows = messages => settleReplies([{ id: 't-9', message_count: messages.length, messages }], 'ana', id => came.push(id));
  dropDrafts();
  shows([]);
  bindReply({ addEventListener(name, fn) { handlers[name] = fn; } }, input, {}, { threadId: 't-9', send: () => new Promise(() => {}) });
  input.value = 'Go on';
  handlers.input();
  void handlers.submit({ preventDefault() {} });
  holdDrafts('ana');
  returnDrafts(() => true);
  shows([]);
  assert.deepEqual(came, []);
  shows([{ id: 'm-1', via: 'human', author_handle: 'ana', body: 'Go on', created_at: Date.now() / 1000 }]);
  assert.deepEqual(came, ['t-9']);
  dropDrafts();
  settleReplies([], undefined);
});

test('a reply takes its recipient along, also through a page that shows no recipient', async () => {
  const { bindReply } = await import('../src/decisions.js');
  const kept = new Map();
  const storage = { getItem: key => kept.get(key) ?? null, setItem: (key, value) => kept.set(key, value), removeItem: key => kept.delete(key) };
  const type = (threadId, text) => {
    const handlers = {};
    const input = { value: '', addEventListener(name, fn) { handlers[name] = fn; } };
    bindReply({ addEventListener() {} }, input, {}, { threadId, send: async () => {} });
    const write = value => { input.value = value; handlers.input(); };
    write(text);
    return write;
  };
  const isAna = owner => owner === 'ana';
  const come = () => { const back = []; dropDrafts(); unstashDrafts(storage); assert.equal(returnDrafts(isAna, (...choice) => back.push(choice)), true); return back; };
  dropDrafts();
  type('t-1', 'For noor');
  type('t-2', 'For nobody yet');
  const inMail = id => (id === 't-1' ? 'noor@desk' : null);
  stashDrafts('ana', storage, inMail);
  assert.deepEqual(come(), [['t-1', 'noor@desk']]);
  stashDrafts('ana', storage); // The channels have no recipient of their own.
  assert.deepEqual(come(), [['t-1', 'noor@desk']]);
  stashDrafts('ana', storage, id => (id === 't-1' ? 'post' : null));
  assert.deepEqual(come(), [['t-1', 'post']], 'the last choice counts');
  // Mail knows that this text has no recipient any more, and an empty box ends the one of the text before.
  stashDrafts('ana', storage, () => null);
  assert.deepEqual(come(), []);
  stashDrafts('ana', storage, inMail);
  come();
  const again = type('t-1', '');
  again('A new text');
  stashDrafts('ana', storage);
  assert.deepEqual(come(), []);
  holdDrafts('ana', inMail);
  const back = [];
  assert.equal(returnDrafts(owner => owner === 'ben', (...choice) => back.push(choice)), false);
  assert.deepEqual(back, [], 'another person gets no recipient');
  dropDrafts();
});

// One tab with Mail and the channels, and a hub that can lose a request or its answer.
async function mailTab() {
  const { bindReply, settleReplies } = await import('../src/decisions.js');
  const kept = new Map();
  const storage = { getItem: key => kept.get(key) ?? null, setItem: (key, value) => kept.set(key, value), removeItem: key => kept.delete(key) };
  const ana = { handle: 'ana' };
  const posts = [];
  let answer = null;
  let box = null;
  let fail = null;
  const told = [];
  const mount = () => {
    const handlers = {};
    const input = { value: '', addEventListener(name, fn) { handlers[name] = fn; } };
    const send = text => {
      if (answer !== 'request lost' && answer !== 'refused') posts.push({ id: 'm-' + posts.length, via: 'human', author_handle: 'ana', body: text, created_at: Date.now() / 1000 });
      return { fine: async () => {}, 'fails late': () => new Promise((_done, reject) => { fail = () => reject(new TypeError('Load failed')); }), refused: async () => { throw Object.assign(new Error('Gone'), { status: 409 }); }, 'never answers': () => new Promise(() => {}) }[answer]?.() ?? Promise.reject(new TypeError('Load failed'));
    };
    bindReply({ addEventListener(name, fn) { handlers[name] = fn; } }, input, {}, { threadId: 't-1', send, onError: () => told.push('error'), onSaved: () => told.push('saved') });
    box = { input, handlers };
  };
  const settled = () => new Promise(done => setImmediate(done));
  dropDrafts();
  settleReplies([], 'ana'); // The page of the test before is gone.
  mount();
  return {
    kept, storage, posts, told,
    text: () => box.input.value,
    type(text) { box.input.value = text; box.handlers.input(); },
    async send(how) { answer = how; void box.handlers.submit({ preventDefault() {} }); await settled(); },
    /** The request that waits fails now. */
    async fail() { fail?.(); fail = null; await settled(); },
    /** Mail opens again, and it does not know its reader yet. */
    leave() { stashDrafts(ana, storage); dropDrafts(); unstashDrafts(storage); mount(); },
    /** The page knows its reader, and it draws its boxes again. */
    signsIn() { if (returnDrafts(writer => writer.handle === 'ana')) mount(); },
    /** The list has the count of the posts, and the posts and the name of the reader come later. */
    rows: () => settleReplies([{ id: 't-1', message_count: posts.length }], undefined),
    /** The reader opens the channels, and then Mail again. */
    around() {
      for (let page = 0; page < 2; page += 1) {
        stashDrafts(ana, storage);
        dropDrafts();
        unstashDrafts(storage);
        returnDrafts(writer => writer.handle === 'ana');
        assert.equal(kept.size, 0);
      }
      settleReplies([], 'ana'); // The new page has no topics yet.
      mount();
    },
    hears(messages = [...posts], message_count = messages.length) { settleReplies([{ id: 't-1', message_count, messages }], 'ana'); },
  };
}

test('a reply without an answer stays in its box until its topic shows it', async () => {
  const cases = [
    ['never answers', 'the page left before the answer'],
    ['answer lost', 'the browser stopped the request before the page left'],
  ];
  for (const [how, why] of cases) {
    const tab = await mailTab();
    tab.type('Delete the old one');
    await tab.send(how);
    tab.around();
    assert.equal(tab.text(), 'Delete the old one', why);
    assert.equal(hasDrafts(), true, 'a new release waits for this text');
    tab.around();
    const [mine] = tab.posts;
    tab.hears([{ ...mine, created_at: mine.created_at - 3600 }, { ...mine, author_handle: 'ben' }, { ...mine, via: 'agent' }]);
    assert.equal(tab.text(), 'Delete the old one', 'old words, or the words of another one');
    tab.hears();
    assert.deepEqual([tab.text(), hasDrafts()], ['', false], why);
  }
  const tab = await mailTab();
  tab.type('Yes');
  await tab.send('answer lost');
  tab.type('Yes, and the new one');
  tab.around();
  tab.hears();
  assert.equal(tab.text(), 'Yes, and the new one', 'an edit makes it a new text');
  dropDrafts();
});

test('the same words a second time are a new reply', async () => {
  for (const how of ['request lost', 'refused']) {
    const tab = await mailTab();
    tab.type('Continue');
    await tab.send('fine');
    tab.hears(undefined, 0); // The posts can be newer than the count of their row.
    tab.type('Continue');
    await tab.send(how);
    tab.hears();
    assert.equal(tab.text(), 'Continue', how);
    tab.around();
    tab.hears();
    assert.equal(tab.text(), 'Continue', how + ', and the reader went to the channels');
    tab.type('');
    tab.around();
    tab.rows();
    tab.type('Continue');
    await tab.send(how);
    tab.hears();
    assert.equal(tab.text(), 'Continue', how + ', before the thread and the name of the reader loaded');
    await tab.send('answer lost');
    tab.hears();
    assert.equal(tab.text(), '', 'the second one came');
  }
});

test('a reply that its topic shows before the request fails leaves the box without an error', async () => {
  const tab = await mailTab();
  tab.type('Yes');
  await tab.send('fails late');
  tab.hears();
  assert.equal(tab.text(), 'Yes', 'the request is still open');
  await tab.fail();
  assert.deepEqual([tab.text(), tab.told, hasDrafts()], ['', ['saved'], false]);
  tab.type('No');
  await tab.send('answer lost');
  assert.deepEqual(tab.told, ['saved', 'error']);
  tab.hears();
  assert.deepEqual([tab.text(), tab.told], ['', ['saved', 'error', 'saved']], 'the editor can take its error away');
});

test('a second try keeps the time of the first one', async (t) => {
  const tab = await mailTab();
  const start = Date.now();
  t.mock.method(Date, 'now', () => start);
  tab.type('Yes');
  await tab.send('answer lost');
  t.mock.method(Date, 'now', () => start + 3_600_000);
  await tab.send('refused');
  assert.equal(tab.text(), 'Yes');
  tab.hears();
  assert.equal(tab.text(), '', 'the first one came an hour ago');
});

const picker = seed => list => { // mulberry32
  let n = (seed = (seed + 0x6D2B79F5) | 0);
  n = Math.imul(n ^ (n >>> 15), n | 1);
  n ^= n + Math.imul(n ^ (n >>> 7), n | 61);
  return list[((n ^ (n >>> 14)) >>> 0) % list.length];
};

test('no order of sends, page changes and lost answers loses a reply or shows a sent one as unsent', async () => {
  const pick = picker(7);
  const ends = new Set();
  for (let run = 0; run < 1000; run += 1) {
    const tab = await mailTab();
    const steps = [];
    let wrote = ''; // What the box must show.
    let tried = null; // The last words without an answer, and the posts of the hub before their first try.
    let shown = [];
    let listed = 0; // The count of posts that the page knows.
    let waits = null;
    const settle = () => {
      if (!waits && !wrote) tried = null; // The reader is done with that reply.
      if (waits || !tried || !shown.some(post => post.body === tried.words && !tried.before.includes(post))) return;
      if (wrote === tried.words) wrote = '';
      tried = null;
    };
    const see = () => { shown = [...tab.posts]; listed = shown.length; settle(); };
    for (let step = 0; step < 14; step += 1) {
      const move = pick(['type', 'send', 'around', 'hears', 'type', 'send', 'late page', 'fail', 'hears']);
      if (move === 'type') {
        wrote = pick(['Yes', 'No', 'Text ' + step, '']);
        tab.type(wrote);
        if (!waits && !wrote) tried = null;
        steps.push(wrote || 'empty');
      } else if (move === 'send') {
        if (waits || !wrote) continue;
        const how = pick(['fine', 'refused', 'request lost', 'answer lost', 'never answers', 'fails late', 'fails late']);
        const again = tried?.words === wrote;
        if (!again) tried = { words: wrote, before: tab.posts.slice(0, listed) };
        await tab.send(how);
        steps.push(how);
        if (how === 'fine') { [wrote, tried] = ['', null]; tab.hears(); see(); } // Mail shows the post that it sent.
        if (how === 'refused' && !again) tried = null;
        if (how === 'never answers' || how === 'fails late') waits = how;
        settle();
      } else if (move === 'around' || move === 'late page') {
        tab.around();
        [waits, shown] = [null, []];
        settle();
        // The composer can come before the posts of its topic and the name of the reader. The row has the count.
        if (move === 'around') { tab.hears(); see(); } else { tab.rows(); listed = tab.posts.length; }
        steps.push(move);
      } else {
        await tab[move]();
        if (move === 'hears') see();
        else if (waits === 'fails late') { waits = null; settle(); }
        steps.push(move);
      }
      assert.equal(tab.text(), wrote, 'run ' + run + ': ' + steps.join(', '));
    }
    ends.add(wrote === '');
  }
  assert.equal(ends.size, 2, 'some replies came, and some did not');
  dropDrafts();
});

test('an edit and its undo are the same reply, and the same words later are a new one', async () => {
  const tab = await mailTab();
  tab.type('Yes');
  await tab.send('answer lost');
  tab.type('Yes ');
  tab.type('Yes');
  tab.hears();
  assert.equal(tab.text(), '');
  tab.type('No');
  await tab.send('answer lost');
  tab.type('Wait');
  tab.hears();
  assert.equal(tab.text(), 'Wait');
  tab.type('No');
  tab.hears();
  assert.equal(tab.text(), 'No', 'the thread showed the first one before');
  dropDrafts();
});

test('a text that the reader wrote before the page knew the name joins the text of the page before', async () => {
  const tab = await mailTab();
  tab.type('From the page before');
  tab.leave();
  tab.type('Hi');
  tab.signsIn();
  assert.equal(tab.text(), 'From the page before\n\nHi');
  tab.leave();
  tab.type('Hi');
  void tab.send('never answers');
  tab.signsIn();
  assert.equal(tab.text(), 'From the page before\n\nHi', 'and stays after a send');
  dropDrafts();
});

test('a box that the reader emptied forgets its reply, and the same words later are a new one', async () => {
  for (const when of ['after the send', 'during the send']) {
    const tab = await mailTab();
    tab.type('Yes');
    await tab.send(when === 'after the send' ? 'answer lost' : 'fails late');
    tab.type('');
    await tab.fail();
    tab.hears();
    tab.type('Yes');
    tab.hears();
    assert.equal(tab.text(), 'Yes', when);
    await tab.send('request lost');
    tab.hears();
    assert.deepEqual([tab.text(), tab.told.at(-1)], ['Yes', 'error'], when);
    dropDrafts();
  }
});

test('the text of the page before replaces no words that are on their way', async () => {
  for (const [how, box] of [['fine', 'Old text'], ['request lost', 'Old text\n\nHi'], ['fails late', 'Old text\n\nHi']]) {
    const tab = await mailTab();
    tab.type('Old text');
    tab.leave();
    tab.type('Hi');
    const sent = tab.send(how);
    tab.signsIn();
    await sent;
    assert.equal(how === 'fails late' ? tab.text() : 'Old text', 'Old text', 'the words on their way are not in the box');
    await tab.fail();
    assert.equal(tab.text(), box, how);
    dropDrafts();
  }
  const tab = await mailTab();
  tab.type('Old text');
  tab.leave();
  tab.type('Hi');
  const sent = tab.send('fine');
  tab.type('Follow up');
  tab.signsIn();
  await sent;
  assert.equal(tab.text(), 'Old text\n\nFollow up');
  tab.leave();
  tab.type('Hi');
  await tab.send('never answers');
  tab.signsIn();
  tab.leave();
  tab.signsIn();
  assert.equal(tab.text(), 'Old text\n\nFollow up\n\nHi', 'the page went before the answer');
  dropDrafts();
});

test('a reply that came leaves the box also when the reader wrote before the page knew its reader', async () => {
  const same = await mailTab();
  same.type('Go');
  await same.send('answer lost');
  same.leave();
  same.type('Go');
  same.signsIn();
  same.hears();
  assert.equal(same.text(), '');
  const other = await mailTab();
  other.type('Old text');
  other.leave();
  other.type('Hi');
  const sent = other.send('answer lost');
  other.signsIn();
  await sent;
  assert.equal(other.text(), 'Old text\n\nHi');
  other.hears();
  assert.equal(other.text(), 'Old text', 'the thread shows the words that went out');
  dropDrafts();
});

test('the same words before the page knows its reader are two replies', async () => {
  const tab = await mailTab();
  tab.type('Continue');
  await tab.send('fine');
  const [first] = tab.posts;
  const { settleReplies } = await import('../src/decisions.js');
  settleReplies([{ id: 't-1', message_count: 0, messages: [first] }], undefined);
  tab.type('Continue');
  await tab.send('request lost');
  tab.hears([first], 0);
  assert.equal(tab.text(), 'Continue');
  dropDrafts();
});

test('no order of page changes, sign-ins and lost requests loses a word', async () => {
  const pick = picker(11);
  for (let run = 0; run < 1000; run += 1) {
    const tab = await mailTab();
    const steps = [];
    const words = [];
    let known = true;
    for (let step = 0; step < 12; step += 1) {
      const move = pick(['adds', 'adds', 'send', 'send', 'leave', 'signsIn', 'signsIn', 'hears', 'fail']);
      const how = pick(['fine', 'refused', 'request lost', 'answer lost', 'never answers', 'fails late']);
      if (move === 'adds') {
        words.push('w' + step + '.');
        tab.type([tab.text(), words.at(-1)].filter(Boolean).join(' '));
      } else if (move === 'send') await tab.send(how);
      else if (move === 'hears') { if (known) tab.hears(); else tab.rows(); }
      else if (move === 'leave') { if (known) tab.leave(); known = false; }
      else if (move === 'signsIn') { tab.signsIn(); known = true; }
      else await tab.fail();
      steps.push(move === 'send' ? how : move);
    }
    tab.signsIn();
    tab.leave(); // A request that never ends gives its words back here.
    tab.signsIn();
    const kept = [tab.text(), ...tab.posts.map(post => post.body)].join(' ');
    assert.deepEqual(words.filter(word => !kept.includes(word)), [], 'run ' + run + ': ' + steps.join(', '));
  }
  dropDrafts();
});

test('an answer before the page knows its reader joins the answers of the page before', () => {
  const fields = [{ id: 'why', kind: 'text' }, { id: 'size', kind: 'scale', min: 1 }, { id: 'more', kind: 'text' }, { id: 'ok', kind: 'confirm' }];
  const form = { id: 'joined', artifact_rev: 1, server_rev: 0, fields };
  dropDrafts();
  saveDraft(form, { why: 'A long answer', size: 4, more: 'Before', ok: true }, 'Old note');
  holdDrafts('ana');
  saveDraft(form, { why: '', size: 1, more: 'After', ok: null });
  assert.equal(returnDrafts(() => true), true);
  assert.deepEqual([draftFor(form).values, draftFor(form).feedback], [{ why: 'A long answer', size: 4, more: 'Before\n\nAfter', ok: null }, 'Old note']);
  holdDrafts('ana');
  saveDraft(form, { why: 'A long answer', size: 2, more: '', ok: null }, 'New note');
  returnDrafts(() => true);
  assert.deepEqual([draftFor(form).values, draftFor(form).feedback], [{ why: 'A long answer', size: 2, more: 'Before\n\nAfter', ok: null }, 'Old note\n\nNew note']);
  dropDrafts();
  saveDraft(form, { why: 'A long answer', size: 4, more: '', ok: null });
  holdDrafts('ana');
  const changed = { ...form, artifact_rev: 2, fields: [{ id: 'why', kind: 'text', label: 'Why not?' }, ...fields.slice(1)] };
  saveDraft(changed, { why: '', size: 1, more: 'x', ok: null });
  returnDrafts(() => true);
  assert.deepEqual(draftFor(changed).values, { why: '', size: 4, more: 'x', ok: null }, 'another question takes no old answer');
  dropDrafts();
});

test('a sign-out leaves no text of Mail or the channels in the tab', async () => {
  const { forgetStash } = await import('../src/decisions.js');
  const tab = await mailTab();
  tab.kept.set('postbox.channel_boxes.v1', '{}');
  tab.type('A secret half post');
  stashDrafts({ handle: 'ana' }, tab.storage);
  assert.equal(tab.kept.size, 2);
  forgetStash(tab.storage);
  assert.equal(tab.kept.size, 0);
  dropDrafts();
});

// What the page knows: the live list, the Trash and the open view.
const workspace = (row, options = {}) => ({ threads: row ? [row] : [], trashedThreads: [], view: { tag: 'Mail' }, listLoaded: true, ...options });
const asked = (row = {}) => ({
  id: 't', artifact_id: 'a', artifact_rev: 3, artifact_server_rev: 5,
  record: { state: { phase: 'inbox' }, approval: { pending: true } },
  delivery: { stage: 'waiting_human', artifact_id: 'a' }, ...row,
});
const answered = { record: { state: { phase: 'waiting_agent' }, approval: { pending: false } }, artifact_server_rev: 6 };

test('a draft holds an update while its request can still take the answer', () => {
  dropDrafts();
  const request = { ...form, thread_id: 't' };
  saveDraft(request, { why: 'typed' });
  const open = [
    ['the open request', asked()],
    ['a new revision, which gives the draft back', asked({ artifact_rev: 4, artifact_server_rev: 6 })],
    ['a snoozed request', asked({ record: { state: { phase: 'snoozed' }, approval: { pending: true } } })],
    ['a new question on the same form after an answer', asked({ artifact_server_rev: 7, artifact_rev: 4 })],
    ['a change of the reader to their own sent answer', asked({ ...answered, artifact_server_rev: 5, delivery: { stage: 'sent', artifact_id: 'a' } })],
    ['a change of a sent answer after the topic closed', asked({ ...answered, record: { state: { phase: 'settled' } }, artifact_server_rev: 5, delivery: { stage: 'picked_up', artifact_id: 'a' } })],
    ['the open request below a report', asked({ artifact_id: 'b', artifact_kind: 'markdown' })],
    ['an answer that the reader changes in the thread', asked({ ...answered, artifact: { id: 'a', editing: true }, delivery: { stage: 'delivered', artifact_id: 'a' } })],
  ];
  for (const [name, row] of open) assert.equal(hasDrafts(workspace(row)), true, name);
  assert.equal(hasDrafts(workspace(null, { listLoaded: false })), true, 'the page has no list yet');
  assert.equal(hasDrafts(workspace(null, { view: { tag: 'Artifact', id: 'a' } })), true, 'the form is on the screen');
  assert.deepEqual(draftFor(request).values, { why: 'typed' });
  dropDrafts();
  saveDraft({ ...form, thread_id: null }, { why: 'typed' });
  assert.equal(hasDrafts(workspace(null)), true, 'a form without a topic has no row that can close it');
  dropDrafts();
});

test('a change of a sent answer holds an update below a report, and not after another request', () => {
  dropDrafts();
  saveDraft({ ...form, thread_id: 't', editing: true }, { why: 'typed' });
  const sent = { ...answered, delivery: { stage: 'sent', artifact_id: 'a' } };
  assert.equal(hasDrafts(workspace(asked({ ...sent, artifact_id: 'b', artifact_kind: 'markdown' }))), true);
  assert.equal(hasDrafts(workspace(asked({ ...sent, artifact_id: 'b', artifact_kind: 'form' }))), false);
  dropDrafts();
});

test('a draft of a closed request does not hold an update, and stays for the reader', () => {
  dropDrafts();
  const request = { ...form, thread_id: 't' };
  saveDraft(request, { why: 'typed' });
  const closed = [
    ...['sent', 'delivered', 'picked_up'].map((stage) => [stage, workspace(asked({ ...answered, delivery: { stage, artifact_id: 'a' } }))]),
    ['settled', workspace(asked({ record: { state: { phase: 'settled' }, approval: { pending: false } } }))],
    ['deleted', workspace(null)],
    ['in the Trash', workspace(asked(), { threads: [], trashedThreads: [asked({ trashed_at: 1 })] })],
    ['answered on another device, below a report', workspace(asked({ ...answered, artifact_id: 'b', artifact_kind: 'markdown', delivery: { stage: 'sent', artifact_id: 'a' } }))],
    ['replaced by another request', workspace(asked({ artifact_id: 'b', artifact_kind: 'form', delivery: { stage: 'waiting_human', artifact_id: 'b' } }))],
  ];
  for (const [name, now] of closed) assert.equal(hasDrafts(now), false, name);
  assert.equal(hasDrafts(), true, 'the text itself is not dropped');
  assert.deepEqual(draftFor(request).values, { why: 'typed' });
  // One open draft is enough.
  saveDraft({ ...form, id: 'other', thread_id: 'u' }, { why: 'typed' });
  assert.equal(hasDrafts(workspace(asked({ id: 'u', artifact_id: 'other', delivery: null }))), true);
  dropDrafts();
});

test('the text of each editor that keeps a draft counts one time, so its topic can end the wait of an update', async () => {
  const { isStoredEditor } = await import('../src/decisions.js');
  const { hasUnsavedFormDraft } = await import('../src/ui-version.js');
  const page = (parent) => {
    const area = { value: 'My text', closest: (selector) => selector.split(',').some(part => part.trim() === parent) ? {} : null };
    return { querySelectorAll: () => [area] };
  };
  for (const parent of ['.postbox-form', '.forum-composer', '.agent-forum-composer']) {
    assert.equal(hasUnsavedFormDraft(page(parent), isStoredEditor), false, parent);
  }
  assert.equal(hasUnsavedFormDraft(page('.artifact-comment'), isStoredEditor), true, 'no draft keeps this text');
});

test('answers that wait for a sign-in hold an update, and a reply holds it until its topic is gone', async () => {
  const { bindReply } = await import('../src/decisions.js');
  dropDrafts();
  saveDraft({ ...form, thread_id: 't' }, { why: 'typed' });
  holdDrafts('ana');
  assert.equal(hasDrafts(workspace(null)), true);
  dropDrafts();
  const handlers = {};
  const editor = { value: '', addEventListener(name, fn) { handlers[name] = fn; } };
  const sent = Promise.withResolvers();
  bindReply(editor, editor, {}, { threadId: 't', send: () => sent.promise, onError: assert.fail });
  editor.value = 'My reply';
  handlers.input();
  assert.equal(hasDrafts(workspace(asked({ record: { state: { phase: 'settled' } } }))), true, 'a closed topic still takes a reply');
  assert.equal(hasDrafts(workspace(null)), false);
  const flight = handlers.submit({ preventDefault() {} });
  assert.equal(hasDrafts(workspace(null)), true, 'the reply is on its way');
  sent.resolve();
  await flight;
  assert.equal(hasDrafts(workspace(null)), false);
  dropDrafts();
});

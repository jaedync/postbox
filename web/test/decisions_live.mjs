// cargo build --offline --bin postbox && node --test web/test/decisions_live.mjs
// As in webkit_check.mjs, PLAYWRIGHT_MODULE and WEBKIT_LAUNCHER are optional.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { EventEmitter, once } from "node:events";
import registerPostbox from '../../pi/src/index.mjs';
import { PostboxClient } from '../../pi/src/client.mjs';
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { join, resolve } from "node:path";
import { after, before, test } from "node:test";

const target = resolve(process.env.CARGO_TARGET_DIR || join(import.meta.dirname, "../../target"));
const binary = resolve(process.env.POSTBOX_BIN || join(target, "debug/postbox"));
let browser;

before(async () => {
  assert.ok(existsSync(binary), "Build postbox or set POSTBOX_BIN before running this test");
  mkdirSync(target, { recursive: true });
  const pw = await import(process.env.PLAYWRIGHT_MODULE || "playwright-core");
  browser = await (pw.default || pw).webkit.launch({ executablePath: process.env.WEBKIT_LAUNCHER });
});
after(() => browser?.close());

async function fixture(t) {
  const dir = mkdtempSync(join(target, "decisions-live-"));
  const password = randomBytes(24).toString("hex");
  const env = { HOME: dir, POSTBOX_ADMIN_PASSWORD: password };
  let hub, page;
  t.after(async () => {
    try {
      await page?.close();
    } finally {
      if (hub?.pid && hub.exitCode === null && hub.signalCode === null) {
        const exited = once(hub, "exit");
        hub.kill();
        await exited;
      }
      rmSync(dir, { recursive: true, force: true });
    }
  });
  const boot = spawnSync(binary, [
    "--data-dir", dir, "token", "bootstrap", "--principal", "owner", "--label", "live-test",
  ], { env, encoding: "utf8" });
  assert.equal(boot.status, 0, "Failed to bootstrap the isolated hub");
  const human = JSON.parse(boot.stdout).token;
  const socket = createServer().listen(0, "127.0.0.1");
  await once(socket, "listening");
  const addr = `127.0.0.1:${socket.address().port}`;
  await new Promise((done, fail) => socket.close(err => err ? fail(err) : done()));
  const origin = `http://${addr}`;
  hub = spawn(binary, ["serve", "--mode", "hub", "--addr", addr, "--data-dir", dir], {
    env, stdio: ["ignore", "pipe", "ignore"],
  });
  // Wait for the child to bind before sending any credentials to this port.
  const [banner] = await once(hub.stdout, "data", { signal: AbortSignal.timeout(10_000) });
  assert.ok(banner.toString().includes(`listening (mode=hub) on ${origin}`));
  async function api(path, body, token = agent) {
    const res = await fetch(origin + path, {
      method: body ? "POST" : "GET", redirect: "error", signal: AbortSignal.timeout(10_000),
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    assert.ok(res.ok, `${path} returned ${res.status}`);
    return res.json();
  }
  const { token: agent } = await api("/api/tokens", { scope: "agent", label: "editor" }, human);
  const { id } = await api("/api/threads", { slug: "review", title: "Review the draft" });
  let form;
  async function publish(field) {
    const { artifact, revision } = await api("/api/artifacts", {
      title: "Publication", kind: "form", thread_id: id, artifact_id: form?.id,
      payload: { fields: [{ id: "decision", required: true, ...field }] },
    });
    if (form) assert.equal(artifact.id, form.id);
    form = artifact;
    return revision;
  }
  async function ask(field) {
    const command = `/api/threads/${id}/command`;
    await api(command, { action: "claim" });
    const revision = await publish(field);
    await api(command, { action: "ask_human" });
    if (revision.rev === 1) await verify({ pending: true });
    return revision;
  }
  async function open() {
    page = await browser.newPage({ viewport: { width: 1280, height: 860 }, serviceWorkers: "block" });
    page.setDefaultTimeout(10_000);
    await page.route(url => url.origin !== origin, route => route.abort());
    await page.goto(origin + '/mail');
    // A Playwright fill error can contain the input value.
    try {
      await page.locator("#password-input").fill(password);
    } catch {
      throw new Error("Could not fill the hub sign-in form");
    }
    await page.getByRole("button", { name: "Sign in" }).click();
    await page.locator(".postbox-form").waitFor();
    const cookies = await page.context().cookies(origin);
    assert.ok(cookies.some(c => c.name === "postbox_session" && c.httpOnly));
    return page;
  }
  async function send(action = 'Submit') {
    const url = `${origin}/api/artifacts/${form.id}/answers`;
    const [res] = await Promise.all([
      page.waitForResponse(r => r.url() === url && r.request().method() === "POST"),
      page.getByRole('button', { name: action, exact: true }).click(),
    ]);
    assert.equal(res.status(), 200);
    const request = res.request();
    // WebKit hides Cookie here. The hub must accept the HttpOnly session without a bearer token.
    assert.ok(!(await request.headerValue("authorization")), "The browser must not send a bearer token");
    assert.equal(request.postDataJSON().artifact_rev, form.current_rev);
    await page.locator(".answer-receipt").waitFor();
    return res.json();
  }
  async function verify({ pending = false, approvedBy = null, saved = [] }) {
    const thread = (await api("/api/threads")).find(row => row.id === id);
    assert.deepEqual(thread.record.approval, { pending, approved_by: approvedBy });
    assert.equal(thread.record.state.phase, pending ? "inbox" : "waiting_agent");
    const { answers } = await api(`/api/artifacts/${form.id}/answers`);
    assert.deepEqual(
      answers.map(a => [a.via, a.artifact_rev, a.answers]),
      saved.map(([rev, decision]) => ["human", rev, { decision }]),
    );
  }
  const history = () => api('/api/artifacts/' + form.id + '/answers');
  function watchAnswer(seq) {
    const watch = spawnSync(binary, [
      'watch', '--server', origin, '--artifact', form.id, '--since', String(seq - 1),
      '--once', '--no-ack', '--format', 'text', '--timeout', '3s',
    ], { env: { HOME: dir, POSTBOX_TOKEN: agent }, encoding: 'utf8', timeout: 10_000 });
    assert.equal(watch.status, 0, 'The CLI could not read the saved answer');
    return watch.stdout;
  }
  const post = body => api('/api/threads/' + id + '/messages', {kind:'comment',body});
  const timeline = () => api('/api/threads/' + id + '/timeline');
  async function listener(name) {
    const {token} = await api('/api/tokens', {scope:'agent',label:name}, human);
    const client = new PostboxClient({baseUrl:origin, transport:'http', env:{}, homedir:dir,
      credentialsPath:null, socketPath:null, principal:name+'@lab', displayName:name, token});
    const hooks = {}, turns = [], errors = [], events = new EventEmitter();
    const ctx = { mode:'rpc', cwd:dir, sessionManager:{ getSessionId:()=>name, getSessionName:()=>name, getBranch:()=>[] } };
    registerPostbox({
      registerCommand() {}, registerTool() {}, appendEntry() {}, on(type,fn) { hooks[type]=fn; },
      sendMessage(message,options) { turns.push({message,options}); events.emit('turn'); },
    }, { client, onError:err=>errors.push(err.name) });
    await hooks.session_start({},ctx);
    let shutdown;
    return {client,turns,events,errors,close:()=>shutdown ??= hooks.session_shutdown({},ctx)};
  }
  return { ask, publish, open, send, verify, id, history, watchAnswer, post, timeline, listener };
}

async function receipt(page, label, value, revision) {
  const slip = page.locator(".answer-receipt");
  await slip.waitFor();
  assert.equal(await slip.locator("dt").innerText(), label);
  assert.equal(await slip.locator("dd").innerText(), value);
  assert.equal((await slip.locator(".receipt-saved span").innerText()).trim(), `Revision ${revision}`);
  assert.ok(Number.isFinite(Date.parse(await slip.locator(".receipt-saved time").getAttribute("datetime"))));
  assert.equal(await page.locator(".postbox-form").count(), 0);
}

test("No is a human answer, never an approval, including after reopening from All", async t => {
  const { ask, open, send, verify, id } = await fixture(t);
  const label = "Publish the draft?";
  await ask({ type: "choice", label, options: ["Yes", "No"] });
  const page = await open();
  await page.getByRole("radio", { name: "No", exact: true }).check();
  await send();
  await verify({ saved: [[1, "No"]] });
  await receipt(page, label, "No", 1);
  assert.doesNotMatch(await page.locator("body").innerText(), /\bapproved\b/i);
  await page.reload();
  await page.locator('[data-mail-filter="all"]').click();
  await page.locator(`[data-thread-id="${id}"] .thread-row-main`).click();
  await receipt(page, label, "No", 1);
  assert.doesNotMatch(await page.locator("body").innerText(), /\bapproved\b/i);
  assert.equal(await page.locator(".forum-post-human").count(), 0, "Do not print the saved answer twice");
});

const confirm = scope => ({ type: "confirm", label: `Publish ${scope}?`, statement: `I agree to publish ${scope}.` });

test('Agents and Mail receive the same live replies without replacing a pending draft', async t => {
  const { ask, open, send, post } = await fixture(t);
  await ask({type:'choice', label:'Publish?', options:['Yes','No']});
  const page = await open();
  await page.getByRole('radio', { name:'No', exact:true }).check();
  await send();
  await page.locator('#nav-agents-btn').click();
  const stream = page.locator('.agent-forum-stream');
  const input = page.locator('.agent-forum-input');
  await input.fill('Hold the next change.');
  for (const text of ['First report', 'Second report']) {
    await post(text);
    await stream.getByText(text, {exact:true}).waitFor();
    assert.equal(await input.inputValue(), 'Hold the next change.');
  }
  assert.equal(await stream.locator('.agent-forum-post-body').last().innerText(), 'Second report');
  await page.getByRole('button',{name:'Open in Mail'}).click();
  const reply = page.locator('.forum-composer textarea');
  assert.equal(await page.locator('.forum-post-body').last().innerText(),'Second report');
  assert.equal(await reply.inputValue(), 'Hold the next change.');
  const route = page.locator('.forum-composer .forum-recipient');
  assert.equal(await route.inputValue(), '', 'no listener must not silently post');
  await page.locator('.forum-composer button[type=submit]').click();
  await page.getByText(/Choose a listener or select Post only/).first().waitFor();
  assert.equal(await reply.inputValue(), 'Hold the next change.');
  await route.selectOption('post');
  await page.locator('.forum-composer button[type=submit]').click();
  for (const text of ['First report', 'Second report', 'Hold the next change.']) {
    await page.locator('.forum-stream').getByText(text, {exact:true}).waitFor();
  }
});

test('one nominated Pi session receives the whole browser burst in one follow-up', async t => {
  const {ask,open,send,id,listener,timeline}=await fixture(t);
  await ask({type:'choice',label:'Publish?',options:['Yes','No']});
  const first = await listener('reviewer');
  const other = await listener('designer');
  try {
    const reply = (peer,body) => peer.client.postMessage(id,{kind:'comment',body});
    await reply(other,'Design checked');
    await reply(first,'Review started');
    const page=await open();
    await page.getByRole('radio',{name:'No',exact:true}).check();
    await send();
    await page.locator('#nav-agents-btn').click();
    const select=page.locator('.agent-forum-composer .forum-recipient');
    await page.waitForFunction(()=>document.querySelector('.forum-recipient')?.value==='reviewer@lab');
    await select.selectOption('designer@lab');
    const input=page.locator('.agent-forum-input');
    const submit=page.locator('.agent-forum-submit');
    const seqs=[];
    for (const body of ['Check the legend','Check the scale','Report both']) {
      await input.fill(body);
      const saved = page.waitForResponse(r=>r.url().endsWith('/messages') && r.request().method()==='POST');
      await submit.click();
      const response=await saved;
      assert.equal(response.status(),201);
      const msg=await response.json();
      assert.equal(msg.notify_peer,'designer@lab');
      seqs.push(msg.event_seq);
      await page.locator('.agent-forum-post-body').getByText(body,{exact:true}).waitFor();
    }
    if (!other.turns.length) await once(other.events,'turn',{signal:AbortSignal.timeout(15000)});
    await page.getByText('Picked up by designer', {exact:true}).waitFor();
    assert.equal(first.turns.length,0);
    assert.equal(other.turns.length,1);
    const [{message,options}]=other.turns;
    assert.ok(options.triggerTurn && options.deliverAs==='steer');
    assert.deepEqual(message.details.seqs,seqs);
    assert.match(message.content,/Check the legend[\s\S]*Check the scale[\s\S]*Report both/);
    assert.deepEqual([...first.errors,...other.errors],[]);
    await input.fill('Keep this draft');
    // A delayed list response from before disconnect must not revive a listener.
    const held = new EventEmitter();
    await page.route('**/api/peers', async route => {
      const response = await route.fetch();
      held.emit('ready', () => route.fulfill({response}));
    },{times:1});
    const ready = once(held,'ready',{signal:AbortSignal.timeout(10000)});
    await reply(first,'Roster check');
    const [release] = await ready;
    await other.close();
    await page.waitForFunction(()=>document.querySelector('.forum-recipient')?.value==='');
    const delayed = page.waitForResponse('**/api/peers');
    await release();
    await (await delayed).finished();
    await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve()))));
    assert.equal(await select.inputValue(),'');
    await submit.click();
    await page.getByText(/This listener is unavailable/).waitFor();
    assert.equal(await input.inputValue(),'Keep this draft');
    assert.equal((await timeline()).messages.filter(m=>m.body==='Keep this draft').length,0);
  } finally {
    await first.close();
    await other.close();
  }
});

test('a disconnected listener can be replaced without reposting the saved message', async t => {
  const {ask,open,send,id,listener,timeline}=await fixture(t);
  await ask({type:'choice',label:'Publish?',options:['Yes','No']});
  const first=await listener('lead');
  const backup=await listener('proof');
  try {
    await backup.client.postMessage(id,{kind:'comment',body:'Proof ready'});
    await first.client.postMessage(id,{kind:'comment',body:'Lead ready'});
    const page=await open();
    await page.getByRole('radio',{name:'No',exact:true}).check();
    await send();
    await page.locator('#nav-agents-btn').click();
    await page.waitForFunction(()=>document.querySelector('.forum-recipient')?.value==='lead@lab');
    const input=page.locator('.agent-forum-input');
    const body='Confirm the units';
    await input.fill(body);
    const saved=page.waitForResponse(r=>r.url().endsWith('/messages') && r.request().method()==='POST');
    await page.locator('.agent-forum-submit').click();
    const msg=await (await saved).json();
    assert.ok(msg.delivery_id);
    await first.close();
    await input.fill('Keep my next draft');
    const recover=page.getByRole('button',{name:'Notify proof',exact:true});
    await recover.waitFor();
    const request=page.waitForRequest('**/notifications/reroute');
    await recover.click();
    assert.deepEqual((await request).postDataJSON(),{delivery_ids:[msg.delivery_id],notify_peer:'proof@lab'});
    await page.getByText('Picked up by proof',{exact:true}).waitFor({timeout:15000});
    if (!backup.turns.length) await once(backup.events,'turn',{signal:AbortSignal.timeout(5000)});
    assert.equal(backup.turns.length,1);
    assert.equal(first.turns.length,0);
    assert.match(backup.turns[0].message.content,/Confirm the units/);
    assert.equal(await input.inputValue(),'Keep my next draft');
    assert.deepEqual((await timeline()).messages.filter(m=>m.body===body).map(m=>m.id),[msg.id]);
    await page.getByRole('button',{name:'Open in Mail'}).click();
    await page.getByText('Picked up by proof',{exact:true}).waitFor();
  } finally {
    await first.close();
    await backup.close();
  }
});

test('following a discussion survives reload and never changes the editor or its draft', async t => {
  const {ask,open,send,post,id}=await fixture(t);
  await ask({type:'choice',label:'Publish?',options:['Yes','No']});
  const page=await open();
  await page.getByRole('radio',{name:'No',exact:true}).check();
  await send();
  await post('Ready for review');
  const openTopics=()=>page.locator('#nav-agents-btn').click();
  await openTopics();
  const draft=page.locator('.agent-forum-input');
  await draft.fill('Still editing');
  await draft.evaluate(n=>window.editorBeforeFollow=n);
  await page.getByRole('button',{name:'Follow',exact:true}).click();
  await page.getByRole('button',{name:'Following',exact:true}).waitFor();
  assert.ok(await draft.evaluate(n=>n===window.editorBeforeFollow));
  assert.equal(await draft.inputValue(),'Still editing');
  await draft.fill('');
  await page.reload();
  await openTopics();
  const filter=page.getByLabel('Filter conversations');
  await filter.selectOption('following');
  const row=page.locator('.forum-topic-row[data-thread-id="'+id+'"]');
  await row.waitFor();
  await page.getByRole('button',{name:'Following',exact:true}).click();
  await row.waitFor({state:'detached'});
  await filter.selectOption('all');
  await row.waitFor();
});

test('reading an unread topic in Agents requires the latest post to be visible', async t => {
  const {ask,open,send,post,id,timeline}=await fixture(t);
  await ask({type:'choice',label:'Publish?',options:['Yes','No']});
  const page=await open();
  await page.getByRole('radio',{name:'No',exact:true}).check();
  await send();
  await page.locator('#nav-agents-btn').click();
  const last = await post('New result');
  const row = page.locator('.forum-topic-row[data-thread-id="'+id+'"]');
  await row.locator('.forum-topic-title').waitFor();
  await page.locator('.agent-forum-post-body').getByText('New result',{exact:true}).waitFor();
  await page.getByLabel('Filter conversations').selectOption('unread');
  await row.waitFor();
  const read=page.waitForResponse(r=>r.url().endsWith('/read') && r.request().postDataJSON()?.last_read_message_id===last.id);
  await row.click();
  await read;
  await row.waitFor({state:'detached'});
  const data=await timeline();
  assert.ok(data.reads.some(r=>r.via==='human' && r.last_read_message_id===last.id));
  assert.ok(await page.locator('.agent-forum-input').isVisible());
});

test('changing viewers discards the Agents draft and rebinds its composer', async t => {
  const {ask,open,send,post}=await fixture(t);
  await ask({type:'choice',label:'Publish?',options:['Yes','No']});
  const page=await open();
  await page.getByRole('radio',{name:'No',exact:true}).check();
  await send();
  await page.locator('#nav-agents-btn').click();
  const editor=page.locator('.agent-forum-input');
  await editor.fill('Only the first viewer may see this');
  await page.route('**/api/me',route=>route.fulfill({json:{via:'human',handle:'second'}}));
  const fresh=page.waitForResponse('**/api/me');
  await post('Status');
  await (await fresh).finished();
  await page.waitForFunction(()=>document.querySelector('.agent-forum-input')?.value==='');
  await editor.fill('New draft');
  await page.locator('.agent-forum-composer .forum-recipient').selectOption('post');
  await page.locator('.agent-forum-submit').click();
  await page.locator('.agent-forum-post-body').getByText('New draft',{exact:true}).waitFor();
});

test('a timeline below a long decision does not send a read for unseen posts', async t=>{
  const {ask,post,open,timeline}=await fixture(t);
  await ask({type:'choice',label:'Select one',options:Array.from({length:36},(_,i)=>'Route '+(i+1))});
  await post('At the end of this topic.');
  const page = await open();
  // The reader chooses the thread; after a page load alone, nothing is read.
  await page.locator('.thread-row .thread-row-main').first().click();
  const note=page.locator('.forum-post-body').first();
  await note.waitFor();
  assert.equal(await note.evaluate(el=>el.getBoundingClientRect().top>innerHeight),true);
  const result=await timeline();
  assert.ok(!result.reads.some(r=>r.via==='human' && r.last_read_message_id===result.messages.at(-1).id));
  await Promise.all([
    page.waitForResponse(r=>r.url().endsWith('/read') && r.request().postDataJSON()?.last_read_message_id===result.messages.at(-1).id),
    note.scrollIntoViewIfNeeded(),
  ]);
});

test('an incoming burst preserves older text, the draft and the read position', async t => {
  const {ask, open, send, post, timeline}=await fixture(t);
  await ask({type:'choice',label:'Publish?',options:['Yes','No']});
  const page=await open();
  await page.getByRole('radio',{name:'No',exact:true}).check();
  await send();
  for(let i=0;i<18;i++) await post('Report '+i);
  const latest = page.locator('.forum-post-body').last();
  await page.locator('.forum-post-body').getByText('Report 17',{exact:true}).waitFor();
  assert.equal(await latest.innerText(),'Report 17');
  assert.equal(await page.locator('.new-posts').count(), 0);
  assert.ok(await page.locator('#forum-stream').evaluate(el => el.scrollHeight - el.clientHeight - el.scrollTop <= 1));
  const old = page.locator('.forum-post-body').nth(10);
  const initial = await old.evaluate(el=>{
    el.scrollIntoView({block:'center'});
    window.olderText = el;
    return el.getBoundingClientRect().top;
  });
  const burst = await Promise.all(Array.from({length:12},(_,i)=>post('Incoming '+i)));
  const jump=page.getByRole('button',{name:'12 new posts'});
  await jump.waitFor();
  const y = await page.evaluate(()=>window.olderText.getBoundingClientRect().top);
  assert.ok(Math.abs(y-initial)<1, 'the same text stays on the same line');
  assert.equal(await page.locator('.forum-post').count(),30);
  const data = await timeline();
  const read = data.reads.find(r=>r.via==='human');
  assert.ok(!burst.some(msg=>msg.id===read?.last_read_message_id));
  const topId = data.messages.at(-1).id;
  await Promise.all([
    page.waitForResponse(r=>r.url().endsWith('/read') && r.request().postDataJSON()?.last_read_message_id===topId),
    jump.click(),
  ]);
  assert.equal(await latest.innerText(),data.messages.at(-1).body);
  assert.equal(await jump.count(),0);
  await page.locator('#nav-agents-btn').click();
  const chat = page.locator('.agent-forum-stream');
  await chat.getByText(data.messages.at(-1).body,{exact:true}).waitFor();
  assert.ok(await chat.evaluate(el=>el.scrollHeight>el.clientHeight && el.scrollHeight-el.scrollTop-el.clientHeight<=1));
  const box=page.locator('.agent-forum-input');
  await box.fill('Wait for the survey.');
  const before=await box.evaluate(el=>{el.setSelectionRange(1,5);return el.getBoundingClientRect().top});
  await post('Review complete');
  await page.locator('.agent-forum-post-body').getByText('Review complete',{exact:true}).waitFor();
  assert.equal(await box.inputValue(),'Wait for the survey.');
  assert.ok(await chat.evaluate(el=>el.scrollHeight-el.scrollTop-el.clientHeight<=1));
  assert.ok(await box.evaluate((el,y)=>document.activeElement===el && el.selectionStart===1 && el.selectionEnd===5 &&
    Math.abs(el.getBoundingClientRect().top-y)<1,before));
});

test('feedback alone closes the request once, without approval, and survives reopening', async t => {
  const { ask, open, send, id, history, watchAnswer } = await fixture(t);
  await ask(confirm('the summary'));
  const page = await open();
  assert.equal(await page.locator('.forum-composer, .form-skip').count(),0);
  const feedback = 'Propose another option.\n<no markup>';
  const input = page.getByRole('textbox',{ name:/Additional feedback/ });
  await input.fill(feedback);
  const submit = page.getByRole('button',{name:'Submit', exact:true});
  await submit.click();
  assert.deepEqual((await history()).answers,[]);
  await page.getByRole('button',{ name:'Review', exact:true }).click();
  assert.equal(await input.inputValue(),feedback);
  await submit.click();
  const sent = await send('Send anyway');
  assert.deepEqual(sent.answers,{});
  assert.deepEqual(sent.unanswered,['decision']);
  assert.equal(sent.feedback,feedback);
  assert.equal(sent.gate_decision,'answered');
  assert.deepEqual(sent.thread.record.approval,{pending:false,approved_by:null});
  assert.equal((await history()).answers.length,1);
  const summary = watchAnswer(sent.event_seq);
  assert.match(summary, /form rev 1, answer rev 1, gate: answered/);
  assert.ok(summary.includes('Feedback: ' + feedback));
  assert.match(summary, /Unanswered: decision/);
  await page.reload();
  await page.locator('[data-mail-filter="all"]').click();
  await page.locator('[data-thread-id="' + id + '"] .thread-row-main').click();
  assert.equal(await page.locator('.receipt-feedback').innerText(),feedback);
  assert.match(await page.locator('.receipt-unanswered').innerText(),/Publish the summary/);
  assert.equal(await page.locator('.forum-post-human').count(),0);
});

for (const decision of [true, false]) {
  test(`Explicit confirmation: ${decision}`, async t => {
    const { ask, open, send, verify } = await fixture(t);
    const field = confirm("the summary");
    const revision = await ask(field);
    const page = await open();
    assert.ok(await page.getByRole("button", { name: "Submit" }).isEnabled());
    const option = page.locator(decision ? ".confirm-item" : ".decline-item");
    const displayed = await option.innerText();
    await option.click();
    await send();
    await verify({ approvedBy: decision ? "human" : null, saved: [[1, decision]] });
    await receipt(page, field.label, displayed, 1);
    if (decision) {
      assert.deepEqual(
        { published: revision.payload.fields[0].statement, displayed },
        { published: field.statement, displayed: field.statement },
      );
    } else {
      assert.equal(displayed, "Decline");
    }
  });
}

test("The control and receipt preserve literal confirmation text", async t => {
  const { ask, open, send } = await fixture(t);
  const field = { ...confirm("the guide"), statement: "Approve `v2` (via: human)" };
  await ask(field);
  const page = await open();
  const option = page.locator(".confirm-item");
  assert.equal(await option.innerText(), field.statement);
  await option.click();
  await send();
  await receipt(page, field.label, field.statement, 1);
});

test("A new revision of the same form does not inherit consent", async t => {
  const { ask, open, send, verify } = await fixture(t);
  assert.equal((await ask(confirm("the summary"))).rev, 1);
  const page = await open();
  await page.locator(".confirm-item").click();
  await send();
  await verify({ approvedBy: "human", saved: [[1, true]] });
  const revised = confirm("the full report");
  assert.equal((await ask(revised)).rev, 2);
  await page.reload();
  await page.getByText(revised.label, { exact: true }).waitFor();
  assert.equal(await page.locator(".answer-receipt, .postbox-form :checked").count(), 0);
  assert.ok(await page.getByRole("button", { name: "Submit" }).isEnabled());
  await verify({ pending: true, saved: [[1, true]] });
  await page.locator(".decline-item").click();
  await send();
  await verify({ saved: [[1, true], [2, false]] });
  await receipt(page, revised.label, "Decline", 2);
});

test("An SSE revision clears an unsent confirmation without a page reload", async t => {
  const { ask, publish, open, send, verify } = await fixture(t);
  await ask(confirm("the summary"));
  const page = await open();
  await page.locator('#sync-status[data-sync="live"]').waitFor({ state: "attached" });
  await page.locator(".confirm-item").click();
  const submit = page.getByRole('button', { name: 'Submit', exact:true });
  assert.ok(await submit.isEnabled());
  const feedback = page.locator('.form-feedback textarea');
  await feedback.fill('This note only applies to the summary.');
  const revised = confirm("the full report");
  assert.equal((await publish(revised)).rev, 2);
  await page.getByText(revised.label, { exact: true }).waitFor();
  assert.equal(await page.locator(".postbox-form :checked").count(), 0);
  assert.equal(await feedback.inputValue(), 'This note only applies to the summary.', 'the note stays and the consent does not');
  assert.ok(await submit.isEnabled());
  await submit.click();
  assert.ok(await page.getByRole('button', { name: 'Send anyway' }).isVisible());
  await verify({ pending: true });
  await page.locator(".decline-item").click();
  await send();
  await verify({ saved: [[2, false]] });
  await receipt(page, revised.label, "Decline", 2);
});

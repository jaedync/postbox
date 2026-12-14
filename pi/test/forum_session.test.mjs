import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import register from '../src/index.mjs';
import { fakeClient } from './helpers/fake_hub.mjs';

test('a reserved session path is not a durable listener until the first prompt is saved', async () => {
  const hooks = {}, reports = [], entries = [];
  const client = fakeClient({}, 'writer@desk');
  client.register = async body => { reports.push(body.forum_listening); return {event_seq:0}; };
  client.heartbeatPeer = async body => { reports.push(body.forum_listening); };
  const watcher = new EventEmitter();
  watcher.start = watcher.stop = () => {};
  watcher.subscribe = () => ({id:'watch',unsubscribe() {}});
  client.createWatcher = () => watcher;
  let path = import.meta.filename + '.not-written';
  const ctx = {mode:'rpc',isIdle:()=>true,sessionManager:{
    getSessionId:()=> 'session', getSessionFile:()=>path, getBranch:()=>entries,
  }};
  register({registerTool(){}, registerCommand(){}, sendMessage(){},
    appendEntry(customType,data){entries.push({type:'custom',customType,data});},
    on(name,hook){hooks[name]=hook;},
  },{client,onError:assert.fail});
  try {
    await hooks.session_start({},ctx);
    assert.deepEqual(reports,[false]);
    await hooks.agent_settled({},ctx);
    assert.deepEqual(reports,[false]);
    // Existence is enough here. The test never reads or modifies the session file.
    path = import.meta.filename;
    await hooks.agent_settled({},ctx);
    assert.deepEqual(reports,[false,true]);
    await hooks.agent_settled({},ctx);
    assert.deepEqual(reports,[false,true]);
  } finally {
    await hooks.session_shutdown({},ctx);
  }
});

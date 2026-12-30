// A receipt is about a specific attempt on a saved message. It is never an
// acknowledgement of a decision or evidence that the agent finished the work.
const PICKUP_GRACE_SECONDS = 45;
const MAX_REROUTE = 2048;

export function receiptState(state, event) {
  const version = (state?.version ?? 0) + 1;
  if (event.type === 'open') return {tag:'Ready', id:event.id, records:[], version};
  if (event.version != null && event.version !== state.version) return state;
  switch (event.type) {
    case 'listed':
      if (state.tag === 'Rerouting') return state;
      return {tag:'Ready',id:state.id,version,records:event.records};
    case 'rerouting':
      return state.tag === 'Ready' ? {...state,tag:'Rerouting',version} : state;
    case 'sent': {
      if (state.tag !== 'Rerouting') return state;
      const messages = new Set(event.records.map(r=>r.message_id));
      const rest = state.records.filter(r=>!messages.has(r.message_id));
      return {...state,tag:'Ready',version,records:[...event.records,...rest]};
    }
    case 'failed': return {...state,tag:'Failed',version};
    default: throw new Error('Unknown receipt event');
  }
}

export function receiptView(state, listeners, now, lastMessage) {
  if (state.tag !== 'Ready') return {tag:state.tag};
  if (!state.records.length) return {tag:'Empty'};
  // A post can go to several agents. When one of them has it, nobody missed it.
  const picked = new Set(state.records.filter(r=>r.status === 'picked_up').map(r=>r.message_id));
  const waiting = state.records.filter(r=>r.status === 'waiting' && !picked.has(r.message_id));
  if (!waiting.length) {
    const latest = state.records.find(r => r.message_id === lastMessage && r.status === 'picked_up');
    return latest ? {tag:'PickedUp',to:latest.notify_peer} : {tag:'Empty'};
  }
  const offline = row => !listeners.some(p=>p.address === row.notify_peer);
  const oldest = waiting.reduce((a,b)=>a.requested_at <= b.requested_at ? a : b);
  const until = oldest.requested_at + PICKUP_GRACE_SECONDS;
  const lost = waiting.find(offline);
  if (!lost && now < until) {
    const count = waiting.filter(r=>r.notify_peer===oldest.notify_peer).length;
    return {tag:'Waiting',to:oldest.notify_peer,until,count};
  }
  const to = (lost ?? oldest).notify_peer;
  const missed = waiting.filter(r=>r.notify_peer === to).slice(0,MAX_REROUTE);
  const posts = new Set(missed.map(r=>r.message_id));
  const have = new Set(state.records.filter(r=>posts.has(r.message_id)).map(r=>r.notify_peer));
  return {tag:'Missed', to, ids:missed.map(r=>r.delivery_id), backup:listeners.find(p=>!have.has(p.address))};
}

function validate(records, id) {
  if (!Array.isArray(records) || !records.every(r => r && r.thread_id === id &&
      typeof r.message_id === 'string' && typeof r.delivery_id === 'string' &&
      typeof r.notify_peer === 'string' && Number.isSafeInteger(r.requested_at) &&
      (r.status === 'waiting' || r.status === 'picked_up' && Number.isSafeInteger(r.picked_up_at)))) {
    throw new Error('Unexpected receipt format');
  }
  return records;
}

function label(address, listeners) {
  const peer = listeners.find(p=>p.address === address);
  return peer && listeners.filter(p=>p.handle === peer.handle).length === 1 ? peer.handle : address;
}

function renderNotice(node, view, listeners, recover, reload) {
  const button = (text,action) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.textContent = text;
    b.addEventListener('click',action);
    node.append(b);
  };
  node.replaceChildren();
  const name = label(view.to,listeners);
  switch (view.tag) {
    case 'Empty': return;
    case 'Waiting':
      node.textContent = (view.count > 1 ? view.count + ' waiting for ' : 'Waiting for ') + name;
      return;
    case 'PickedUp': {
      // A new session can reuse the same address under another display name.
      const wireName = view.to.split('@')[0];
      node.textContent = 'Picked up by ' + (name === wireName ? wireName : view.to);
      return;
    }
    case 'Rerouting': node.textContent = 'Sending notification…'; return;
    case 'Failed':
      node.append('Pickup unconfirmed');
      button('Check again',reload);
      return;
    case 'Missed':
      node.append('No pickup from ' + name);
      if (view.backup) {
        const target = label(view.backup.address,listeners);
        button('Notify ' + target + (view.ids.length > 1 ? ' (' + view.ids.length + ')' : ''),recover);
      }
  }
}

export function createReceiptTracker(api) {
  let active, timer;
  function clear() {
    clearTimeout(timer);
    active = null;
  }
  function paint() {
    clearTimeout(timer);
    if (!active) return;
    const {state, node, listeners} = active;
    const view = receiptView(state,listeners,Date.now()/1000,active.lastMessage);
    if (view.tag === 'Waiting') {
      timer = setTimeout(paint, Math.max(1, Math.min(45000, view.until*1000-Date.now())));
    }
    const signature = JSON.stringify([view,listeners]);
    if (active.signature === signature) return;
    active.signature = signature;
    renderNotice(node,view,listeners,()=>reroute(node,signature,view),()=>refresh());
  }
  async function refresh(id) {
    const current = active;
    if (!current || id && current.state.id !== id || current.state.tag === 'Rerouting') return;
    const request = ++current.request;
    const {version} = current.state;
    try {
      const data = await api.listNotifications(current.state.id);
      if (current !== active || request !== current.request) return;
      const records = validate(data,current.state.id);
      current.state = receiptState(current.state,{type:'listed',version,records});
    } catch (error) {
      if (current !== active || request !== current.request) return;
      console.warn('Could not load notification receipts.',error?.status);
      current.state = receiptState(current.state,{type:'failed',version});
    }
    paint();
  }
  async function reroute(node,signature,view) {
    const current = active;
    if (!current || current.node !== node || current.signature !== signature || current.state.tag !== 'Ready') return;
    const {id} = current.state;
    current.request++;
    current.state = receiptState(current.state,{type:'rerouting',ids:view.ids});
    paint();
    try {
      const data = await api.rerouteNotifications(id,view.ids,view.backup.address);
      if (active !== current) return;
      current.state = receiptState(current.state,{type:'sent',records:validate(data,id)});
    } catch (error) {
      if (active !== current) return;
      current.state = receiptState(current.state,{type:'failed'});
      paint();
      // A competing pickup or another tab may have won. Never resubmit text.
      if (error.status === 409) void refresh(id);
      return;
    }
    paint();
    void refresh(id);
  }
  function sync(root,state,route) {
    const form = root.querySelector('.agent-forum-composer, .forum-composer');
    const bar = form?.querySelector('.forum-delivery');
    const id = form?.dataset.threadId;
    if (!bar || !id || state.viewer?.via !== 'human') return clear();
    const listeners = route(id)?.listeners ?? [];
    const thread = state.threads.find(t=>t.id === id);
    // A fresh summary can still contain the previous, shorter cached timeline.
    const messages = thread?.messages;
    const lastMessage = Array.isArray(messages) && messages.length >= thread.message_count
      ? messages.findLast(m => m.via === 'human' && m.kind === 'comment')?.id : undefined;
    if (active?.bar === bar) {
      active.listeners = listeners;
      active.lastMessage = lastMessage;
      paint();
      return;
    }
    clear();
    const node = document.createElement('span');
    node.className = 'forum-receipt';
    node.setAttribute('role','status');
    bar.append(node);
    active = {bar,node,listeners,lastMessage,state:receiptState(null,{type:'open',id}),request:0};
    void refresh(id);
  }
  return {sync,refresh,clear};
}

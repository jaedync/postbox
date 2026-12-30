// A displayed handle can label several live sessions. Only a full address routes a wake.
export function listenersFor(thread, peers) {
  const phase = thread.record?.state;
  const assigned = phase?.target?.agent ?? phase?.target;
  // A handoff stores the principal namespace before the exact wire address.
  const explicit = phase?.phase === 'waiting_agent' && typeof assigned === 'string' && assigned !== 'any'
    ? assigned.split('::').at(-1) : null;
  const preferred = new Set();
  if (explicit) preferred.add(explicit);
  if (!phase || phase.phase === 'working') {
    if (thread.owner_handle) preferred.add(thread.owner_handle);
    if (phase?.owner) preferred.add(phase.owner);
  }
  for (const p of thread.contributors ?? []) if (p.via === 'agent') preferred.add(p.handle);
  for (const m of [...(thread.messages ?? [])].reverse()) {
    if (m.via === 'agent' && m.author_handle) preferred.add(m.author_handle);
  }
  const members = new Set(preferred);
  for (const p of thread.participants ?? []) if (p.via === 'agent') members.add(p.handle);
  const byAddress = new Map();
  const online = peers.filter(p => p?.forum_listening === true && p.status === 'online' &&
    typeof p.handle === 'string' && p.handle && typeof p.address === 'string' && /^[\w.-]{1,64}@[\w.-]{1,64}$/.test(p.address));
  for (const name of members) {
    for (const {handle,address} of online) {
      if ((name.includes('@') ? address !== name : handle !== name) || byAddress.has(address)) continue;
      byAddress.set(address,{handle, address, preferred: explicit ? name === explicit : preferred.has(name)});
    }
  }
  return [...byAddress.values()];
}

// A roster refresh must not change the recipient of a draft. A missing listener
// blocks sending until that same listener returns or the writer chooses again.
// Before the first roster (listeners: null) nobody knows who listens, so a draft
// that is in the box already still gets its recipient from that roster.
export function nextRoute(previous, event) {
  if (event.type === 'refresh' && event.listeners === null) return previous ?? {tag:'Waiting', listeners:null};
  const listeners = event.type === 'refresh' ? event.listeners : previous?.listeners ?? null;
  if (event.type === 'choose') {
    if (event.value === 'post') return {tag:'PostOnly', listeners, choice:Symbol(), chosen:true};
    const target = listeners?.find(p => p.address === event.value);
    return target ? {tag:'Notify',target,listeners,choice:Symbol(),chosen:true} : {tag:'Choose',listeners};
  }
  // A draft comes back with the recipient that its writer saw. A choice on this page is newer.
  if (event.type === 'restore') {
    if (previous?.chosen) return previous;
    if (event.value !== 'post' && !listeners) return {tag:'Waiting', listeners, wanted:event.value};
    return nextRoute({tag:'Waiting',listeners}, {type:'choose',value:event.value});
  }
  if (event.type === 'saved') {
    if (event.submitted && event.submitted.choice !== previous.choice) return previous;
    return previous.tag === 'PostOnly' ? nextRoute(null, {type:'refresh',listeners}) : previous;
  }
  if (event.type !== 'refresh') throw new Error('Unknown recipient event');
  if (previous?.wanted) return nextRoute({tag:'Waiting',listeners}, {type:'choose',value:previous.wanted});
  if (event.editing && previous?.tag === 'Choose') return {tag:'Choose',listeners};
  if (previous?.tag === 'PostOnly') return {...previous,listeners};
  const target = previous?.target;
  if (target) {
    const live = listeners.some(p => p.address === target.address && p.handle === target.handle);
    return {...previous,tag:live ? 'Notify' : 'Unavailable',listeners};
  }
  const first = listeners.find(p => p.preferred);
  if (first && listeners.filter(p => p.handle === first.handle).length === 1) {
    return {tag:'Notify',target:first,listeners,choice:Symbol()};
  }
  return {tag:'Choose',listeners};
}

/** What a draft takes along to the next page: an address, 'post', or null without a recipient. */
const recipientOf = route => (route?.tag === 'PostOnly' ? 'post' : route?.target?.address ?? route?.wanted ?? null);

export function destination(route) {
  switch (route?.tag) {
    case 'PostOnly': return undefined;
    case 'Notify': return route.target.address;
    case 'Unavailable': throw new Error('This listener is unavailable. Choose another listener or select Post only.');
    default: throw new Error('Choose a listener or select Post only.');
  }
}

function renderRoute(select, status, route) {
  const {tag, target} = route;
  const listeners = route.listeners ?? [];
  const options = listeners.map(p => {
    const repeated = listeners.some(q => p.handle === q.handle && p.address !== q.address);
    return new Option('Notify ' + (repeated ? p.address : p.handle), p.address);
  });
  if (tag !== 'Notify' && tag !== 'PostOnly') {
    const prompt = new Option(tag === 'Unavailable' ? target.handle + ' unavailable' : 'Who to notify', '');
    prompt.disabled = true;
    options.unshift(prompt);
  }
  select.replaceChildren(...options, new Option('Post only', 'post'));
  select.value = tag === 'Notify' ? target.address : tag === 'PostOnly' ? 'post' : '';
  status.textContent = !route.listeners ? '' : listeners.length ? listeners.length + ' listening' : 'No listener';
}

export function createForumDelivery() {
  const routes = new Map();
  const controls = new WeakMap();
  function mount(form, id) {
    const bar = document.createElement('div');
    bar.className = 'forum-delivery';
    const select = document.createElement('select');
    select.className = 'forum-recipient';
    select.setAttribute('aria-label', 'Notify a listener');
    const status = document.createElement('span');
    status.setAttribute('role', 'status');
    const label = document.createElement('label');
    label.append(select);
    bar.append(label,status);
    (form.querySelector('.forum-composer-box') ?? form).prepend(bar);
    select.addEventListener('change', () => {
      control.requested = false;
      const next = nextRoute(routes.get(id), {type:'choose',value:select.value});
      control.route = next;
      routes.set(id,next);
      renderRoute(select,status,next);
      const error = form.querySelector('.agent-forum-composer-error');
      if (error) error.textContent = '';
    });
    const control = {select,status};
    form.addEventListener('input', () => {
      if (control.requested) {
        control.requested = false;
        status.textContent = routes.get(id).listeners.length + ' listening';
      }
    });
    controls.set(form, control);
    return control;
  }
  function sync(root, state) {
    const form = root.querySelector('.agent-forum-composer, .forum-composer');
    if (!form) return;
    const id = form.dataset.threadId;
    const thread = state.threads.find(t => t.id === id);
    if (!thread) return;
    const control = controls.get(form) ?? mount(form, id);
    const listeners = state.peersLoaded ? listenersFor(thread, state.peers) : null;
    const previous = routes.get(id);
    const signature = JSON.stringify(listeners);
    if (signature === control.signature && previous === control.route) return;
    const editing = Boolean(form.querySelector('textarea')?.value.trim());
    const next = nextRoute(previous, {type:'refresh', listeners, editing});
    routes.set(id,next);
    control.signature = signature;
    control.route = next;
    renderRoute(control.select,control.status,next);
    if (next.tag !== 'Notify') control.requested = false;
    if (control.requested) control.status.textContent = 'Wake requested';
  }
  function saved(root,id,submitted) {
    const current = routes.get(id);
    if (!current || current.choice !== submitted.choice) return;
    routes.set(id,nextRoute(current,{type:'saved',submitted}));
    const form = root.querySelector('.agent-forum-composer, .forum-composer');
    const control = controls.get(form);
    if (control && form.dataset.threadId === id && current.tag === 'Notify') {
      control.requested = true;
      control.status.textContent = 'Wake requested';
    }
  }
  const came = id => { if (routes.has(id)) routes.set(id,nextRoute(routes.get(id),{type:'saved'})); };
  const restore = (id,value) => { routes.set(id,nextRoute(routes.get(id),{type:'restore',value})); };
  return {sync, saved, came, restore, clear: () => routes.clear(), route: id => routes.get(id), recipient: id => recipientOf(routes.get(id))};
}

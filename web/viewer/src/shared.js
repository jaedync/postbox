// Shared by the file viewers. They run in a sandboxed frame with an opaque origin, so they never
// see a cookie or the workspace. The stage and a viewer talk only through postMessage.
const params = new URLSearchParams(location.search);

export const CHROME = params.get('chrome') !== '0';
export const COARSE = matchMedia('(pointer: coarse)').matches;

/** The file to show. Only files that this same server serves are allowed. */
export function sourceUrl() {
  const raw = params.get('src');
  if (!raw) throw new Error('This page needs a file to show.');
  const url = new URL(raw, location.href);
  if (url.host !== location.host || !/^https?:$/.test(url.protocol)) throw new Error('This page shows only files from its own server.');
  return url;
}

export function fileName(url) {
  const last = decodeURIComponent(url.pathname.split('/').pop() || '');
  return params.get('name') || last || 'File';
}

export function tell(type, detail = {}) {
  if (parent !== window) parent.postMessage({ source: 'postbox-viewer', type, ...detail }, '*');
}

/** `data-state` on the root is the signal that a screenshot tool waits for. */
export function setState(state, message = '') {
  document.documentElement.dataset.state = state;
  const note = document.getElementById('note');
  if (note) {
    note.hidden = state === 'ready';
    note.dataset.kind = state;
    note.querySelector('[data-message]').textContent = message;
  }
  tell(state, message ? { message } : {});
}

const LINK_ENDED = 'The link to this file has ended. Open the artifact again.';
/** The stage gets a new link for a file with an ended one. A viewer in a tab of its own shows the message. */
export const linkError = (status) => Object.assign(new Error(status === 404 || status === 410 ? LINK_ENDED : `The server answered ${status}.`), { ended: status === 404 || status === 410 });
export function fail(error, message) {
  console.error(error);
  if (error?.ended) tell('ended');
  setState('error', message);
}

export function setProgress(done, total) {
  const bar = document.getElementById('bar');
  if (!bar) return;
  if (total > 0) bar.style.setProperty('--done', String(Math.min(1, done / total)));
  bar.dataset.known = total > 0 ? '1' : '0';
}

const THEME_KEYS = ['sheet', 'raised', 'ink', 'soft', 'line', 'accent', 'on-accent'];

export function onTheme(apply) {
  const read = (theme) => {
    const root = document.documentElement;
    if (theme.scheme === 'dark' || theme.scheme === 'light') root.dataset.scheme = theme.scheme;
    for (const key of THEME_KEYS) {
      const value = theme[key];
      if (typeof value === 'string' && /^#[0-9a-f]{6}$/i.test(value)) root.style.setProperty(`--${key}`, value);
    }
    apply?.(root.dataset.scheme);
  };
  const fromQuery = { scheme: params.get('scheme') || (matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light') };
  for (const key of THEME_KEYS) if (params.get(key)) fromQuery[key] = `#${params.get(key).replace(/^#/, '')}`;
  read(fromQuery);
  addEventListener('message', (event) => {
    if (event.source === parent && event.data?.source === 'postbox-stage' && event.data.type === 'theme') read(event.data.theme || {});
  });
}

/** Keys that belong to the stage go up. A frame that has focus otherwise keeps them. */
export function passKeysToStage() {
  addEventListener('keydown', (event) => {
    if (event.defaultPrevented || event.target.matches?.('input, select, textarea')) return;
    const command = event.metaKey || event.ctrlKey;
    if (event.key === 'Escape' || (!command && !event.altKey && event.key.toLowerCase() === 'f') || (command && event.key.toLowerCase() === 'k')) {
      event.preventDefault();
      tell('key', { key: event.key, meta: command });
    }
  });
}

/** Download with progress. The size comes from the response, never from the link. */
export async function fetchBytes(url) {
  const response = await fetch(url, { credentials: 'omit' });
  if (!response.ok) throw linkError(response.status);
  const total = Number(response.headers.get('Content-Length')) || 0;
  if (!response.body) return response.arrayBuffer();
  const reader = response.body.getReader();
  const parts = [];
  let done = 0;
  for (;;) {
    const step = await reader.read();
    if (step.done) break;
    parts.push(step.value);
    done += step.value.byteLength;
    setProgress(done, total);
  }
  const bytes = new Uint8Array(done);
  let at = 0;
  for (const part of parts) { bytes.set(part, at); at += part.byteLength; }
  return bytes.buffer;
}

export function el(tag, attributes = {}, ...children) {
  const node = document.createElement(tag);
  for (const [name, value] of Object.entries(attributes)) {
    if (name.startsWith('on')) node.addEventListener(name.slice(2), value);
    else if (value === true) node.setAttribute(name, '');
    else if (value !== false && value != null) node.setAttribute(name, value);
  }
  node.append(...children);
  return node;
}

export function icon(path) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 20 20');
  svg.setAttribute('aria-hidden', 'true');
  for (const d of [].concat(path)) {
    const line = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    line.setAttribute('d', d);
    svg.append(line);
  }
  return svg;
}

// Viewers for one file, drawn in the workspace itself: image, video, audio, table, text, a folder.
// Pages, 3D models and PDFs run in a sandboxed frame instead (stage.js).
// Each viewer returns { node, tools, dispose }: `tools` are controls that float over the file.

import { colorLines, formatSize, guessDelimiter, numberOf, parseDelimited } from './file-text.js';
import { closeOverlay } from './overlay.js';
import { createTypingTask } from './tap-guard.js';

const SVG = 'http://www.w3.org/2000/svg';
const TEXT_LIMIT = 4_000_000;
const TABLE_LIMIT = 40_000_000;
// The waveform needs a second copy of the sound in memory, and a phone has little.
const WAVE_LIMIT = 20_000_000;
const WAVE_RATE = 8000;
const THUMB_LIMIT = 2_000_000;

export function el(tag, cls, ...children) {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  node.append(...children.filter((child) => child != null));
  return node;
}

export function icon(...paths) {
  const svg = document.createElementNS(SVG, 'svg');
  svg.setAttribute('viewBox', '0 0 20 20');
  svg.setAttribute('aria-hidden', 'true');
  svg.classList.add('icon');
  for (const d of paths) { const path = document.createElementNS(SVG, 'path'); path.setAttribute('d', d); svg.append(path); }
  return svg;
}

export const ICONS = {
  page: ['M3 4.5h14v11H3z', 'M3 8h14', 'M5.4 6.3h.01', 'M7.4 6.3h.01'],
  image: ['M3 4h14v12H3z', 'M3.5 14l4-4 3.2 3 2.3-2 3.5 3.2', 'M12.6 7.6h.01'],
  video: ['M3 4.5h14v11H3z', 'M8.4 7.6v4.8l4-2.4z'],
  audio: ['M4 8.5v3', 'M7 6v8', 'M10 4v12', 'M13 6.5v7', 'M16 8.5v3'],
  model: ['M10 2.8 16.4 6.4v7.2L10 17.2l-6.4-3.6V6.4z', 'M3.8 6.5 10 10l6.2-3.5', 'M10 10v7'],
  pdf: ['M5 2.8h6.5L15.5 7v10.2H5z', 'M11.3 3v4.2h4', 'M7.6 11h5.2', 'M7.6 13.8h5.2'],
  markdown: ['M4.5 3h11v14h-11z', 'M7.3 6.6h5.4', 'M7.3 10h5.4', 'M7.3 13.4h3.2'],
  text: ['M7 5.5 3 10l4 4.5', 'M13 5.5l4 4.5-4 4.5'],
  table: ['M3 4h14v12H3z', 'M3 8h14', 'M3 12h14', 'M8.4 8v8'],
  folder: ['M2.8 5h5l1.7 2h7.7v9H2.8z'],
  download: ['M5 2.8h6.5L15.5 7v10.2H5z', 'M11.3 3v4.2h4'],
  save: ['M10 3.5v9', 'M6.2 9 10 12.8 13.8 9', 'M4 16.5h12'],
  minus: ['M4.5 10h11'], plus: ['M4.5 10h11', 'M10 4.5v11'],
  fit: ['M3.5 7.5v-4h4', 'M16.5 7.5v-4h-4', 'M3.5 12.5v4h4', 'M16.5 12.5v4h-4'],
  wrap: ['M3 5h14', 'M3 10h11a2.7 2.7 0 0 1 0 5.4h-3', 'M12.6 13.4l-2 2 2 2', 'M3 15.4h4'],
  copy: ['M7 7h9.5v9.5H7z', 'M13 7V3.5H3.5V13H7']
};

export function toolButton(label, art, run) {
  const button = el('button', 'tool-btn', icon(...art));
  button.type = 'button';
  button.title = label;
  button.setAttribute('aria-label', label);
  button.addEventListener('click', () => run(button));
  return button;
}

const COPIED_MS = 1400;
/**
 * The label next to a Copy button: Own (its own text), Notice (Copied or error for a moment), or Closed with its viewer.
 * After a notice the label shows its own text again, also when that text came or changed in the meantime.
 */
export function createCopyLabel(node, {
  setTimer = (fn, ms) => globalThis.setTimeout(fn, ms),
  clearTimer = (id) => globalThis.clearTimeout(id),
} = {}) {
  let own = node.textContent;
  let label = { tag: 'Own' };
  function show(next) {
    if (label.tag === 'Closed') return;
    if (label.tag === 'Notice') clearTimer(label.timer);
    label = next.tag === 'Notice'
      ? { tag: 'Notice', text: next.text, timer: setTimer(() => show({ tag: 'Own' }), COPIED_MS) }
      : next;
    if (label.tag !== 'Closed') node.textContent = label.tag === 'Notice' ? label.text : own;
  }
  return {
    set(text) {
      own = text;
      if (label.tag === 'Own') node.textContent = own;
    },
    copied: () => show({ tag: 'Notice', text: 'Copied' }),
    failed: () => show({ tag: 'Notice', text: 'Could not copy' }),
    dispose: () => show({ tag: 'Closed' }),
  };
}

const LINK_ENDED = 'The link to this file has ended. Open the artifact again.';
const isEnded = (status) => status === 404 || status === 410;

async function readText(href, limit, signal) {
  const response = await fetch(href, { credentials: 'omit', signal, headers: limit ? { Range: `bytes=0-${limit - 1}` } : {} });
  if (!response.ok) throw Object.assign(new Error(isEnded(response.status) ? LINK_ENDED : `The server answered ${response.status}.`), { ended: isEnded(response.status) });
  const bytes = await response.arrayBuffer();
  return { text: new TextDecoder().decode(bytes), size: bytes.byteLength };
}

function failure(node, error, href, context) {
  if (error.name === 'AbortError' || (error.ended && context.onEnded?.(error.at))) return;
  const save = el('a', 'btn btn-secondary', 'Download the file');
  save.href = `${href.split('?')[0]}?download=1`;
  node.replaceChildren(el('div', 'viewer-note', el('p', null, error.message), save));
}

// ---------------------------------------------------------------- image

/** Zoom and pan in image pixels: `scale` 1 shows one image pixel as one CSS pixel. */
export function imageView(size, box) {
  const fit = Math.min(1, box.width / size.width, box.height / size.height);
  const limit = (scale) => Math.min(Math.max(scale, Math.min(fit, 0.02)), Math.max(16, fit));
  const clamp = ({ scale, x, y }) => {
    const slack = (length, room) => Math.max(0, (length * scale - room) / 2);
    const dx = slack(size.width, box.width); const dy = slack(size.height, box.height);
    return { scale, x: Math.min(dx, Math.max(-dx, x)), y: Math.min(dy, Math.max(-dy, y)) };
  };
  return {
    fit,
    start: { scale: fit, x: 0, y: 0 },
    /** `at` is the point that must stay still, measured from the middle of the box. */
    zoom(view, scale, at = { x: 0, y: 0 }) {
      const next = limit(scale); const ratio = next / view.scale;
      return clamp({ scale: next, x: at.x - (at.x - view.x) * ratio, y: at.y - (at.y - view.y) * ratio });
    },
    pan: (view, dx, dy) => clamp({ scale: view.scale, x: view.x + dx, y: view.y + dy }),
    clamp
  };
}

function imageViewer(href, file, context) {
  const picture = el('img', 'viewer-picture');
  picture.alt = file.path.split('/').pop();
  picture.draggable = false;
  const node = el('div', 'viewer viewer-image', picture);
  node.tabIndex = 0;
  node.setAttribute('aria-label', 'Image. Use plus and minus to zoom, and the arrow keys to move.');
  const percent = el('button', 'tool-btn tool-text', '100%');
  percent.type = 'button';
  percent.title = 'Actual size';
  let size; let model; let view; let fitted = true;

  const paint = () => {
    Object.assign(picture.style, { width: `${size.width * view.scale}px`, height: `${size.height * view.scale}px`, transform: `translate(${view.x}px, ${view.y}px)` });
    picture.classList.toggle('is-pixels', view.scale >= 4);
    node.classList.toggle('can-pan', view.scale > model.fit + 1e-4);
    percent.textContent = `${Math.round(view.scale * 100)}%`;
  };
  const measure = () => {
    if (!size || !node.clientWidth) return;
    model = imageView(size, { width: node.clientWidth, height: node.clientHeight });
    view = fitted ? model.start : model.clamp(view);
    paint();
  };
  const at = (event) => { const box = node.getBoundingClientRect(); return { x: event.clientX - box.left - box.width / 2, y: event.clientY - box.top - box.height / 2 }; };
  const zoom = (scale, point) => { if (!model) return; view = model.zoom(view, scale, point); fitted = Math.abs(view.scale - model.fit) < 1e-4; paint(); };
  const fit = () => { fitted = true; measure(); };
  const toggle = (point) => (fitted ? zoom(model.fit < 1 ? 1 : 2.5, point) : fit());

  picture.addEventListener('load', () => {
    // A vector image can have no size of its own. Then it fills the box.
    size = { width: picture.naturalWidth || node.clientWidth, height: picture.naturalHeight || node.clientHeight };
    if (file.mime === 'image/svg+xml' && size.width < node.clientWidth && size.height < node.clientHeight) {
      const grow = Math.min(node.clientWidth / size.width, node.clientHeight / size.height) * 0.9;
      size = { width: size.width * grow, height: size.height * grow };
    }
    node.classList.add('is-ready');
    measure();
  });
  picture.addEventListener('error', () => void elementFailure(node, picture, href, context, 'This image cannot be shown here.'));
  const observer = new ResizeObserver(measure);
  observer.observe(node);

  const touches = new Map(); let last = null; let moved = 0; let tap = 0;
  const spread = () => { const [a, b] = [...touches.values()]; return { gap: Math.hypot(a.x - b.x, a.y - b.y) || 1, mid: { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 } }; };
  node.addEventListener('pointerdown', (event) => {
    if (!model || event.button) return;
    try {
      node.setPointerCapture(event.pointerId);
    } catch (error) {
      if (error?.name !== 'NotFoundError') throw error;
    }
    touches.set(event.pointerId, at(event));
    if (touches.size === 1) moved = 0;
    last = touches.size === 2 ? spread() : null;
  });
  node.addEventListener('pointermove', (event) => {
    const before = touches.get(event.pointerId);
    if (!before) return;
    const now = at(event);
    touches.set(event.pointerId, now);
    moved += Math.hypot(now.x - before.x, now.y - before.y);
    if (touches.size === 2) {
      const next = spread();
      if (last) {
        view = model.pan(view, next.mid.x - last.mid.x, next.mid.y - last.mid.y);
        zoom(view.scale * (next.gap / last.gap), next.mid);
      }
      last = next;
    } else if (touches.size === 1) { view = model.pan(view, now.x - before.x, now.y - before.y); paint(); }
  });
  const lift = (event) => {
    if (!touches.delete(event.pointerId)) return;
    last = touches.size === 2 ? spread() : null;
    if (event.type !== 'pointerup' || touches.size || moved > 8) { tap = 0; return; }
    const now = performance.now();
    if (now - tap < 320) { toggle(at(event)); tap = 0; } else tap = now;
  };
  node.addEventListener('pointerup', lift);
  node.addEventListener('pointercancel', lift);
  node.addEventListener('wheel', (event) => {
    if (!model) return;
    event.preventDefault();
    if (event.ctrlKey || event.metaKey) zoom(view.scale * Math.exp(-event.deltaY / 120), at(event));
    else { view = model.pan(view, -event.deltaX, -event.deltaY); paint(); }
  }, { passive: false });
  // Safari on a Mac reports a trackpad pinch only with these events.
  let start = 1;
  node.addEventListener('gesturestart', (event) => { event.preventDefault(); if (view) start = view.scale; });
  node.addEventListener('gesturechange', (event) => { event.preventDefault(); if (!touches.size) zoom(start * event.scale, at(event)); });
  node.addEventListener('keydown', (event) => {
    if (!model || event.metaKey || event.ctrlKey || event.altKey) return;
    const act = { '+': () => zoom(view.scale * 1.4), '=': () => zoom(view.scale * 1.4), '-': () => zoom(view.scale / 1.4), 0: fit, 1: () => zoom(1) }[event.key];
    const step = { ArrowLeft: [80, 0], ArrowRight: [-80, 0], ArrowUp: [0, 80], ArrowDown: [0, -80] }[event.key];
    if (act) act(); else if (step && !fitted) { view = model.pan(view, ...step); paint(); } else return;
    event.preventDefault();
    event.stopPropagation();
  });
  percent.addEventListener('click', () => zoom(1));
  picture.src = href;
  return { node, tools: [toolButton('Zoom out', ICONS.minus, () => zoom(view.scale / 1.4)), percent, toolButton('Zoom in', ICONS.plus, () => zoom(view.scale * 1.4)), toolButton('Fit to screen', ICONS.fit, fit)], dispose: () => observer.disconnect() };
}

// ---------------------------------------------------------------- video and audio

/** An element does not tell why it cannot load its file, so ask the server about the link. */
async function elementFailure(node, element, href, context, message) {
  const at = element.currentTime || 0;
  const status = context.hasEnded?.() ? 410 : await fetch(href, { credentials: 'omit', headers: { Range: 'bytes=0-0' } }).then((response) => response.status, () => 0);
  const ended = isEnded(status);
  failure(node, Object.assign(new Error(ended ? LINK_ENDED : message), { ended, at }), href, context);
}

function videoViewer(href, file, context) {
  const { poster, startAt } = context;
  const video = el('video', 'viewer-video');
  Object.assign(video, { controls: true, playsInline: true, preload: 'metadata', src: href });
  if (poster) video.poster = poster;
  const node = el('div', 'viewer viewer-video-box', video);
  if (startAt) video.addEventListener('loadedmetadata', () => { video.currentTime = startAt; }, { once: true });
  video.addEventListener('error', () => { if (video.getAttribute('src')) void elementFailure(node, video, href, context, 'This browser cannot play this video format.'); });
  return { node, dispose: () => { video.pause(); video.removeAttribute('src'); video.load(); } };
}

/** The loudest sample in each of `count` equal parts, from 0 to 1. */
export function wavePeaks(samples, count) {
  const peaks = new Float32Array(count); const step = samples.length / count; let top = 0;
  for (let part = 0; part < count; part += 1) {
    const end = Math.floor((part + 1) * step); const stride = Math.max(1, Math.floor(step / 400));
    for (let at = Math.floor(part * step); at < end; at += stride) peaks[part] = Math.max(peaks[part], Math.abs(samples[at]));
    top = Math.max(top, peaks[part]);
  }
  return top ? peaks.map((peak) => peak / top) : peaks;
}

const PLAY = ['M7 4.6v10.8L15.6 10z'];
const PAUSE = ['M7 5v10', 'M13 5v10'];
/** 75 seconds is "1:15". */
export function clock(seconds) {
  const whole = Math.max(0, Math.floor(Number.isFinite(seconds) ? seconds : 0));
  const parts = [Math.floor(whole / 60) % 60, whole % 60];
  if (whole >= 3600) parts.unshift(Math.floor(whole / 3600));
  return parts.map((part, index) => (index ? String(part).padStart(2, '0') : part)).join(':');
}

/** The pixels that a finger moves in a tap. */
const TAP_SLOP = 10;
export const NO_DRAG = Object.freeze({ phase: 'idle' });

/**
 * A pointer on the wave of a sound: 'idle', 'undecided' or 'seeking'. A finger or a pen that lands there can start a swipe
 * of the page, so it seeks only when it moves more to the side than up or down, or leaves in the place where it landed.
 * The browser sends pointercancel when it takes the swipe, and lostpointercapture also for a release that got lost.
 */
export function nextDrag(drag, { type, pointerId, pointerType, button, clientX, clientY }) {
  const mine = drag.phase !== 'idle' && drag.id === pointerId;
  if (type === 'pointerdown') {
    if (button || (drag.phase !== 'idle' && !mine)) return { drag, seeks: false };
    const phase = pointerType === 'mouse' ? 'seeking' : 'undecided';
    return { drag: { phase, id: pointerId, x: clientX, y: clientY }, seeks: phase === 'seeking' };
  }
  if (!mine) return { drag, seeks: false };
  const aside = Math.abs(clientX - drag.x);
  const along = Math.abs(clientY - drag.y);
  switch (type) {
    case 'pointermove': {
      const phase = drag.phase === 'undecided' && aside > Math.max(TAP_SLOP, along) ? 'seeking' : drag.phase;
      return { drag: { ...drag, phase }, seeks: phase === 'seeking' };
    }
    case 'pointerup': return { drag: NO_DRAG, seeks: drag.phase === 'seeking' || along <= TAP_SLOP };
    case 'pointercancel':
    case 'lostpointercapture': return { drag: NO_DRAG, seeks: false };
    default: throw new Error('Unknown pointer event ' + type);
  }
}

// The waveform is also the slider, so one control shows the sound, the position and the way to seek.
function audioViewer(href, file, context) {
  const audio = el('audio');
  Object.assign(audio, { preload: 'metadata', src: href });
  const play = el('button', 'audio-play');
  play.type = 'button';
  const canvas = el('canvas', 'wave');
  canvas.tabIndex = 0;
  for (const [name, value] of [['role', 'slider'], ['aria-label', 'Position'], ['aria-valuemin', '0']]) canvas.setAttribute(name, value);
  const now = el('span', null, clock(0)); const total = el('span', null, '');
  const node = el('div', 'viewer viewer-audio-box', el('div', 'audio-card', play, el('div', 'audio-track', canvas, el('div', 'audio-times', now, total)), audio));
  const stop = new AbortController();
  let peaks = null; let frame = 0; let drawn = '';
  const draw = () => {
    frame = 0;
    if (!audio.paused) later();
    const width = canvas.clientWidth; const height = canvas.clientHeight;
    if (!width) return;
    const ratio = devicePixelRatio || 1;
    const bars = Math.floor(width / 5); const played = audio.duration ? audio.currentTime / audio.duration : 0;
    const style = getComputedStyle(canvas);
    const [done, rest] = ['--accent-ink', '--fg-3'].map((name) => style.getPropertyValue(name));
    // Most frames of the sound color no new bar.
    const key = [width, height, ratio, Math.ceil(played * bars), Boolean(peaks), done, rest, Math.floor(audio.currentTime), audio.duration].join();
    if (key === drawn) return;
    drawn = key;
    if (canvas.width !== Math.floor(width * ratio)) canvas.width = width * ratio;
    if (canvas.height !== Math.floor(height * ratio)) canvas.height = height * ratio;
    const pen = canvas.getContext('2d');
    pen.setTransform(ratio, 0, 0, ratio, 0, 0);
    pen.clearRect(0, 0, width, height);
    for (let bar = 0; bar < bars; bar += 1) {
      const peak = peaks ? peaks[Math.floor((bar / bars) * peaks.length)] : 0;
      const tall = Math.max(3, peak * height);
      pen.fillStyle = bar / bars < played ? done : rest;
      pen.beginPath(); pen.roundRect(bar * 5 + 1, (height - tall) / 2, 3, tall, 1.5); pen.fill();
    }
    now.textContent = clock(audio.currentTime);
    canvas.setAttribute('aria-valuenow', String(Math.round(audio.currentTime)));
    canvas.setAttribute('aria-valuetext', `${clock(audio.currentTime)} of ${clock(audio.duration)}`);
  };
  const later = () => { frame ||= requestAnimationFrame(draw); };
  const sync = () => {
    play.replaceChildren(icon(...(audio.paused ? PLAY : PAUSE)));
    play.classList.toggle('is-playing', !audio.paused);
    play.setAttribute('aria-label', audio.paused ? 'Play' : 'Pause');
    later();
  };
  const seek = (time) => { if (audio.duration) { audio.currentTime = Math.min(audio.duration, Math.max(0, time)); later(); } };
  const toggle = () => { if (audio.paused) audio.play().catch((error) => { if (error.name === 'NotAllowedError') console.warn('The browser did not start the sound.'); }); else audio.pause(); };
  play.addEventListener('click', toggle);
  for (const type of ['play', 'pause', 'ended']) audio.addEventListener(type, sync);
  for (const type of ['timeupdate', 'seeked']) audio.addEventListener(type, later);
  audio.addEventListener('loadedmetadata', () => { if (context.startAt) audio.currentTime = context.startAt; total.textContent = clock(audio.duration); canvas.setAttribute('aria-valuemax', String(Math.round(audio.duration))); later(); });
  audio.addEventListener('error', () => { if (audio.getAttribute('src')) void elementFailure(node, audio, href, context, 'This browser cannot play this audio format.'); });
  const point = (event) => seek(((event.clientX - canvas.getBoundingClientRect().left) / canvas.clientWidth) * audio.duration);
  let drag = NO_DRAG;
  for (const type of ['pointerdown', 'pointermove', 'pointerup', 'pointercancel', 'lostpointercapture']) {
    canvas.addEventListener(type, (event) => {
      const next = nextDrag(drag, event);
      if (type === 'pointerdown' && next.drag !== drag) canvas.setPointerCapture(event.pointerId);
      drag = next.drag;
      if (next.seeks) point(event);
    });
  }
  canvas.addEventListener('keydown', (event) => {
    const step = { ArrowLeft: -5, ArrowRight: 5, ArrowDown: -5, ArrowUp: 5 }[event.key];
    if (step) seek(audio.currentTime + step); else if (event.key === 'Home') seek(0); else if (event.key === 'End') seek(audio.duration); else if (event.key === ' ') toggle(); else return;
    event.preventDefault();
    event.stopPropagation();
  });
  const observer = new ResizeObserver(later);
  observer.observe(canvas);
  // A window that moves to a screen with other pixels keeps its size, so the observer does not see it.
  const watchPixels = () => matchMedia(`(resolution: ${devicePixelRatio || 1}dppx)`)
    .addEventListener('change', () => { later(); watchPixels(); }, { once: true, signal: stop.signal });
  watchPixels();
  sync();
  if (file.size <= WAVE_LIMIT) {
    (async () => {
      const response = await fetch(href, { credentials: 'omit', signal: stop.signal });
      const sound = await new OfflineAudioContext(1, 1, WAVE_RATE).decodeAudioData(await response.arrayBuffer());
      peaks = wavePeaks(sound.getChannelData(0), 600);
      later();
    })().catch((error) => { if (error.name !== 'AbortError') console.warn('This sound has no waveform.', error.name); });
  }
  return { node, dispose: () => { stop.abort(); observer.disconnect(); audio.pause(); cancelAnimationFrame(frame); audio.removeAttribute('src'); audio.load(); } };
}

// ---------------------------------------------------------------- table

const ROW = 36;

const GROW = 1.8;
/** The row number keeps its width. The columns share the room, up to a limit, and the rest stays free at the end. */
export function columnWidths([number, ...wanted], room) {
  const sum = (widths) => widths.reduce((total, width) => total + width, 0);
  const grow = Math.min(GROW, Math.max(1, (room - number) / (sum(wanted) || 1)));
  const widths = wanted.map((width) => Math.floor(width * grow));
  return [number, ...widths, Math.max(0, room - number - sum(widths))];
}

function tableViewer(href, file, context) {
  const scroller = el('div', 'grid-scroll');
  scroller.tabIndex = 0;
  const count = el('span', 'tool-label');
  const filter = el('input', 'tool-input');
  Object.assign(filter, { type: 'search', placeholder: 'Filter rows' });
  filter.setAttribute('aria-label', 'Filter rows');
  const node = el('div', 'viewer viewer-table', scroller);
  const stop = new AbortController();
  let head = []; let rows = []; let shown = []; let numeric = []; let sort = { column: -1, down: false }; let complete = true;
  const body = el('tbody'); const labels = el('tr'); const columns = el('colgroup');
  let drawn = ''; let wanted = [];

  const fitColumns = () => { for (const [at, width] of columnWidths(wanted, scroller.clientWidth).entries()) columns.children[at].style.width = `${width}px`; };
  const draw = () => {
    const from = Math.max(0, Math.floor(scroller.scrollTop / ROW) - 12);
    const to = Math.min(shown.length, from + Math.ceil(scroller.clientHeight / ROW) + 26);
    const key = `${from}:${to}:${sort.column}:${sort.down}:${filter.value}`;
    if (key === drawn) return;
    drawn = key;
    const spacer = (height) => { const row = el('tr', 'grid-space'); const cell = el('td'); cell.colSpan = head.length + 2; cell.style.height = `${height}px`; row.append(cell); return row; };
    const lines = shown.slice(from, to).map((index) => {
      const row = el('tr', null, el('th', null, String(index + 1)));
      head.forEach((_, column) => { const cell = el('td', numeric[column] ? 'is-number' : null, rows[index][column] ?? ''); if ((rows[index][column] || '').length > 40) cell.title = rows[index][column]; row.append(cell); });
      row.append(el('td', 'grid-rest'));
      return row;
    });
    body.replaceChildren(...(from ? [spacer(from * ROW)] : []), ...lines, ...(to < shown.length ? [spacer((shown.length - to) * ROW)] : []));
  };
  const arrange = () => {
    const query = filter.value.trim().toLowerCase();
    shown = rows.map((_, index) => index);
    if (query) shown = shown.filter((index) => rows[index].some((cell) => cell.toLowerCase().includes(query)));
    if (sort.column >= 0) {
      const value = (index) => (numeric[sort.column] ? numberOf(rows[index][sort.column]) ?? -Infinity : (rows[index][sort.column] ?? '').toLowerCase());
      const keys = new Map(shown.map((index) => [index, value(index)]));
      shown.sort((a, b) => { const x = keys.get(a); const y = keys.get(b); return ((x > y) - (x < y)) * (sort.down ? -1 : 1) || a - b; });
    }
    const total = rows.length.toLocaleString('en-US');
    count.textContent = query ? `${shown.length.toLocaleString('en-US')} of ${total}` : `${complete ? '' : 'First '}${total} ${rows.length === 1 ? 'row' : 'rows'}`;
    for (const [column, label] of [...labels.children].slice(1, -1).entries()) label.setAttribute('aria-sort', column === sort.column ? (sort.down ? 'descending' : 'ascending') : 'none');
    drawn = '';
    draw();
  };
  (async () => {
    const { text, size } = await readText(href, file.size > TABLE_LIMIT ? TABLE_LIMIT : 0, stop.signal);
    const parsed = parseDelimited(text, /\.tsv$/i.test(file.path) ? '\t' : guessDelimiter(text), 500_000);
    complete = parsed.complete && size >= file.size;
    const width = parsed.rows.reduce((most, row) => Math.max(most, row.length), 0);
    head = Array.from({ length: width }, (_, column) => parsed.rows[0]?.[column] || `Column ${column + 1}`);
    rows = parsed.rows.slice(1);
    const sample = rows.slice(0, 200);
    numeric = head.map((_, column) => { const cells = sample.map((row) => row[column]).filter(Boolean); return cells.length > 0 && cells.every((cell) => numberOf(cell) !== null); });
    const chars = head.map((name, column) => Math.min(44, Math.max(name.length + 3, ...sample.map((row) => (row[column] || '').length))));
    wanted = [String(rows.length).length + 1, ...chars].map((wide) => Math.round(wide * 8.2 + 26));
    columns.append(...wanted.map(() => el('col')), el('col'));
    labels.append(el('th', 'grid-corner'), ...head.map((name, column) => {
      const press = el('button', 'grid-head', name);
      press.type = 'button';
      press.title = `Sort by ${name}`;
      press.addEventListener('click', () => { sort = sort.column !== column ? { column, down: false } : sort.down ? { column: -1, down: false } : { column, down: true }; arrange(); });
      return el('th', numeric[column] ? 'is-number' : null, press);
    }), el('td', 'grid-rest'));
    scroller.replaceChildren(el('table', 'grid', columns, el('thead', null, labels), body));
    fitColumns();
    arrange();
  })().catch((error) => failure(node, error, href, context));
  scroller.addEventListener('scroll', draw, { passive: true });
  const filtering = createTypingTask(() => { scroller.scrollTop = 0; arrange(); }, { isLarge: () => rows.length * head.length > 50_000 });
  filter.addEventListener('input', filtering.typed);
  // A letter stays in the field. A command such as the search goes on to the app.
  filter.addEventListener('keydown', (event) => { if (!event.metaKey && !event.ctrlKey) event.stopPropagation(); });
  const observer = new ResizeObserver(() => { if (head.length) { fitColumns(); drawn = ''; draw(); } });
  observer.observe(scroller);
  return { node, tools: [filter, count], dispose: () => { stop.abort(); filtering.stop(); observer.disconnect(); } };
}

// ---------------------------------------------------------------- text and code

const BLOCK = 200;

function textViewer(href, file, context) {
  const extension = file.path.split('.').pop().toLowerCase();
  const code = el('div', 'code-lines');
  const node = el('div', 'viewer viewer-text', code);
  node.tabIndex = 0;
  const count = el('span', 'tool-label');
  const label = createCopyLabel(count);
  const stop = new AbortController();
  let source = '';
  (async () => {
    const { text, size } = await readText(href, file.size > TEXT_LIMIT ? TEXT_LIMIT : 0, stop.signal);
    source = text;
    if (extension === 'json' && !text.trimEnd().includes('\n')) {
      try {
        source = JSON.stringify(JSON.parse(text), null, 2);
      } catch (err) {
        if (!(err instanceof SyntaxError)) throw err;
        source = text;
      }
    }
    const lines = source.replace(/\r\n?/g, '\n').replace(/\n$/, '').split('\n');
    node.style.setProperty('--digits', String(String(lines.length).length));
    const colored = colorLines(lines, extension);
    const blocks = [];
    for (let from = 0; from < lines.length; from += BLOCK) {
      const block = el('div', 'code-block');
      const slice = colored.slice(from, from + BLOCK);
      // The browser skips a block that is off screen, so a long file still scrolls smoothly.
      block.style.containIntrinsicSize = `auto ${slice.length * 22}px`;
      block.append(...slice.map((parts) => el('div', 'code-line', ...parts.map(([kind, part]) => (kind ? el('span', `code-${kind}`, part) : part)))));
      block.style.counterReset = `line ${from}`;
      blocks.push(block);
    }
    code.replaceChildren(...blocks);
    label.set(`${size < file.size ? `First ${formatSize(size)} of ${formatSize(file.size)}, ` : ''}${lines.length.toLocaleString('en-US')} ${lines.length === 1 ? 'line' : 'lines'}`);
  })().catch((error) => failure(node, error, href, context));
  const wrap = toolButton('Wrap long lines', ICONS.wrap, (button) => button.setAttribute('aria-pressed', String(node.classList.toggle('is-wrapped'))));
  wrap.setAttribute('aria-pressed', 'false');
  const copy = toolButton('Copy all', ICONS.copy, async () => {
    try {
      if (!navigator?.clipboard?.writeText) throw new Error('Clipboard unavailable');
      await navigator.clipboard.writeText(source);
      label.copied();
    } catch (error) {
      console.warn('Could not copy file text.', error?.name);
      label.failed();
    }
  });
  return { node, tools: [count, wrap, copy], dispose() { stop.abort(); label.dispose(); } };
}

// ---------------------------------------------------------------- document

const DOCUMENT_LIMIT = 1_000_000;

/** A Markdown file, set as a document. A link to another file of the artifact opens that file here. */
function documentViewer(href, file, context) {
  if (file.size > DOCUMENT_LIMIT || !context.renderDocument) return textViewer(href, file, context);
  const plain = textViewer(href, file, context);
  const sheet = el('div', 'artifact artifact-markdown');
  const paper = el('div', 'viewer-document', sheet);
  paper.tabIndex = 0;
  const node = el('div', 'viewer', paper);
  const stop = new AbortController();
  readText(href, 0, stop.signal)
    .then(({ text }) => sheet.replaceChildren(context.renderDocument(text, file.path)))
    .catch((error) => failure(paper, error, href, context));
  sheet.addEventListener('click', (event) => {
    const link = event.target.closest?.('a[href]');
    if (!link || event.metaKey || event.ctrlKey || event.shiftKey) return;
    const other = context.files.find((entry) => context.hrefOf(entry.path) === link.getAttribute('href').split('#')[0]);
    if (!other) return;
    event.preventDefault();
    context.onOpen(other.path);
  });
  // No tools on a document: they would cover its text. The menu of the artifact shows its source.
  let source = false;
  return {
    node,
    get tools() { return source ? plain.tools : []; },
    get source() { return source; },
    set source(on) { source = on; node.replaceChildren(on ? plain.node : paper); },
    dispose() { stop.abort(); plain.dispose(); }
  };
}

// ---------------------------------------------------------------- folder and other files

function folderViewer(_href, _file, { files, hrefOf, onOpen }) {
  const list = el('ul', 'file-grid');
  for (const file of files) {
    // A thumbnail is the picture itself, so a large one shows its icon.
    const small = file.viewer === 'image' && file.size <= THUMB_LIMIT;
    const picture = small ? el('img', 'file-thumb') : el('span', 'file-thumb', icon(...(ICONS[file.viewer] || ICONS.download)));
    if (small) Object.assign(picture, { loading: 'lazy', alt: '', src: hrefOf(file.path) });
    const folder = file.path.split('/').slice(0, -1).join('/');
    const card = el('button', 'file-card', picture, el('span', 'file-name', file.path.split('/').pop()), el('span', 'file-note', [folder, formatSize(file.size)].filter(Boolean).join(' · ')));
    card.type = 'button';
    card.addEventListener('click', () => onOpen(file.path));
    list.append(el('li', null, card));
  }
  return { node: el('div', 'viewer viewer-folder', list), dispose() {} };
}

function plainFile(href, file) {
  const save = el('a', 'btn btn-primary', icon(...ICONS.save), 'Download');
  save.href = `${href}?download=1`;
  return { node: el('div', 'viewer viewer-file', el('div', 'viewer-note', el('span', 'file-thumb', icon(...ICONS.download)), el('strong', null, file.path.split('/').pop()), el('span', 'file-note', formatSize(file.size)), save)), dispose() {} };
}

const VIEWERS = Object.freeze({ image: imageViewer, video: videoViewer, audio: audioViewer, table: tableViewer, text: textViewer, markdown: documentViewer, folder: folderViewer, download: plainFile });

export function createViewer(kind, href, file, context) {
  closeOverlay();
  const make = Object.hasOwn(VIEWERS, kind) ? VIEWERS[kind] : plainFile;
  return make(href, file, context);
}

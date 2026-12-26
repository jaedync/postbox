import { pdfjsLib } from './pdf-engine.js';
import { EventBus, FindState, LinkTarget, PDFFindController, PDFLinkService, PDFViewer } from 'pdfjs-dist/legacy/web/pdf_viewer.mjs';
import { CHROME, COARSE, el, fail, fileName, icon, linkError, onTheme, passKeysToStage, setProgress, setState, sourceUrl } from './shared.js';

// document.currentScript is set only while a classic script runs, so read it now.
const HERE = new URL('./', document.currentScript.src).href;

const WORKER_LIMIT_MS = 5000;

/** Fonts, character maps and image decoders are one file, fetched only when a document needs one. */
let pack;
class PackedData {
  async fetch({ filename }) {
    pack ||= fetch(`${HERE}pdf.data`, { credentials: 'omit' }).then(async (response) => {
      if (!response.ok) throw new Error(`pdf.data: ${response.status}`);
      const buffer = await response.arrayBuffer();
      const size = new DataView(buffer).getUint32(0, true);
      return { buffer, start: 4 + size, index: JSON.parse(new TextDecoder().decode(new Uint8Array(buffer, 4, size))) };
    });
    const { buffer, start, index } = await pack;
    const entry = index[filename];
    if (!entry) throw new Error(`Missing PDF data: ${filename}`);
    return new Uint8Array(buffer.slice(start + entry[0], start + entry[0] + entry[1]));
  }
}

// A worker needs the origin of its page. This page has an opaque origin, so the worker comes from a blob.
// Chromium refuses a module worker from a blob here, and then PDF.js reads the document in the page.
// So the viewer starts a classic worker. If the start fails, the script runs in the page.
async function startWorker() {
  const response = await fetch(`${HERE}pdf.worker.js`, { credentials: 'omit' });
  if (!response.ok) throw new Error('The PDF reader did not load. Try again.');
  const script = URL.createObjectURL(new Blob([await response.text()], { type: 'text/javascript' }));
  let worker;
  let started = false;
  try {
    started = await new Promise((done) => {
      worker = new Worker(script);
      worker.addEventListener('message', () => done(true), { once: true });
      worker.addEventListener('error', () => done(false), { once: true });
      setTimeout(done, WORKER_LIMIT_MS, false);
    });
  } catch (err) {
    console.warn('PDF worker startup failed; falling back to main thread:', err?.name || err);
    started = false;
  }
  if (started) pdfjsLib.GlobalWorkerOptions.workerPort = worker;
  else { worker?.terminate(); await import(script); }
}

const ICONS = {
  minus: 'M4.5 10h11', plus: ['M4.5 10h11', 'M10 4.5v11'],
  fit: ['M3.5 5v10', 'M16.5 5v10', 'M6 10h8', 'M8 7.8 5.8 10 8 12.2', 'M12 7.8l2.2 2.2-2.2 2.2'],
  find: ['M9 3.8a5.2 5.2 0 1 0 0 10.4A5.2 5.2 0 0 0 9 3.8z', 'M13 13l3.5 3.5'],
  up: 'M5.5 12.5 10 8l4.5 4.5', down: 'M5.5 7.5 10 12l4.5-4.5', close: ['M5 5l10 10', 'M15 5 5 15']
};
const button = (label, art, press, extra = {}) => el('button', { type: 'button', title: label, 'aria-label': label, onclick: press, ...extra }, icon(art));

function buildFind(bus, container) {
  const count = el('label', { 'aria-live': 'polite' });
  const input = el('input', { type: 'search', placeholder: 'Find in document', 'aria-label': 'Find in document', autocomplete: 'off' });
  const run = (type, findPrevious = false) => bus.dispatch('find', { source: input, type, query: input.value, caseSensitive: false, entireWord: false, highlightAll: true, findPrevious, matchDiacritics: false });
  const bar = el('div', { class: 'tools', id: 'find', role: 'search', hidden: true }, input, count,
    button('Previous match', ICONS.up, () => run('again', true)), button('Next match', ICONS.down, () => run('again')), button('Close', ICONS.close, () => close()));
  const show = ({ matchesCount, state }) => {
    count.textContent = !input.value ? '' : state === FindState.NOT_FOUND ? 'None' : matchesCount?.total ? `${matchesCount.current} of ${matchesCount.total}` : '';
  };
  bus.on('updatefindmatchescount', show);
  bus.on('updatefindcontrolstate', show);
  input.addEventListener('input', () => run(''));
  input.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') { event.preventDefault(); run('again', event.shiftKey); }
    if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); close(); }
  });
  function open() { bar.hidden = false; input.focus(); input.select(); if (input.value) run(''); }
  function close() { bar.hidden = true; bus.dispatch('findbarclose', { source: input }); container.focus(); }
  document.body.append(bar);
  return open;
}

function buildTools(viewer, bus, container, count, fit) {
  const page = el('input', { type: 'text', inputmode: 'numeric', value: '1', 'aria-label': 'Page' });
  const zoom = el('button', { type: 'button', class: 'wide', title: 'Actual size', 'aria-label': 'Actual size', onclick: () => { viewer.currentScale = 1; } });
  const openFind = buildFind(bus, container);
  const go = () => { const wanted = Number.parseInt(page.value, 10); if (wanted >= 1 && wanted <= count) viewer.currentPageNumber = wanted; page.value = String(viewer.currentPageNumber); };
  page.addEventListener('change', go);
  page.addEventListener('focus', () => page.select());
  page.addEventListener('keydown', (event) => { if (event.key === 'Enter') { go(); container.focus(); } });
  bus.on('pagechanging', ({ pageNumber }) => { if (document.activeElement !== page) page.value = String(pageNumber); });
  bus.on('scalechanging', ({ scale }) => { zoom.textContent = `${Math.round(scale * 100)}%`; });
  zoom.textContent = `${Math.round(viewer.currentScale * 100)}%`;
  document.body.append(el('div', { class: 'tools', role: 'toolbar', 'aria-label': 'Document view' },
    el('label', {}, page, `of ${count}`), el('span', { class: 'rule' }),
    button('Zoom out', ICONS.minus, () => viewer.decreaseScale()), zoom, button('Zoom in', ICONS.plus, () => viewer.increaseScale()),
    button('Fit width', ICONS.fit, fit), el('span', { class: 'rule' }), button('Find', ICONS.find, openFind)));
  addEventListener('keydown', (event) => {
    if (!event.metaKey && !event.ctrlKey) return;
    const act = { f: openFind, '=': () => viewer.increaseScale(), '+': () => viewer.increaseScale(), '-': () => viewer.decreaseScale(), 0: fit }[event.key.toLowerCase()];
    if (act) { event.preventDefault(); act(); }
  });
}

/** Pinch on a trackpad or a touch screen scales the document, not the whole page. */
function buildPinch(viewer, container) {
  const scaleBy = (factor, x, y) => { if (factor > 0 && factor !== 1) viewer.updateScale({ drawingDelay: 300, scaleFactor: factor, origin: [x, y] }); };
  let last = 1;
  container.addEventListener('gesturestart', (event) => { event.preventDefault(); last = 1; });
  container.addEventListener('gesturechange', (event) => { event.preventDefault(); scaleBy(event.scale / last, event.clientX, event.clientY); last = event.scale; });
  container.addEventListener('gestureend', (event) => event.preventDefault());
  container.addEventListener('wheel', (event) => {
    if (!event.ctrlKey) return;
    event.preventDefault();
    scaleBy(Math.exp(-event.deltaY / 100), event.clientX, event.clientY);
  }, { passive: false });
}

async function start() {
  onTheme();
  passKeysToStage();
  const url = sourceUrl();
  document.title = fileName(url);
  await startWorker();
  const container = document.getElementById('pages');
  const bus = new EventBus();
  const linkService = new PDFLinkService({ eventBus: bus, externalLinkTarget: LinkTarget.BLANK, externalLinkRel: 'noopener noreferrer nofollow' });
  const findController = new PDFFindController({ linkService, eventBus: bus });
  const viewer = new PDFViewer({
    container, viewer: document.getElementById('viewer'), eventBus: bus, linkService, findController,
    annotationMode: pdfjsLib.AnnotationMode.ENABLE, annotationEditorMode: pdfjsLib.AnnotationEditorType.DISABLE,
    // Safari on a phone or tablet refuses a canvas above 16.7 million pixels.
    maxCanvasPixels: COARSE ? 16777216 : 2 ** 25, removePageBorders: false
  });
  linkService.setViewer(viewer);
  const drawn = new Promise((resolve) => bus.on('pagerendered', resolve, { once: true }));
  // On a wide screen a page at full width is too large to read, so the fit has an upper limit.
  let fitted = true;
  const fit = () => { viewer.currentScaleValue = 'page-width'; if (viewer.currentScale > 1.5) viewer.currentScale = 1.5; fitted = true; };
  // PDF.js scrolls to the edge of page 1 and hides the space above it.
  bus.on('pagesinit', () => { fit(); container.scrollTop = 0; });
  const task = pdfjsLib.getDocument({ url: url.href, withCredentials: false, useWorkerFetch: false, BinaryDataFactory: PackedData, cMapUrl: 'pack/', cMapPacked: true, standardFontDataUrl: 'pack/', wasmUrl: 'pack/', isEvalSupported: false });
  task.onProgress = ({ loaded, total }) => setProgress(loaded, total);
  task.onPassword = (answer, reason) => {
    const input = el('input', { type: 'password', 'aria-label': 'Password', autocomplete: 'off' });
    const form = el('form', { class: 'password', onsubmit: (event) => { event.preventDefault(); form.remove(); setState('loading', 'Opening the document'); answer(input.value); } }, input, el('button', { type: 'submit' }, 'Open'));
    setState('password', reason === pdfjsLib.PasswordResponses.INCORRECT_PASSWORD ? 'That password does not open this document.' : 'This document needs a password.');
    document.getElementById('note').append(form);
    input.focus();
  };
  const pdf = await task.promise.catch((error) => { throw error?.status >= 400 ? linkError(error.status) : new Error(error?.name === 'InvalidPDFException' ? 'This file is not a readable PDF. Download it to check it in another program.' : error?.message || 'This document cannot be shown.'); });
  viewer.setDocument(pdf);
  linkService.setDocument(pdf, null);
  await drawn;
  if (CHROME) { buildTools(viewer, bus, container, pdf.numPages, fit); buildPinch(viewer, container); bus.on('scalechanging', ({ presetValue, scale }) => { fitted = presetValue === 'page-width' || (fitted && scale === 1.5); }); }
  let width = container.clientWidth;
  new ResizeObserver(() => {
    if (container.clientWidth === width) return;
    width = container.clientWidth;
    if (fitted) fit(); else viewer.update();
  }).observe(container);
  setState('ready');
}

start().catch((error) => fail(error, error.message || 'This document cannot be shown.'));

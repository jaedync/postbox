// Pictures of a document or a gallery at full size, one at a time, with the zoom and pan of the stage.

import { holdBack } from './layers.js';
import { closeOverlay } from './overlay.js';
import { createViewer, el, icon } from './viewers.js';

const CLOSE = ['M5 5l10 10', 'M15 5 5 15'];
const PREVIOUS = ['M12.5 4.5 7 10l5.5 5.5'];
const NEXT = ['M7.5 4.5 13 10l-5.5 5.5'];
const SWIPE = 56;

function control(cls, label, art, run) {
  const button = el('button', `lightbox-btn ${cls}`, icon(...art));
  button.type = 'button';
  button.setAttribute('aria-label', label);
  button.addEventListener('click', run);
  return button;
}

let close = null;
export const closeLightbox = () => close?.();

/** `pictures` is a list of { src, title, caption }. */
export function openLightbox(pictures, start = 0) {
  if (!pictures.length) return;
  close?.();
  closeOverlay();
  const root = el('dialog', 'lightbox');
  const body = el('div', 'lightbox-body');
  const title = el('span', 'lightbox-title');
  const count = el('span', 'lightbox-count');
  const back = control('lightbox-previous', 'Previous picture', PREVIOUS, () => show(at - 1));
  const next = control('lightbox-next', 'Next picture', NEXT, () => show(at + 1));
  const shut = control('lightbox-close', 'Close', CLOSE, () => close?.());
  root.append(body, el('div', 'lightbox-foot', title, count), back, next, shut);
  const returnTo = document.activeElement;
  let at = -1; let viewer = null; let press = null;

  function show(index) {
    if (index < 0 || index >= pictures.length || index === at) return;
    at = index;
    const { src, title: name = '', caption = '' } = pictures[at];
    viewer?.dispose();
    viewer = createViewer('image', src, { path: 'picture', size: 0, mime: /^data:image\/svg|\.svg(?:$|\?)/i.test(src) ? 'image/svg+xml' : '' }, {});
    viewer.node.querySelector('img')?.setAttribute('alt', name || caption);
    body.replaceChildren(viewer.node);
    title.textContent = name || caption;
    root.setAttribute('aria-label', name || caption || 'Picture');
    count.textContent = pictures.length > 1 ? `${at + 1} of ${pictures.length}` : '';
    back.hidden = at === 0;
    next.hidden = at === pictures.length - 1;
    if (root.open) viewer.node.focus({ preventScroll: true });
  }

  // A picture that fits the screen does not pan, so a drag to the side goes to the next one, and a
  // press beside the picture closes the view.
  const fits = () => !viewer.node.classList.contains('can-pan');
  body.addEventListener('pointerdown', (event) => {
    press = event.isPrimary && fits() ? { x: event.clientX, y: event.clientY, beside: event.target === viewer.node } : null;
  }, { capture: true });
  body.addEventListener('pointerup', (event) => {
    if (!press || !event.isPrimary) return;
    const dx = event.clientX - press.x; const dy = event.clientY - press.y; const { beside } = press;
    press = null;
    if (beside && Math.hypot(dx, dy) < 8) close?.();
    else if (Math.abs(dx) > SWIPE && Math.abs(dx) > Math.abs(dy) * 1.5) show(at + (dx < 0 ? 1 : -1));
  });
  root.addEventListener('keydown', (event) => {
    if (event.key === 'ArrowLeft' && fits()) show(at - 1);
    else if (event.key === 'ArrowRight' && fits()) show(at + 1);
    // Mail shortcuts must not act on the list behind the picture.
    event.stopPropagation();
  });
  root.addEventListener('close', () => close?.());
  const release = holdBack(() => close?.());
  close = () => {
    close = null;
    release();
    viewer?.dispose();
    root.close();
    root.remove();
    if (returnTo?.isConnected) returnTo.focus({ preventScroll: true });
  };

  show(Math.min(Math.max(start, 0), pictures.length - 1));
  document.body.append(root);
  root.showModal();
  viewer.node.focus({ preventScroll: true });
}

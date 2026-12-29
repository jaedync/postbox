import { createAvatarNode, setAvatarPhotos } from './avatars.js';

const SIDE = 192;
const MAX_BYTES = 12 * 1024 * 1024;
const sizeError = 'Choose a PNG or JPEG up to 12 MB and 24 megapixels.';

/** @typedef {'Ready'|'Opening'|'Cropping'|'Saving'|'ConfirmRemoval'|'Removing'} PhotoPhase */
/** @param {PhotoPhase} phase */
export function transitionPhotoEditor(phase, action) {
  switch (phase) {
    case 'Ready':
      return action === 'choose' ? 'Opening' : action === 'remove' ? 'ConfirmRemoval' : phase;
    case 'Opening':
      return action === 'decoded' ? 'Cropping' : action === 'failed' ? 'Ready' : phase;
    case 'Cropping':
      return action === 'save' ? 'Saving' : action === 'cancel' ? 'Ready' : phase;
    case 'Saving':
      return action === 'done' ? 'Ready' : action === 'failed' ? 'Cropping' : phase;
    case 'ConfirmRemoval':
      return action === 'confirm' ? 'Removing' : action === 'cancel' ? 'Ready' : phase;
    case 'Removing':
      return action === 'done' || action === 'failed' ? 'Ready' : phase;
    default: throw new Error('Unknown photo editor phase.');
  }
}

/** The hub has not answered a change yet, so the editor keeps its controls. */
export const isPhotoChanging = (phase) => phase === 'Saving' || phase === 'Removing';

// Do not trust file names or MIME hints. Bound both axes and the pixel count
// before asking WebKit to decode a local image. Never create URLs from file text.
export function imageDimensions(bytes) {
  const data = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const check = (width, height, type) => width && height && width <= 8192 && height <= 8192 &&
    width * height <= 24_000_000 ? { width, height, type } : null;
  if (bytes.length >= 33 && data.getUint32(0) === 0x89504e47 && data.getUint32(4) === 0x0d0a1a0a &&
      data.getUint32(8) === 13 && data.getUint32(12) === 0x49484452) {
    return check(data.getUint32(16), data.getUint32(20), 'image/png');
  }
  if (bytes[0] !== 255 || bytes[1] !== 216) return null;
  // JPEG segments are length prefixed; stop at the first frame, not a thumbnail in EXIF.
  let offset = 2;
  while (offset + 4 <= bytes.length && bytes[offset++] === 255) {
    while (bytes[offset] === 255) offset++;
    if (offset + 3 > bytes.length) return null;
    const marker = bytes[offset++];
    const length = data.getUint16(offset);
    if (length < 2 || offset + length > bytes.length || marker === 218 || marker === 217) return null;
    if ([192, 193, 194].includes(marker) && length >= 8) {
      return check(data.getUint16(offset + 5), data.getUint16(offset + 3), 'image/jpeg');
    }
    offset += length;
  }
  return null;
}

async function openPhoto(file) {
  if (!file.size || file.size > MAX_BYTES) throw new Error(sizeError);
  const info = imageDimensions(new Uint8Array(await file.arrayBuffer()));
  if (!info) throw new Error(sizeError);
  const image = await createImageBitmap(file.slice(0, file.size, info.type));
  if (image.width * image.height !== info.width * info.height) {
    image.close();
    throw new Error(sizeError);
  }
  return image;
}

const clamp = n => Math.max(0, Math.min(1, n));
export function cropSquare(width, height, zoom, x = 0.5, y = 0.5) {
  const side = Math.min(width, height) / zoom;
  return { x: (width - side) * clamp(x), y: (height - side) * clamp(y), side };
}

function element(tag, cls, text) {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text) node.textContent = text;
  return node;
}

function button(label, onClick, kind = 'secondary') {
  const node = element('button', `btn btn-${kind}`, label);
  node.type = 'button';
  node.addEventListener('click', onClick);
  return node;
}

/** `hasPhoto()` reads the index, which can change while the editor is open. */
function createEditor(section, viewer, hasPhoto, onChange) {
  let phase = 'Ready';
  let bitmap = null;
  let x = 0.5, y = 0.5;
  const input = element('input');
  input.type = 'file';
  input.accept = 'image/png,image/jpeg';
  input.hidden = true;
  const select = button('Choose photo', () => input.click());
  const remove = button('Remove photo', () => move('remove'), 'quiet');
  const confirm = button('Remove', () => submit('confirm'), 'danger');
  const save = button('Save photo', () => submit('save'), 'primary');
  const cancel = button('Cancel', () => move('cancel'), 'quiet');
  const actions = element('div', 'photo-actions');
  const row = element('div', 'photo-row');
  const notice = element('p', 'photo-notice');
  notice.setAttribute('role', 'status');
  const canvas = element('canvas');
  canvas.width = canvas.height = SIDE;
  canvas.tabIndex = 0;
  canvas.setAttribute('aria-label', 'Photo crop. Drag or use arrow keys to move.');
  const zoom = element('input');
  Object.assign(zoom, { type: 'range', min: '1', max: '4', step: '0.05', value: '1' });
  const label = element('label', 'settings-sub-label', 'Zoom');
  label.append(zoom);
  const adjust = element('div', 'photo-adjust');
  section.replaceChildren(element('h3', 'section-heading', 'Profile photo'), input, row, notice);

  function draw() {
    const crop = cropSquare(bitmap.width, bitmap.height, zoom.valueAsNumber, x, y);
    const ctx = canvas.getContext('2d');
    ctx.clearRect(0, 0, SIDE, SIDE);
    ctx.drawImage(bitmap, crop.x, crop.y, crop.side, crop.side, 0, 0, SIDE, SIDE);
  }
  zoom.addEventListener('input', draw);
  canvas.addEventListener('keydown', e => {
    if (phase !== 'Cropping' || !['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight'].includes(e.key)) return;
    e.preventDefault();
    x = clamp(x + (e.key === 'ArrowLeft' ? 0.05 : e.key === 'ArrowRight' ? -0.05 : 0));
    y = clamp(y + (e.key === 'ArrowUp' ? 0.05 : e.key === 'ArrowDown' ? -0.05 : 0));
    draw();
  });
  canvas.addEventListener('pointerdown', e => {
    if (phase !== 'Cropping' || !e.isPrimary) return;
    const startX = x, startY = y;
    const { side } = cropSquare(bitmap.width, bitmap.height, zoom.valueAsNumber);
    const scale = side / canvas.clientWidth;
    canvas.setPointerCapture(e.pointerId);
    canvas.onpointermove = event => {
      if (event.pointerId !== e.pointerId || phase !== 'Cropping') return;
      if (bitmap.width > side) x = clamp(startX - (event.clientX - e.clientX) * scale / (bitmap.width - side));
      if (bitmap.height > side) y = clamp(startY - (event.clientY - e.clientY) * scale / (bitmap.height - side));
      draw();
    };
    canvas.onlostpointercapture = () => { canvas.onpointermove = null; };
  });

  function dispose() {
    bitmap?.close();
    bitmap = null;
    canvas.getContext('2d').clearRect(0, 0, SIDE, SIDE);
  }
  function move(action) {
    phase = transitionPhotoEditor(phase, action);
    notice.classList.toggle('is-error', action === 'failed');
    notice.textContent = '';
    select.disabled = remove.disabled = phase === 'Opening';
    save.disabled = cancel.disabled = zoom.disabled = confirm.disabled = isPhotoChanging(phase);
    switch (phase) {
      case 'Ready':
        dispose();
        select.textContent = hasPhoto() ? 'Replace photo' : 'Choose photo';
        actions.replaceChildren(select);
        if (hasPhoto()) actions.append(remove);
        row.replaceChildren(createAvatarNode(viewer.handle, viewer.via, 56), actions);
        if (action === 'cancel') select.focus();
        break;
      case 'Opening':
        notice.textContent = 'Opening photo…';
        break;
      case 'Cropping':
        actions.replaceChildren(save, cancel);
        adjust.replaceChildren(label, actions);
        row.replaceChildren(canvas, adjust);
        draw();
        if (action === 'decoded') {
          notice.textContent = 'Drag to move. People and agents on this hub can see the saved photo.';
          zoom.focus({ preventScroll: true });
          section.scrollIntoView({ block: 'nearest' });
        }
        break;
      case 'ConfirmRemoval':
        actions.replaceChildren(element('span', 'meta-text', 'Remove photo?'), confirm, cancel);
        cancel.focus();
        break;
      case 'Saving': notice.textContent = 'Saving photo…'; break;
      case 'Removing': notice.textContent = 'Removing photo…'; break;
    }
  }
  input.addEventListener('change', async () => {
    const file = input.files[0];
    input.value = '';
    if (!file || phase !== 'Ready') return;
    move('choose');
    try {
      bitmap = await openPhoto(file);
      if (!row.isConnected) return dispose();
      x = y = 0.5;
      zoom.value = '1';
      move('decoded');
    } catch {
      move('failed');
      notice.textContent = sizeError;
    }
  });
  async function submit(action) {
    if (transitionPhotoEditor(phase, action) === phase) return;
    move(action);
    try {
      const image = action === 'save' ? await new Promise(resolve => canvas.toBlob(resolve, 'image/png')) : null;
      if (action === 'save' && !image) throw new Error('Could not encode photo.');
      await onChange(viewer, image);
      if (!section.contains(row)) return;
      move('done');
      notice.textContent = image ? 'Photo saved.' : 'Photo removed.';
      if (row.isConnected) select.focus();
    } catch {
      if (!section.contains(row)) return;
      move('failed');
      notice.textContent = 'Could not update the photo. Try again.';
    }
  }
  move('init');
  return { dispose, get phase() { return phase; } };
}

// Refresh the small index with the viewer. Do not cache pixels across sign-out,
// replace a live crop during routine refreshes or accept a pre-save response.
export function createProfilePhotos(api) {
  let sequence = 0;
  let viewer = null;
  let entries = [];
  let section = null;
  let editor = null;
  const current = () => entries.find(p => p.handle === viewer?.handle && p.via === viewer?.via);
  const paint = () => setAvatarPhotos(entries, revision => api.getProfilePhoto(revision));
  function render() {
    editor?.dispose();
    editor = null;
    if (!section) return;
    section.replaceChildren();
    section.hidden = viewer?.via !== 'human';
    if (!section.hidden) editor = createEditor(section, viewer, () => Boolean(current()), change);
  }
  async function change(owner, image) {
    if (owner !== viewer) return;
    const saved = await api.changeProfilePhoto(owner, image);
    if (owner !== viewer) return;
    if (saved?.via !== owner.via || saved?.handle !== owner.handle || Boolean(saved.revision) !== Boolean(image)) {
      throw new Error('Unexpected photo response.');
    }
    sequence++;
    const old = current();
    entries = entries.filter(p => p !== old);
    if (saved.revision) entries.push(saved);
    paint();
  }
  function clear() {
    sequence++;
    viewer = null;
    entries = [];
    paint();
    render();
  }
  return {
    clear,
    async refresh(nextViewer) {
      const ticket = ++sequence;
      try {
        const next = await api.listProfilePhotos();
        if (ticket !== sequence) return;
        if (!Array.isArray(next)) throw new Error('Invalid photo index.');
        const previous = current()?.revision;
        const changed = nextViewer.via !== viewer?.via || nextViewer.handle !== viewer?.handle;
        if (changed) viewer = nextViewer;
        entries = next;
        paint();
        // Another device can change the photo during a save here. The editor shows the result of that save itself.
        if (changed || (previous !== current()?.revision && !isPhotoChanging(editor?.phase))) render();
      } catch (error) {
        if (ticket !== sequence) return;
        if ([401, 403, 404].includes(error?.status)) clear();
        else console.warn('Could not refresh profile photos.');
      }
    },
    settings() {
      if (section) return section;
      section = element('section', 'settings-card');
      section.id = 'photo-settings';
      render();
      return section;
    },
    leaveSettings() {
      // Keep the same controls until a submitted change settles. Reopening
      // Settings must not enable a second write or leave stale buttons behind.
      if (isPhotoChanging(editor?.phase)) return;
      section = null;
      render();
    },
  };
}

import test from 'node:test';
import assert from 'node:assert/strict';
import { createApiClient } from '../src/api.js';
import { cropSquare, imageDimensions, isPhotoChanging, transitionPhotoEditor } from '../src/profile-photos.js';

function random(seed) {
  return maximum => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return Math.floor(seed * maximum / 2 ** 32);
  };
}

test('a crop stays inside the image for 10,000 sizes, zooms and pan offsets', () => {
  const next = random(6083);
  for (let n = 0; n < 10000; n++) {
    const w = next(8192) + 1, h = next(8192) + 1;
    const { x, y, side } = cropSquare(w, h, 1 + next(301) / 100, next(300) / 100 - 1, next(300) / 100 - 1);
    assert.ok(side > 0 && side <= Math.min(w, h));
    assert.ok(x >= 0 && x + side <= w + 1e-9);
    assert.ok(y >= 0 && y + side <= h + 1e-9);
  }
  assert.deepEqual(cropSquare(640, 480, 2), { x: 200, y: 120, side: 240 });
});

test('the editor needs an explicit save or confirmed removal, including after errors', () => {
  const next = random(3341);
  const actions = ['choose', 'decoded', 'cancel', 'save', 'remove', 'confirm', 'failed', 'done', 'unrelated'];
  const phases = ['Ready', 'Opening', 'Cropping', 'Saving', 'ConfirmRemoval', 'Removing'];
  let phase = 'Ready';
  const visited = new Set();
  for (let i = 0; i < 20000; i++) {
    const action = actions[next(actions.length)];
    const after = transitionPhotoEditor(phase, action);
    assert.ok(phases.includes(after));
    visited.add(after);
    if (after === 'Saving' && phase !== after) assert.deepEqual([phase, action], ['Cropping', 'save']);
    if (after === 'Removing' && phase !== after) assert.deepEqual([phase, action], ['ConfirmRemoval', 'confirm']);
    if (['Removing', 'Saving'].includes(phase) && !['done', 'failed'].includes(action)) assert.equal(after, phase);
    phase = after;
  }
  assert.equal(visited.size, phases.length);
  assert.equal(transitionPhotoEditor('Saving', 'failed'), 'Cropping');
});

test('malformed file headers fail closed before invoking a browser decoder', () => {
  const next = random(8930);
  for (let i = 0; i < 600; i++) {
    const bytes = Uint8Array.from({ length: next(256) }, () => next(256));
    if (i % 2 === 0) { bytes[0] = 255; bytes[1] = 216; }
    assert.equal(imageDimensions(bytes), null);
  }
  assert.equal(imageDimensions(new TextEncoder().encode('<svg/>')), null);
});

test('photo API authenticates every request, refuses URL revisions and ties mutations to the viewer', async () => {
  const requests = [];
  const api = createApiClient({ getToken: () => 'fixture', fetchImpl: async (url, opts) => {
    requests.push([url, opts]);
    return opts.method === 'GET' ? new Response(new Uint8Array([1]), { headers: { 'Content-Type': 'image/png' } }) : Response.json([]);
  } });
  const viewer = { handle: 'owner', via: 'human' };
  const image = new Blob(['test'], { type: 'image/png' });
  await api.listProfilePhotos();
  await api.changeProfilePhoto(viewer, image);
  await api.changeProfilePhoto(viewer, null);
  await assert.rejects(api.getProfilePhoto('https://invalid.example/pic'));
  await api.getProfilePhoto('00000000-0000-7000-8000-000000000000');
  assert.equal(requests.length, 4);
  for (const [url, opts] of requests) {
    assert.equal(opts.headers.Authorization, 'Bearer fixture');
    assert.match(url, /^\/api\/(profile-photos|me\/photo)/);
    assert.equal(opts.redirect, 'error');
  }
  assert.equal(requests[1][1].headers['Content-Type'], 'image/png');
  assert.equal(requests[1][1].headers['X-Postbox-Photo-For'], 'human:owner');
  assert.equal(requests[1][1].body, image);
  assert.equal(requests[2][1].method, 'DELETE');
});

test('the editor keeps its controls only while the hub has not answered', () => {
  const phases = ['Ready', 'Opening', 'Cropping', 'Saving', 'ConfirmRemoval', 'Removing'];
  assert.deepEqual(phases.filter(isPhotoChanging), ['Saving', 'Removing']);
  assert.equal(isPhotoChanging(undefined), false, 'no editor is open');
});

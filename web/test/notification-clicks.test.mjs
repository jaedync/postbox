import test from 'node:test';
import assert from 'node:assert/strict';
import { NOTIFICATION_CLICK_KEY, forgetOtherNotificationClick } from '../src/notification-clicks.js';

function memory(value) {
  const map = new Map(value === undefined ? [] : [[NOTIFICATION_CLICK_KEY, value]]);
  return { map, getItem: key => map.get(key) ?? null, removeItem: key => map.delete(key) };
}

test('a saved notification click stays while its thread address is open and goes after a move', () => {
  const kept = memory(JSON.stringify({ id: 't_3', at: 1 }));
  forgetOtherNotificationClick({ storage: kept, hash: '#thread/t_3' });
  assert.equal(kept.map.size, 1);
  for (const hash of ['', '#/mail/all', '#thread/t_4', '#/thread/t_3/post/p']) {
    const moved = memory(JSON.stringify({ id: 't_3', at: 1 }));
    forgetOtherNotificationClick({ storage: moved, hash });
    assert.equal(moved.map.size, 0, hash);
  }
  const broken = memory('{');
  forgetOtherNotificationClick({ storage: broken, hash: '' });
  assert.equal(broken.map.size, 1, 'unreadable data is left for first-paint.js to drop');
  forgetOtherNotificationClick({ storage: null, hash: '' });
});

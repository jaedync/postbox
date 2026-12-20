// first-paint.js keeps a notification click for 15 s (sessionStorage) so that a
// reload in flight opens it. Once the reader is at another address, the click is old.
export const NOTIFICATION_CLICK_KEY = 'postbox.open_thread.v1';

export function forgetOtherNotificationClick({ storage = globalThis.sessionStorage, hash = globalThis.location?.hash } = {}) {
  try {
    const saved = JSON.parse(storage?.getItem(NOTIFICATION_CLICK_KEY) || 'null');
    if (saved && hash !== `#thread/${saved.id}`) storage.removeItem(NOTIFICATION_CLICK_KEY);
  } catch (error) {
    console.warn('Could not update a saved notification click.', error?.name);
  }
}

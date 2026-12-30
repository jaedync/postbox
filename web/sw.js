// Postbox service worker: notifications and the app badge only.
// It has no fetch listener, so a browser loads the pages of the hub without it. With one, WebKit waited 70 seconds
// for a worker that did not answer, and the reader could not open Postbox (2026-12-22).

self.addEventListener("install", (event) => event.waitUntil(self.skipWaiting()));

self.addEventListener("activate", (event) => {
  event.waitUntil((async () => {
    // Workers before that date kept fonts and icons.
    const names = await caches.keys();
    await Promise.all(names.filter((name) => name.startsWith("postbox-pwa-")).map((name) => caches.delete(name)));
    await self.clients.claim();
  })());
});

// Keep the same narrow ID grammar as the deep-link parser. Never follow a payload URL.
function validThreadId(id) {
  return typeof id === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(id) ? id : null;
}

// The same grammar as the address of a channel (channel-route.js).
function validChannel(name) {
  return typeof name === "string" && /^[a-z0-9][a-z0-9._-]{0,39}$/.test(name) ? name : null;
}

async function updateAppBadge(count) {
  if (!Number.isInteger(count) || count < 0 || count > 999) return;
  try {
    const method = count === 0 ? "clearAppBadge" : "setAppBadge";
    const host = typeof self.navigator?.[method] === "function" ? self.navigator : self.registration;
    if (typeof host[method] !== "function") return;
    if (count === 0) await host.clearAppBadge();
    else await host.setAppBadge(count);
  } catch {
    console.warn("Postbox could not update the app badge.");
  }
}

self.addEventListener("push", (event) => {
  let payload;
  try {
    payload = event.data?.json();
  } catch {
    // A push without a usable payload still requires a visible notification.
    payload = null;
  }
  const threadId = validThreadId(payload?.thread_id);
  // Only a post names its channel. The app finds the place of a request (channels.js placeOf).
  const channel = threadId && validChannel(payload?.channel);
  // Start the required visible alert independently of optional badge support.
  const alert = self.registration.showNotification("Postbox", channel ? {
    body: "Open Postbox to read a new post.",
    tag: `postbox-post-${threadId}`,
    // The hub sends the next post of a thread only after the reader saw the last one, so this one is news.
    renotify: true,
    data: { threadId, channel },
  } : {
    body: "Open Postbox to check your inbox.",
    // Native replacement coalesces concurrent retries, including across worker restarts.
    tag: threadId ? `postbox-thread-${threadId}` : "postbox-inbox",
    renotify: false,
    data: { threadId },
  });
  event.waitUntil(Promise.all([alert, updateAppBadge(payload?.count)]));
});

// A page that was open before Postbox became one app can still have the address /channels. A page that opened from the
// link of an artifact keeps ?artifact= as its address here.
async function appWindows() {
  const windows = await self.clients.matchAll({ type: "window" });
  return windows.filter((client) => {
    const url = new URL(client.url);
    return url.origin === self.location.origin && ["/", "/channels"].includes(url.pathname) &&
      [...url.searchParams.keys()].every((key) => key === "artifact");
  });
}

async function openAlert(threadId, channel) {
  const [hash, message] = channel
    ? [`#/c/${channel}/t/${threadId}`, { type: "postbox:open-post", threadId, channel }]
    : [threadId ? `#/thread/${threadId}` : "", threadId && { type: "postbox:open-thread", threadId }];
  const url = new URL("/" + hash, self.location.origin);
  for (const client of await appWindows()) {
    try {
      // Do not reload a running app or discard a draft. The page handles hashchange.
      if (message) client.postMessage(message);
      await client.focus();
      return;
    } catch {
      // A tab can close between matchAll and focus. Try another tab or a new window.
      continue;
    }
  }
  await self.clients.openWindow(url.href);
}

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const { threadId, channel } = event.notification.data ?? {};
  event.waitUntil(openAlert(validThreadId(threadId), validThreadId(threadId) && validChannel(channel)));
});

self.addEventListener("pushsubscriptionchange", (event) => {
  // Reconcile against the current browser subscription, not a possibly stale event.
  // With no open app the next boot does the same check. Never prompt in a worker.
  event.waitUntil(appWindows().then((windows) => {
    for (const client of windows) client.postMessage({ type: "postbox:refresh-push" });
  }));
});

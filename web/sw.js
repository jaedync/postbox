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
  // Start the required visible alert independently of optional badge support.
  const alert = self.registration.showNotification("Postbox", {
    body: "Open Postbox to check your inbox.",
    // Native replacement coalesces concurrent retries, including across worker restarts.
    tag: threadId ? `postbox-thread-${threadId}` : "postbox-inbox",
    renotify: false,
    data: { threadId },
  });
  event.waitUntil(Promise.all([alert, updateAppBadge(payload?.count)]));
});

async function appWindows() {
  const windows = await self.clients.matchAll({ type: "window" });
  return windows.filter((client) => {
    const url = new URL(client.url);
    return url.origin === self.location.origin && url.pathname === "/" && !url.search;
  });
}

async function openRequest(threadId) {
  const url = new URL(threadId ? `/#thread/${threadId}` : "/", self.location.origin);
  for (const client of await appWindows()) {
    try {
      // Do not reload a running app or discard a draft. The page handles hashchange.
      if (threadId) client.postMessage({ type: "postbox:open-thread", threadId });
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
  event.waitUntil(openRequest(validThreadId(event.notification.data?.threadId)));
});

self.addEventListener("pushsubscriptionchange", (event) => {
  // Reconcile against the current browser subscription, not a possibly stale event.
  // With no open app the next boot does the same check. Never prompt in a worker.
  event.waitUntil(appWindows().then((windows) => {
    for (const client of windows) client.postMessage({ type: "postbox:refresh-push" });
  }));
});

// Postbox Web PWA service worker: caches only public fonts and brand icons.
// Authenticated HTML, JS bundles, styles, paintings, and API routes remain strictly network-only.

const CACHE_NAME = "postbox-pwa-v11";
const PUBLIC_ASSETS = [
  "./manifest.webmanifest",
  "./favicon.ico",
  "./favicon-32.png",
  "./icon.svg",
  "./apple-touch-icon.png",
  "./fonts/instrument-sans-latin.woff2",
  "./fonts/ibm-plex-mono-400-latin.woff2",
  "./fonts/ibm-plex-mono-500-latin.woff2",
];

const PUBLIC_ASSET_PATHS = new Set([
  "/manifest.webmanifest",
  "/favicon.ico",
  "/favicon-32.png",
  "/icon.svg",
  "/icon-192.png",
  "/icon-512.png",
  "/icon-maskable-512.png",
  "/apple-touch-icon.png",
  ...PUBLIC_ASSETS.map((path) => path.slice(1)),
]);

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => cache.addAll(PUBLIC_ASSETS)).then(() => self.skipWaiting()),
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener("fetch", (event) => {
  const url = new URL(event.request.url);
  if (
    event.request.method !== "GET" ||
    url.origin !== self.location.origin ||
    url.search ||
    !PUBLIC_ASSET_PATHS.has(url.pathname)
  ) {
    return;
  }
  event.respondWith(
    caches.match(event.request).then(
      (cached) =>
        cached ||
        fetch(event.request).then((resp) => {
          if (resp.ok) {
            const copy = resp.clone();
            caches.open(CACHE_NAME).then((cache) => cache.put(event.request, copy));
          }
          return resp;
        }),
    ),
  );
});

// Keep the same narrow ID grammar as the deep-link parser. Never follow a payload URL.
function validThreadId(id) {
  return typeof id === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(id) ? id : null;
}

self.addEventListener("push", (event) => {
  let threadId;
  try {
    threadId = validThreadId(event.data?.json()?.thread_id);
  } catch {
    // A push without a usable payload still requires a visible notification.
    threadId = null;
  }
  event.waitUntil(self.registration.showNotification("Postbox", {
    body: "Open Postbox to check your inbox.",
    // Native replacement coalesces concurrent retries, including across worker restarts.
    tag: threadId ? `postbox-thread-${threadId}` : "postbox-inbox",
    renotify: false,
    data: { threadId },
  }));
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

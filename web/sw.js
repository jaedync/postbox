// Postbox Web PWA service worker: network-first shell, uncached API and immutable paintings.

const CACHE_NAME = "postbox-pwa-v7";
const SHELL_ASSETS = [
  "./",
  "./index.html",
  "./styles.css",
  "./fonts/instrument-sans-latin.woff2",
  "./fonts/ibm-plex-mono-400-latin.woff2",
  "./fonts/ibm-plex-mono-500-latin.woff2",
  "./manifest.webmanifest",
  "./favicon.ico",
  "./favicon-32.png",
  "./icon.svg",
  "./src/app.js",
  "./src/agents-view.js",
  "./src/avatars.js",
  "./src/state.js",
  "./src/api.js",
  "./src/renderers.js",
  "./src/palette.js",
  "./src/diff.js",
  "./src/tap-guard.js",
  "./src/calm.js",
  "./src/calm-pick.js",
  "./src/paintings.js",
];

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => cache.addAll(SHELL_ASSETS)).then(() => self.skipWaiting()),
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
    url.pathname.startsWith("/api/") ||
    url.pathname.startsWith("/paintings/")
  ) {
    return;
  }
  event.respondWith(
    fetch(event.request)
      .then((resp) => {
        if (resp.ok && url.origin === self.location.origin) {
          const copy = resp.clone();
          caches.open(CACHE_NAME).then((cache) => cache.put(event.request, copy));
        }
        return resp;
      })
      .catch(() => caches.match(event.request)),
  );
});

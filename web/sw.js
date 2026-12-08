// Postbox Web PWA service worker: caches only public fonts and brand icons.
// Authenticated HTML, JS bundles, styles, paintings, and API routes remain strictly network-only.

const CACHE_NAME = "postbox-pwa-v10";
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
]);

function isCacheablePublicAsset(pathname) {
  return PUBLIC_ASSET_PATHS.has(pathname) || pathname.startsWith("/fonts/");
}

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
    !isCacheablePublicAsset(url.pathname)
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

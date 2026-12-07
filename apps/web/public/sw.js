/* Agentforge Service Worker: cacht die App-Shell für schnellen Start und Offline-Fallback.
 * API- und WebSocket-Anfragen werden nie gecacht – sie müssen immer live sein. */
const CACHE = 'agentforge-v1';
const SHELL = ['/', '/index.html', '/favicon.svg', '/manifest.webmanifest'];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches
      .open(CACHE)
      .then((cache) => cache.addAll(SHELL))
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((key) => key !== CACHE).map((key) => caches.delete(key))))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  // API und Live-Sockets immer live durchlassen.
  if (url.pathname.startsWith('/api') || url.pathname.startsWith('/ws')) return;

  if (req.mode === 'navigate') {
    // Network-first, damit Deployments sofort sichtbar sind; offline greift die gecachte Shell.
    event.respondWith(
      fetch(req)
        .then((res) => {
          const copy = res.clone();
          caches.open(CACHE).then((cache) => cache.put(req, copy));
          return res;
        })
        .catch(() => caches.match(req).then((hit) => hit ?? caches.match('/index.html'))),
    );
    return;
  }

  // Build-Assets (hash-im Pfad) und statische Dateien: cache-first.
  const cacheable = url.pathname.startsWith('/assets/') || /\.(?:svg|png|jpe?g|webp|woff2?|css|js)$/.test(url.pathname);
  if (!cacheable) return;
  event.respondWith(
    caches.match(req).then(
      (hit) =>
        hit ??
        fetch(req).then((res) => {
          if (res.ok) {
            const copy = res.clone();
            caches.open(CACHE).then((cache) => cache.put(req, copy));
          }
          return res;
        }),
    ),
  );
});
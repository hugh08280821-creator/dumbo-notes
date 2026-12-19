// Dumbo Notes offline service worker (generated at build time; see scripts/sw-plugin.mjs).
// Notes and PDFs live in IndexedDB already; this keeps the app itself available offline.
const CACHE = 'dumbo-__VERSION__';
const FILES = __FILES__;

self.addEventListener('install', (e) => {
  e.waitUntil(
    caches.open(CACHE).then((c) => c.addAll(FILES.map((f) => new Request(f, { cache: 'reload' }))))
  );
});

// A new version waits until the page says it is a good moment (not in the middle of writing).
self.addEventListener('message', (e) => {
  if (e.data === 'skipWaiting') self.skipWaiting();
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((k) => k.startsWith('dumbo-') && k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

// Study apps (study-os, ③) live in their own caches `dn-study-<id>`, filled by the page on sync.
const STUDY = new URL('study/', self.registration.scope).pathname;

self.addEventListener('fetch', (e) => {
  const req = e.request;
  const url = new URL(req.url);
  if (req.method !== 'GET' || url.origin !== location.origin) return;
  if (url.pathname.startsWith(STUDY)) {
    const id = decodeURIComponent(url.pathname.slice(STUDY.length).split('/')[0] || '');
    let key = url.origin + url.pathname;
    if (key.endsWith('/')) key += 'index.html';
    e.respondWith(
      caches
        .open('dn-study-' + id)
        .then((c) => c.match(key, { ignoreSearch: true, ignoreVary: true }))
        .then((r) => r || fetch(req)), // the laptop viewer: straight from the server
    );
    return;
  }
  if (req.mode === 'navigate') {
    // The app is one page: always answer with the cached shell, network only if it is missing.
    e.respondWith(caches.match('./', { cacheName: CACHE, ignoreVary: true }).then((r) => r || fetch(req)));
    return;
  }
  e.respondWith(caches.match(req, { cacheName: CACHE, ignoreSearch: true, ignoreVary: true }).then((r) => r || fetch(req)));
});

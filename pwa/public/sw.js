/* Gemini Bridge — app shell service worker.
 *
 * Caches only the static shell. Every /api, /v1 and /upload call goes
 * straight to the local cli.js server: the page is a screen, the server
 * and the Chrome extension do the work.
 */

const CACHE = 'gemini-bridge-shell-v3';

const SHELL = [
  '/',
  '/app/styles.css',
  '/app/app.js',
  '/manifest.webmanifest',
  '/app/icon-192.png',
  '/app/icon-512.png'
];

const NETWORK_ONLY = /^\/(api|v1|upload|files)(\/|$)/;

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches
      .open(CACHE)
      .then((cache) => cache.addAll(SHELL))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((key) => key !== CACHE).map((key) => caches.delete(key))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const request = event.request;
  if (request.method !== 'GET') return;

  const url = new URL(request.url);
  if (url.origin !== self.location.origin || NETWORK_ONLY.test(url.pathname)) return;

  // Navigations: fresh page when the server is up, cached shell when it is not.
  if (request.mode === 'navigate') {
    event.respondWith(
      fetch(request)
        .then((response) => {
          const copy = response.clone();
          caches.open(CACHE).then((cache) => cache.put('/', copy));
          return response;
        })
        .catch(() => caches.match('/').then((cached) => cached || Response.error()))
    );
    return;
  }

  event.respondWith(
    fetch(request)
      .then((response) => {
        if (response && response.ok) {
          const copy = response.clone();
          caches.open(CACHE).then((cache) => cache.put(request, copy));
        }
        return response;
      })
      .catch(() => caches.match(request).then((cached) => cached || Response.error()))
  );
});

'use strict';

const CACHE_VERSION = 'discoteca-shell-v6';
const RUNTIME_CACHE = 'discoteca-runtime-v6';
const COVER_CACHE = 'discoteca-covers-v1';
const MAX_COVER_CACHE_ITEMS = 600;

const APP_SHELL = [
  './',
  './index.html',
  './manifest.json',
  './icon.svg',
  './favicon.ico',
  './apple-touch-icon.png',
  './pwa-192x192.png',
  './pwa-512x512.png',
  './pwa-maskable-512x512.png'
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_VERSION).then(async (cache) => {
      await Promise.allSettled(
        APP_SHELL.map((url) =>
          fetch(new Request(url, { cache: 'reload' }))
            .then((response) => {
              if (response.ok) {
                return cache.put(url, response);
              }
            })
            .catch(() => {})
        )
      );
    }).then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  const allowed = new Set([CACHE_VERSION, RUNTIME_CACHE, COVER_CACHE]);
  event.waitUntil(
    caches.keys()
      .then((keys) =>
        Promise.all(
          keys
            .filter((key) => !allowed.has(key))
            .map((key) => caches.delete(key))
        )
      )
      .then(() => self.clients.claim())
  );
});

self.addEventListener('message', (event) => {
  if (event.data && event.data.type === 'SKIP_WAITING') {
    self.skipWaiting();
  }
});

// JSON metadata APIs are never cached in the Service Worker
function isExternalApiRequest(url) {
  return (
    url.hostname === 'api.discogs.com' ||
    url.hostname === 'musicbrainz.org' ||
    url.hostname.endsWith('.musicbrainz.org') ||
    url.hostname === 'itunes.apple.com'
  );
}

// External album cover image hosts — cached Cache-First for offline display
function isCoverImageHost(url) {
  const h = url.hostname.toLowerCase();
  return (
    h === 'i.discogs.com' ||
    h === 'st.discogs.com' ||
    h === 'coverartarchive.org' ||
    h.endsWith('.coverartarchive.org') ||
    h === 'archive.org' ||
    h.endsWith('.archive.org') ||
    h.endsWith('.mzstatic.com')
  );
}

function isCacheableThirdPartyAsset(url) {
  return (
    url.hostname === 'fonts.googleapis.com' ||
    url.hostname === 'fonts.gstatic.com' ||
    url.hostname === 'unpkg.com' ||
    url.hostname === 'cdn.jsdelivr.net'
  );
}

async function trimCache(cacheName, maxItems) {
  try {
    const cache = await caches.open(cacheName);
    const keys = await cache.keys();
    if (keys.length > maxItems) {
      const removeCount = keys.length - maxItems;
      for (let i = 0; i < removeCount; i++) {
        await cache.delete(keys[i]);
      }
    }
  } catch {
    // Ignore cache trim errors
  }
}

self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (request.method !== 'GET') return;

  let url;
  try {
    url = new URL(request.url);
  } catch {
    return;
  }

  if (url.protocol !== 'http:' && url.protocol !== 'https:') return;

  // Never cache metadata JSON APIs in SW
  if (isExternalApiRequest(url)) return;

  // Cover art images: Cache-First (accepts both CORS ok and opaque responses)
  if (isCoverImageHost(url)) {
    event.respondWith(
      caches.open(COVER_CACHE).then(async (cache) => {
        const cached = await cache.match(request, { ignoreVary: true });
        if (cached) return cached;
        try {
          const response = await fetch(request);
          if (response && (response.ok || response.type === 'opaque')) {
            // Only cache actual image responses or opaque responses (never HTML/404 errors)
            const contentType = response.headers.get('content-type') || '';
            if (response.type === 'opaque' || contentType.startsWith('image/')) {
              await cache.put(request, response.clone());
              event.waitUntil(trimCache(COVER_CACHE, MAX_COVER_CACHE_ITEMS));
            }
          }
          return response;
        } catch {
          return cached || Response.error();
        }
      })
    );
    return;
  }

  // Navigation requests: network-first with cached index.html fallback
  if (request.mode === 'navigate') {
    event.respondWith(
      fetch(request)
        .then((response) => {
          if (response.ok) {
            const copy = response.clone();
            caches.open(CACHE_VERSION).then((cache) => cache.put('./index.html', copy));
          }
          return response;
        })
        .catch(async () => {
          const cached = await caches.match('./index.html');
          return cached || caches.match('./');
        })
    );
    return;
  }

  // Cache-first for third-party static libraries (html5-qrcode CDN) & Google Fonts
  if (isCacheableThirdPartyAsset(url)) {
    event.respondWith(
      caches.open(RUNTIME_CACHE).then(async (cache) => {
        const cached = await cache.match(request);
        if (cached) return cached;
        try {
          const response = await fetch(request);
          if (response && (response.ok || response.type === 'opaque')) {
            cache.put(request, response.clone());
          }
          return response;
        } catch {
          return cached || Response.error();
        }
      })
    );
    return;
  }

  // Same-origin static assets: stale-while-revalidate for crisp updates & instant offline load
  if (url.origin === self.location.origin) {
    event.respondWith(
      caches.open(CACHE_VERSION).then(async (cache) => {
        const cached = await cache.match(request);
        const networkPromise = fetch(request)
          .then((response) => {
            if (response && response.ok) {
              cache.put(request, response.clone());
            }
            return response;
          })
          .catch(() => null);

        if (cached) {
          event.waitUntil(networkPromise);
          return cached;
        }

        const networkResponse = await networkPromise;
        return networkResponse || new Response('Offline', { status: 503, statusText: 'Offline' });
      })
    );
  }
});

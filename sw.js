const CACHE_VERSION = 'leggio-pdf-v48';
const LOCAL_CACHE = `${CACHE_VERSION}-local`;
const CDN_CACHE = `${CACHE_VERSION}-cdn`;

const LOCAL_ASSETS = [
  './',
  './index.html',
  './manifest.webmanifest',
  './icons/icon.svg',
  './icons/icon-192.png',
  './icons/icon-512.png',
  './css/style.css',
  './css/reader.css',
  './js/app.js',
  './js/db.js',
  './js/state.js',
  './js/ui.js',
  './js/backup.js',
  './js/pedal.js',
  './js/setlists.js',
  './js/annotations.js',
  './js/annotations/geometry.js',
  './js/annotations/barre-modal.js',
  './js/annotations/jump-pins.js',
  './js/annotations/text-modal.js',
  './js/annotations/canvas.js',
  './js/annotations/export-pdf.js',
  './js/reader.js',
  './js/reader/pdf-cache.js',
  './js/reader/bookmarks.js',
  './js/reader/crop-editor.js',
  './js/reader/gestures.js',
  './js/library.js',
  './js/library/importer.js',
  './js/library/renderer.js'
];

const CDN_CORS_ASSETS = [
  'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.min.js',
  'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.worker.min.js',
  'https://unpkg.com/pdf-lib@1.17.1/dist/pdf-lib.min.js',
  'https://cdnjs.cloudflare.com/ajax/libs/jszip/3.10.1/jszip.min.js'
];

const FONT_CSS_URL =
  'https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600;700&display=swap';

const TAILWIND_CDN_URL = 'https://cdn.tailwindcss.com';

function cleanRedirectedResponse(response) {
  if (!response || !response.redirected || response.type === 'opaque') {
    return response;
  }
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers
  });
}

function fetchWithTimeout(request, timeoutMs = 2500) {
  const canAbort =
    typeof AbortController !== 'undefined' &&
    (typeof request === 'string' || request.mode !== 'navigate');
  const controller = canAbort ? new AbortController() : null;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      if (controller) {
        try { controller.abort(); } catch (e) {}
      }
      reject(new Error('Network timeout'));
    }, timeoutMs);
    const fetchPromise = controller
      ? fetch(request, { signal: controller.signal })
      : fetch(request);
    fetchPromise
      .then((res) => {
        clearTimeout(timer);
        resolve(res);
      })
      .catch((err) => {
        clearTimeout(timer);
        reject(err);
      });
  });
}

self.addEventListener('install', (event) => {
  event.waitUntil(
    (async () => {
      const localCache = await caches.open(LOCAL_CACHE);
      await Promise.all(
        LOCAL_ASSETS.map(async (url) => {
          const res = await fetch(url, { cache: 'reload' });
          if (!res.ok) {
            throw new Error(`Failed to precache ${url}: ${res.status}`);
          }
          await localCache.put(url, cleanRedirectedResponse(res));
        })
      );

      const cdnCache = await caches.open(CDN_CACHE);
      await Promise.allSettled([
        ...CDN_CORS_ASSETS.map(async (url) => {
          try {
            const res = await fetch(url, { mode: 'cors' });
            if (res.ok) {
              await cdnCache.put(url, cleanRedirectedResponse(res));
            }
          } catch (err) {}
        }),
        (async () => {
          try {
            const res = await fetch(TAILWIND_CDN_URL, { mode: 'no-cors' });
            if (res.ok || res.type === 'opaque') {
              await cdnCache.put(TAILWIND_CDN_URL, res);
            }
          } catch (err) {}
        })(),
        (async () => {
          try {
            const fontCssRes = await fetch(FONT_CSS_URL, { mode: 'cors' });
            if (fontCssRes.ok) {
              const cleanCssRes = cleanRedirectedResponse(fontCssRes);
              const cssText = await cleanCssRes.clone().text();
              await cdnCache.put(FONT_CSS_URL, cleanCssRes);

              const fontUrls = Array.from(
                new Set(cssText.match(/https:\/\/fonts\.gstatic\.com\/[^)'"\s]+/g) || [])
              );
              await Promise.allSettled(
                fontUrls.map(async (fontUrl) => {
                  try {
                    const fRes = await fetch(fontUrl, { mode: 'cors' });
                    if (fRes.ok) {
                      await cdnCache.put(fontUrl, cleanRedirectedResponse(fRes));
                    }
                  } catch (err) {}
                })
              );
            }
          } catch (err) {}
        })()
      ]);

      await self.skipWaiting();
    })()
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      const keys = await caches.keys();
      await Promise.all(
        keys
          .filter((k) => k !== LOCAL_CACHE && k !== CDN_CACHE)
          .map((k) => caches.delete(k))
      );
      await self.clients.claim();
    })()
  );
});

async function handleLocalRequest(request) {
  const localCache = await caches.open(LOCAL_CACHE);
  const isNav = request.mode === 'navigate';

  if (self.navigator && self.navigator.onLine === false) {
    const cached = (await localCache.match(request)) || (isNav ? await localCache.match('./index.html') : null);
    if (cached) return cached;
  }

  try {
    const netRes = await fetchWithTimeout(request, 2500);
    if (netRes && netRes.ok) {
      const cleanRes = cleanRedirectedResponse(netRes);
      const cacheKey = isNav ? './index.html' : request;
      localCache.put(cacheKey, cleanRes.clone()).catch(() => {});
      return cleanRes;
    }
    const cached = (await localCache.match(request)) || (isNav ? await localCache.match('./index.html') : null);
    return cached || netRes;
  } catch (err) {
    const cached = (await localCache.match(request)) || (isNav ? await localCache.match('./index.html') : null);
    if (cached) return cached;
    if (isNav) {
      return (await localCache.match('./')) || Response.error();
    }
    return Response.error();
  }
}

async function handleCdnRequest(request) {
  const cdnCache = await caches.open(CDN_CACHE);
  const cached = await cdnCache.match(request);
  if (cached) return cached;

  try {
    const netRes = await fetch(request);
    if (netRes && (netRes.ok || netRes.type === 'opaque')) {
      const cleanRes = cleanRedirectedResponse(netRes);
      cdnCache.put(request, cleanRes.clone()).catch(() => {});
      return cleanRes;
    }
    return netRes;
  } catch (err) {
    return Response.error();
  }
}

self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (request.method !== 'GET') return;
  if (request.cache === 'only-if-cached' && request.mode !== 'same-origin') return;

  const url = new URL(request.url);
  if (!url.protocol.startsWith('http')) return;
  if (url.hostname === 'api.github.com') return;

  if (url.origin === self.location.origin) {
    event.respondWith(handleLocalRequest(request));
  } else {
    event.respondWith(handleCdnRequest(request));
  }
});
self.addEventListener('message', (event) => {
  if (event.data && event.data.type === 'GET_VERSION' && event.ports && event.ports[0]) {
    event.ports[0].postMessage({ version: CACHE_VERSION });
  }
});

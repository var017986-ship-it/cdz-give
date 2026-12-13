const ASSET_CACHE = 'cdz-assets-v3';
const SHARE_CACHE = 'cdz-share-v1';
const ASSETS = ['/styles.css?v=3', '/app.js?v=3', '/icon.svg', '/manifest.webmanifest'];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(ASSET_CACHE).then((cache) => cache.addAll(ASSETS)).catch(() => {}),
  );
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(
        keys
          .filter((key) => key !== ASSET_CACHE && key !== SHARE_CACHE)
          .map((key) => caches.delete(key)),
      ),
    ),
  );
  self.clients.claim();
});

self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);

  if (url.pathname === '/share-target' && event.request.method === 'POST') {
    event.respondWith(handleShareTarget(event.request));
    return;
  }

  if (event.request.method !== 'GET' || url.origin !== self.location.origin) {
    return;
  }

  if (
    url.pathname === '/styles.css' ||
    url.pathname === '/app.js' ||
    url.pathname === '/icon.svg' ||
    url.pathname === '/manifest.webmanifest'
  ) {
    event.respondWith(
      fetch(event.request)
        .then((response) => {
          if (response.ok) {
            const copy = response.clone();
            caches.open(ASSET_CACHE).then((cache) => cache.put(event.request, copy));
          }
          return response;
        })
        .catch(() => caches.match(event.request)),
    );
  }
});

async function handleShareTarget(request) {
  try {
    const formData = await request.formData();
    const cache = await caches.open(SHARE_CACHE);
    await cache.delete('/__shared_image');
    await cache.delete('/__shared_text');

    const file = formData.get('image');
    if (file && typeof file.arrayBuffer === 'function' && file.size > 0) {
      const buf = await file.arrayBuffer();
      await cache.put(
        '/__shared_image',
        new Response(buf, {
          headers: { 'Content-Type': file.type || 'image/png' },
        }),
      );
    } else {
      const text = [formData.get('title'), formData.get('text')]
        .filter(Boolean)
        .map((s) => String(s).trim())
        .filter(Boolean)
        .join('\n');
      if (text) {
        await cache.put(
          '/__shared_text',
          new Response(text, {
            headers: { 'Content-Type': 'text/plain; charset=utf-8' },
          }),
        );
      }
    }
  } catch {
    /* игнорируем сбой чтения share payload */
  }
  return Response.redirect('/?shared=1', 303);
}

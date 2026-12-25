// Service Worker de CuevaCoin
// Cachea el "shell" estático de la app (HTML, manifest, icono) Y las
// librerías externas de CDN de las que depende el arranque (ver
// EXTERNAL_SHELL_FILES). A propósito NO intercepta llamadas a supabase.co:
// los datos (saldos, transacciones, chat, etc.) siempre deben ir a la red,
// nunca a caché, para que la app nunca muestre saldos ni movimientos
// desactualizados.

const CACHE_NAME = 'cuevacoin-shell-v173';
const SHELL_FILES = [
  '/',
  '/index.html',
  '/manifest.json',
  '/icon.png',
  '/icon-192.png',
  '/badge.png',
  '/js/finance/fortuna/ui.js?v=172',
  '/js/finance/orchestration/show-admin-panel.js?v=172',
  '/js/finance/orchestration/show-user-dashboard.js?v=172',
  '/js/ui/navigation.js?v=172',
  '/js/finance/fortuna/preview-domain.mjs',
  '/js/finance/fortuna/api.mjs',
  '/js/data/profiles.js?v=172',
  '/js/data/notifications.js?v=172',
  '/js/core/app.js?v=173',
  '/js/legacy-app.js?v=173',
  '/js/profile/profile-ui.js?v=173',
  '/js/finance/saldo/inicio-usuario.js?v=173',
  '/js/finance/history/historial.js?v=151',
  '/js/admin/finance/usuarios.js?v=151',
  '/js/admin/finance/historial-trabajadora.js?v=149',
  '/js/admin/finance/historial-general.js?v=156'
];

const EXTERNAL_SHELL_FILES = [
  'https://fonts.googleapis.com/css2?family=Inter:wght@300;400;500;600;700&display=swap',
  'https://cdnjs.cloudflare.com/ajax/libs/cropperjs/1.6.2/cropper.min.css',
  'https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2',
  'https://cdnjs.cloudflare.com/ajax/libs/cropperjs/1.6.2/cropper.min.js',
  'https://cdnjs.cloudflare.com/ajax/libs/qrcodejs/1.0.0/qrcode.min.js',
  'https://cdn.jsdelivr.net/npm/jsqr@1.4.0/dist/jsQR.min.js',
  'https://cdnjs.cloudflare.com/ajax/libs/jspdf/2.5.1/jspdf.umd.min.js',
  'https://cdn.jsdelivr.net/npm/chart.js@4.4.4/dist/chart.umd.min.js'
];
const EXTERNAL_SHELL_URL_SET = new Set(EXTERNAL_SHELL_FILES);

self.addEventListener('message', (event) => {
  if (event.data && event.data.type === 'GET_VERSION') {
    event.ports[0]?.postMessage({ version: CACHE_NAME });
  }
  if (event.data && event.data.type === 'SKIP_WAITING') {
    self.skipWaiting();
  }
});

self.addEventListener('install', (event) => {
  event.waitUntil(
    (async () => {
      const cache = await caches.open(CACHE_NAME);
      await cache.addAll(SHELL_FILES);
      await Promise.all(
        EXTERNAL_SHELL_FILES.map(async (url) => {
          try {
            const response = await fetch(url, { mode: 'cors' });
            if (response.ok) await cache.put(url, response);
          } catch (err) {}
        })
      );
    })()
  );
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      const keys = await caches.keys();
      await Promise.all(
        keys.filter((key) => key !== CACHE_NAME).map((key) => caches.delete(key))
      );
      const cache = await caches.open(CACHE_NAME);
      const cachedRequests = await cache.keys();
      const shellPaths = new Set(
        SHELL_FILES.map((f) => new URL(f, self.location.origin).pathname)
      );
      await Promise.all(
        cachedRequests
          .filter((req) => !shellPaths.has(new URL(req.url).pathname) && !EXTERNAL_SHELL_URL_SET.has(req.url))
          .map((req) => cache.delete(req))
      );
    })()
  );
  self.clients.claim();
});

self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);

  if (url.hostname.endsWith('supabase.co')) return;

  if (event.request.method === 'GET' && EXTERNAL_SHELL_URL_SET.has(event.request.url)) {
    event.respondWith(
      caches.match(event.request).then((cached) => {
        if (cached) return cached;
        return fetch(event.request).then((response) => {
          if (response && (response.ok || response.type === 'opaque')) {
            const clone = response.clone();
            caches.open(CACHE_NAME).then((cache) => cache.put(event.request, clone));
          }
          return response;
        });
      })
    );
    return;
  }

  if (event.request.method !== 'GET' || url.origin !== self.location.origin) return;

  // Las navegaciones HTML son NETWORK-FIRST: nunca devolver HTML antiguo
  // mientras llega una versión nueva en segundo plano. La caché queda como
  // respaldo exclusivamente offline.
  if (event.request.mode === 'navigate') {
    event.respondWith(
      fetch(event.request, { cache: 'no-store' }).then(async (response) => {
        if (response && response.status === 200) {
          const headers = new Headers(response.headers);
          headers.set('Cache-Control', 'no-store');
          await (await caches.open(CACHE_NAME)).put('/index.html', response.clone());
          return new Response(response.body, {
            status: response.status,
            statusText: response.statusText,
            headers
          });
        }
        return response;
      }).catch(async () => {
        const cached = await caches.match(event.request) || await caches.match('/index.html');
        if (cached) return cached;
        return new Response('Sin conexión y sin datos guardados en este dispositivo.', {
          status: 503,
          statusText: 'Offline',
          headers: { 'Content-Type': 'text/plain; charset=utf-8' }
        });
      })
    );
    return;
  }

  event.respondWith(
    caches.match(event.request).then((cached) => {
      if (cached) return cached;
      return fetch(event.request).then((response) => {
        if (response && response.status === 200) {
          const clone = response.clone();
          caches.open(CACHE_NAME).then((cache) => cache.put(event.request, clone));
        }
        return response;
      }).catch(() => new Response('Sin conexión y sin datos guardados en este dispositivo.', {
        status: 503,
        statusText: 'Offline',
        headers: { 'Content-Type': 'text/plain; charset=utf-8' }
      }));
    })
  );
});

self.addEventListener('push', (event) => {
  let data = {};
  try {
    data = event.data ? event.data.json() : {};
  } catch (e) {
    data = { title: 'CuevaCoin', body: event.data ? event.data.text() : '' };
  }

  const title = data.title || 'CuevaCoin';
  const options = {
    body: data.body || '',
    icon: '/icon.png',
    badge: '/badge.png',
    tag: data.tag || `cuevacoin-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    renotify: true,
    data: { url: data.url || '/' },
  };

  event.waitUntil(self.registration.showNotification(title, options));
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const url = (event.notification.data && event.notification.data.url) || '/';

  event.waitUntil(
    clients.matchAll({ type: 'window', includeUncontrolled: true }).then((clientList) => {
      for (const client of clientList) {
        if (client.url.includes(self.location.origin) && 'focus' in client) {
          if ('navigate' in client) client.navigate(url);
          return client.focus();
        }
      }
      if (clients.openWindow) return clients.openWindow(url);
    })
  );
});

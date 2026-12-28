// Офлайн-кеш оболонки сторінки. Дані графіка кешуються в localStorage (app.js).
// Номер версії (x.y.z) міняти лише через tools/bump-version.sh — він оновлює і app.js, і index.html.
const CACHE = 'svitlo-1.35.0';
const SHELL = ['./', 'index.html', 'style.css?v=1.35.0', 'app.js?v=1.35.0', 'manifest.webmanifest', 'icons/icon.svg', 'icons/icon-180.png', 'icons/icon-192.png', 'icons/badge-96.png'];

self.addEventListener('install', e => {
  e.waitUntil(caches.open(CACHE).then(c => c.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', e => {
  e.waitUntil(
    caches.keys()
      .then(keys => Promise.all(keys.filter(k => k !== CACHE).map(k => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

// Network-first для власних файлів, щоб оновлення приходили одразу; кеш — коли немає мережі.
// cache: 'no-cache' — щоразу перепитуємо сервер (304, якщо файл не змінився): Cloudflare дає .js/.css
// кеш браузера на 4 год, і без цього після публікації телефон годинами тримав би старий app.js.
self.addEventListener('fetch', e => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET' || url.origin !== self.location.origin) return;
  if (url.pathname.endsWith('/data/addresses.json')) return;
  const request = e.request.mode === 'navigate' ? e.request : new Request(e.request, { cache: 'no-cache' });
  e.respondWith(
    fetch(request)
      .then(res => {
        const copy = res.clone();
        caches.open(CACHE).then(c => c.put(e.request, copy));
        return res;
      })
      .catch(() => caches.match(e.request).then(r => r || caches.match('index.html')))
  );
});

// Push-сповіщення від сервера (worker/): показуємо одразу — iOS вимагає видимого сповіщення на кожен push.
self.addEventListener('push', e => {
  let data = {};
  try { data = e.data ? e.data.json() : {}; } catch { data = { title: e.data && e.data.text() }; }
  e.waitUntil(self.registration.showNotification(data.title || 'Світло', {
    body: data.body || '',
    tag: data.tag || 'svitlo',
    renotify: true,
    icon: 'icons/icon-192.png',
    badge: 'icons/badge-96.png', // монохромна: Android малює її лише за прозорістю
    lang: 'uk',
    data: { url: data.url || './' },
  }));
});

// Натискання на сповіщення: відкрити сторінку на потрібній адресі (або перейти у вже відкриту вкладку).
self.addEventListener('notificationclick', e => {
  e.notification.close();
  const url = new URL(e.notification.data?.url || './', self.registration.scope).href;
  e.waitUntil((async () => {
    const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    const client = windows.find(c => c.url.startsWith(self.registration.scope));
    if (client) {
      await client.focus();
      if ('navigate' in client) return client.navigate(url).catch(() => {});
      return;
    }
    return self.clients.openWindow(url);
  })());
});

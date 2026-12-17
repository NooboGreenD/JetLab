/**
 * JetLab — Service Worker мобильного клиента выездов (/field.html).
 *
 * Стратегия:
 *  — оболочка (field.*) и статика — cache-first с фоновым обновлением;
 *  — GET /api/* — network-first: офлайн отдаётся кэш последнего ответа;
 *  — мутации (POST/PATCH/DELETE) SW НЕ перехватывает — их очередь
 *    живёт в IndexedDB на странице (field.js) и проигрывается при сети;
 *  — навигация по /field* офлайн → кэшированная оболочка.
 * Версия кэша: bump при изменении файлов оболочки.
 */
const VERSION = 'jetlab-field-v1';
const API_CACHE = 'jetlab-api-v1';
const SHELL = [
  '/field.html',
  '/field.css',
  '/field.js',
  '/manifest.webmanifest',
  '/img/icon-192.png',
  '/img/icon-512.png',
];

self.addEventListener('install', (e) => {
  e.waitUntil(
    caches.open(VERSION)
      .then((c) => Promise.all(SHELL.map((u) => c.add(u).catch(() => null))))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(
        keys.filter((k) => k !== VERSION && k !== API_CACHE).map((k) => caches.delete(k))
      ))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET') return; // мутации — очередь IndexedDB на странице
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;

  // API: network-first, офлайн — последний успешный ответ
  if (url.pathname.startsWith('/api/')) {
    e.respondWith(
      fetch(req).then((res) => {
        if (res.ok) {
          const clone = res.clone();
          caches.open(API_CACHE).then((c) => c.put(req, clone)).catch(() => {});
        }
        return res;
      }).catch(() => caches.match(req))
    );
    return;
  }

  // навигация: офлайн — оболочка поля (для /field*), иначе сеть молчит
  if (req.mode === 'navigate') {
    e.respondWith(
      fetch(req).catch(() => (url.pathname.startsWith('/field')
        ? caches.match('/field.html')
        : Promise.reject(new Error('offline'))))
    );
    return;
  }

  // статика: cache-first + фоновое обновление (stale-while-revalidate)
  e.respondWith(
    caches.match(req).then((hit) => {
      const net = fetch(req).then((res) => {
        if (res.ok) {
          const clone = res.clone();
          caches.open(VERSION).then((c) => c.put(req, clone)).catch(() => {});
        }
        return res;
      }).catch(() => hit);
      return hit || net;
    })
  );
});

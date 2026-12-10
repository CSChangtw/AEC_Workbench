/* 離線快取：先走網路取得最新版本，斷網時用快取。只快取本站檔案，不碰 Google 的 API。 */
const CACHE = 'ctw-v11';
const SHELL = ['./', './index.html', './config.js', './drive.js', './manifest.webmanifest', './icon.svg', './icon-192.png', './icon-512.png', './workbench_manual.html', './manual.webmanifest'];
self.addEventListener('install', e => { e.waitUntil(caches.open(CACHE).then(c => c.addAll(SHELL)).then(() => self.skipWaiting())); });
self.addEventListener('activate', e => {
  e.waitUntil(caches.keys().then(ks => Promise.all(ks.filter(k => k !== CACHE).map(k => caches.delete(k)))).then(() => self.clients.claim()));
});
self.addEventListener('fetch', e => {
  const u = new URL(e.request.url);
  if (e.request.method !== 'GET' || u.origin !== location.origin) return;
  e.respondWith(fetch(e.request).then(r => {
    if (r.ok) { const c = r.clone(); caches.open(CACHE).then(x => x.put(e.request, c)); }
    return r;
  }).catch(() => caches.match(e.request, { ignoreSearch: true }).then(m => m || caches.match(/workbench_manual\.html$/.test(u.pathname) ? './workbench_manual.html' : './index.html'))));
});

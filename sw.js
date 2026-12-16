'use strict';
// ページ本体だけを手元に持つ（電波が弱くても開ける・共有メニューから開ける）。GitHub の API には触らない。
// キャッシュもドメインごとに 1 つで、同じドメインの別のページと共有になる。古い版を消すときは、自分の名前（bookmark-）のものだけ消す
// GitHub Pages のキャッシュ（10 分）で新旧が混ざらないよう、毎回新しい版を問い合わせ、だめなら手元のもの。c60e4ce-1797405490 は setup.sh が入れる
const CACHE = 'bookmark-c60e4ce-1797405490';
const FILES = ['./', 'index.html', 'app.js', 'style.css', 'manifest.webmanifest', 'icon-192.png', 'icon-512.png', 'apple-touch-icon.png'];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(FILES.map((f) => new Request(f, { cache: 'reload' })))));
  self.skipWaiting();
});
self.addEventListener('activate', (e) => {
  e.waitUntil(caches.keys().then((keys) => Promise.all(keys.filter((k) => k.startsWith('bookmark-') && k !== CACHE).map((k) => caches.delete(k)))));
  self.clients.claim();
});
self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET' || url.origin !== location.origin) return;
  e.respondWith(fetch(url.href, { cache: 'no-cache' }).then((res) => {
    const copy = res.clone();
    caches.open(CACHE).then((c) => c.put(new Request(url.origin + url.pathname), copy));
    return res;
  }).catch(() => caches.match(e.request, { ignoreSearch: true })));
});

// =============================================================
// sw.js — Service Worker
//
// ・アプリ本体（HTML/CSS/JS/Leaflet）を事前にキャッシュ → オフラインでも起動できる
// ・一度表示した地図タイルだけをキャッシュ → 同じ範囲はオフラインでも表示できる
//   （各タイルサーバーの利用規約に従い、表示していない範囲の先読みや
//     一括ダウンロードは一切しない。ページが要求したタイルを中継するだけ）
// ・タイルの要求はページの Referer（サイトのドメインのみ）をそのまま引き継ぐ。
//   Referer を消したり書き換えたりはしない（OSM は Referer がないと 403 になる）
// ・位置データはここを通らない（IndexedDB に直接保存している）
// =============================================================

const VERSION = 'v1.2.0';              // ファイルを更新したらここを変える
const APP_CACHE = `sokuseki-app-${VERSION}`;
const TILE_CACHE = 'sokuseki-tiles-v2';      // v1 は 403 の時期のものなので作り直す
// タイルサーバー（index.html の CSP、js/mapview.js の BASEMAPS と合わせる）
const TILE_HOSTS = ['cyberjapandata.gsi.go.jp', 'tile.openstreetmap.org'];
const MAX_TILES = 3000;                // タイルのキャッシュ上限（だいたい 50〜100MB）
const TILE_MAX_AGE = 30 * 86400 * 1000; // 30日たったタイルは、オンライン時に取り直す

const APP_FILES = [
  './',
  './index.html',
  './manifest.webmanifest',
  './css/style.css',
  './js/app.js',
  './js/db.js',
  './js/recorder.js',
  './js/mapview.js',
  './js/playback.js',
  './js/pocket.js',
  './js/gpx.js',
  './js/crypto.js',
  './js/backup.js',
  './js/lock.js',
  './js/storage.js',
  './js/util.js',
  './vendor/leaflet/leaflet.js',
  './vendor/leaflet/leaflet.css',
  './icons/icon.svg',
  './icons/icon-180.png',
  './icons/icon-192.png',
  './icons/icon-512.png',
  './icons/icon-maskable-512.png',
];

// インストール時：アプリ本体をキャッシュ
self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(APP_CACHE)
      // cache: 'reload' … ブラウザに残った古いファイルではなく、必ず最新を取りに行く
      .then((c) => c.addAll(APP_FILES.map((f) => new Request(f, { cache: 'reload' }))))
      .then(() => self.skipWaiting())
  );
});

// 有効化時：古いバージョンのアプリキャッシュを削除（タイルは残す）
self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(
        keys.filter((k) => (k.startsWith('sokuseki-app-') && k !== APP_CACHE) || k === 'sokuseki-tiles-v1')
          .map((k) => caches.delete(k))
      ))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);

  if (url.origin === self.location.origin) {
    event.respondWith(appFile(req));
  } else if (TILE_HOSTS.includes(url.hostname)) {
    event.respondWith(tile(event));
  }
  // それ以外の通信は扱わない（CSPでそもそも禁止している）
});

/** アプリ本体：キャッシュ優先、なければネットワーク */
async function appFile(req) {
  const cache = await caches.open(APP_CACHE);
  const hit = await cache.match(req, { ignoreSearch: true });
  if (hit) return hit;
  try {
    return await fetch(req);
  } catch (e) {
    // オフラインでページを開いたときは index.html を返す
    if (req.mode === 'navigate') {
      const index = await cache.match('./index.html');
      if (index) return index;
    }
    throw e;
  }
}

let putCount = 0;

/**
 * 地図タイル：保存済みならすぐ返す。古ければ、返したあとに裏で取り直す。
 * 成功（200）したタイルだけを保存し、403 などのエラー応答は保存しない。
 * エラーはそのままページに返し、ページ側で「地図を読み込めませんでした」と表示する。
 */
async function tile(event) {
  const req = event.request;
  const cache = await caches.open(TILE_CACHE);
  const hit = await cache.match(req);
  if (hit) {
    const savedAt = Number(hit.headers.get('x-saved-at')) || 0;
    if (Date.now() - savedAt > TILE_MAX_AGE) {
      event.waitUntil(
        fetch(req).then((res) => (res.ok ? saveTile(cache, req, res) : null)).catch(() => {})
      );
    }
    return hit;
  }
  try {
    // req をそのまま使う＝ページのリファラーポリシーと Referer を引き継ぐ
    const res = await fetch(req);
    // 保存は裏で行い、表示を待たせない
    if (res.ok) event.waitUntil(saveTile(cache, req, res.clone()).catch(() => {}));
    return res;
  } catch (e) {
    // オフラインで未保存のタイル：失敗として返す（ページ側で案内を出す）
    return new Response(null, { status: 504, statusText: 'Offline' });
  }
}

/** タイルを保存する（Date ヘッダーは別サイトの応答では読めないので、保存日時を自分で付ける） */
async function saveTile(cache, req, res) {
  const headers = { 'Content-Type': res.headers.get('Content-Type') || 'image/png', 'x-saved-at': String(Date.now()) };
  await cache.put(req, new Response(await res.blob(), { headers }));
  if (++putCount % 50 === 0) await trimTiles(cache);
}

/** タイルが上限を超えたら古いものから消す */
async function trimTiles(cache) {
  const keys = await cache.keys();
  const over = keys.length - MAX_TILES;
  for (let i = 0; i < over; i++) await cache.delete(keys[i]);
}

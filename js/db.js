// =============================================================
// db.js — IndexedDB へのアクセス（データは端末内にだけ保存する）
//
// ストア構成:
//   tracks : 1回の記録（またはインポート）単位 { id, uid, name, source, startedAt, endedAt }
//   points : 位置の点 { id, trackId, t, lat, lng, acc, alt }  ※trackId でインデックス
//   meta   : 設定や状態の key-value { key, value }
// =============================================================

const DB_NAME = 'sokuseki';
const DB_VERSION = 1;
let dbPromise = null;

/** DBを開く（初回はストアを作る） */
export function openDB() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains('tracks')) {
        const s = db.createObjectStore('tracks', { keyPath: 'id', autoIncrement: true });
        s.createIndex('uid', 'uid', { unique: false });
      }
      if (!db.objectStoreNames.contains('points')) {
        const s = db.createObjectStore('points', { keyPath: 'id', autoIncrement: true });
        s.createIndex('trackId', 'trackId', { unique: false });
      }
      if (!db.objectStoreNames.contains('meta')) {
        db.createObjectStore('meta', { keyPath: 'key' });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  return dbPromise;
}

/** IDBRequest を Promise にする */
function reqP(req) {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

/** トランザクション完了を待つ */
function txDone(tx) {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error || new Error('transaction aborted'));
  });
}

// ---------- トラック ----------

export async function addTrack(track) {
  const db = await openDB();
  const tx = db.transaction('tracks', 'readwrite');
  const id = await reqP(tx.objectStore('tracks').add(track));
  await txDone(tx);
  return id;
}

export async function updateTrack(track) {
  const db = await openDB();
  const tx = db.transaction('tracks', 'readwrite');
  tx.objectStore('tracks').put(track);
  await txDone(tx);
}

export async function getTrack(id) {
  const db = await openDB();
  return reqP(db.transaction('tracks').objectStore('tracks').get(id));
}

export async function getAllTracks() {
  const db = await openDB();
  return reqP(db.transaction('tracks').objectStore('tracks').getAll());
}

export async function findTrackByUid(uid) {
  const db = await openDB();
  return reqP(db.transaction('tracks').objectStore('tracks').index('uid').get(uid));
}

/** トラックと、その点をすべて削除する */
export async function deleteTrack(id) {
  const db = await openDB();
  const tx = db.transaction(['tracks', 'points'], 'readwrite');
  tx.objectStore('tracks').delete(id);
  const idx = tx.objectStore('points').index('trackId');
  const keys = await reqP(idx.getAllKeys(IDBKeyRange.only(id)));
  const ps = tx.objectStore('points');
  for (const k of keys) ps.delete(k);
  await txDone(tx);
}

// ---------- 点 ----------

export async function addPoint(point) {
  const db = await openDB();
  const tx = db.transaction('points', 'readwrite');
  const id = await reqP(tx.objectStore('points').add(point));
  await txDone(tx);
  return id;
}

/** 複数の点をまとめて追加（インポート・復元用） */
export async function addPoints(points) {
  const db = await openDB();
  const tx = db.transaction('points', 'readwrite');
  const s = tx.objectStore('points');
  for (const p of points) s.add(p);
  await txDone(tx);
}

export async function getAllPoints() {
  const db = await openDB();
  return reqP(db.transaction('points').objectStore('points').getAll());
}

/** 指定した点のIDを削除（日付単位の削除で使う） */
export async function deletePointIds(ids) {
  const db = await openDB();
  const tx = db.transaction('points', 'readwrite');
  const s = tx.objectStore('points');
  for (const id of ids) s.delete(id);
  await txDone(tx);
}

// ---------- meta（設定など） ----------

export async function getMeta(key, fallback = undefined) {
  const db = await openDB();
  const row = await reqP(db.transaction('meta').objectStore('meta').get(key));
  return row ? row.value : fallback;
}

export async function setMeta(key, value) {
  const db = await openDB();
  const tx = db.transaction('meta', 'readwrite');
  tx.objectStore('meta').put({ key, value });
  await txDone(tx);
}

export async function delMeta(key) {
  const db = await openDB();
  const tx = db.transaction('meta', 'readwrite');
  tx.objectStore('meta').delete(key);
  await txDone(tx);
}

/** すべての記録と設定を消す（パスコードを忘れたときなど） */
export async function wipeAll() {
  const db = await openDB();
  const tx = db.transaction(['tracks', 'points', 'meta'], 'readwrite');
  tx.objectStore('tracks').clear();
  tx.objectStore('points').clear();
  tx.objectStore('meta').clear();
  await txDone(tx);
}

/** 記録データだけを消す（設定は残す） */
export async function wipeRecords() {
  const db = await openDB();
  const tx = db.transaction(['tracks', 'points'], 'readwrite');
  tx.objectStore('tracks').clear();
  tx.objectStore('points').clear();
  await txDone(tx);
}

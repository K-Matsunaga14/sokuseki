// =============================================================
// backup.js — バックアップ（書き出し）と復元・インポート
//
// 書き出し形式:
//   ・JSON  … このアプリ専用の完全なバックアップ（復元向け）
//   ・GPX   … 他のアプリでも読める汎用形式
//   どちらもパスワードを付ければ AES-GCM で暗号化したファイルになる。
// すべて端末内で処理し、外部には一切送信しない。
// =============================================================

import * as db from './db.js';
import { toGPX, parseGPX } from './gpx.js';
import { encryptText, decryptText, isEncrypted } from './crypto.js';
import { downloadBlob, stamp, uid } from './util.js';

/** すべてのトラックを点つきで取り出す（時刻順） */
export async function collectAll() {
  const [tracks, points] = await Promise.all([db.getAllTracks(), db.getAllPoints()]);
  const byTrack = new Map(tracks.map((t) => [t.id, { ...t, points: [] }]));
  for (const p of points) byTrack.get(p.trackId)?.points.push(p);
  const list = [...byTrack.values()];
  for (const t of list) t.points.sort((a, b) => a.t - b.t);
  list.sort((a, b) => a.startedAt - b.startedAt);
  return list;
}

/** バックアップ用のJSON文字列を作る（点は配列にしてサイズを小さくする） */
function buildJSON(tracks) {
  return JSON.stringify({
    app: 'sokuseki',
    kind: 'backup',
    version: 1,
    exportedAt: new Date().toISOString(),
    tracks: tracks.map((t) => ({
      uid: t.uid,
      name: t.name || '',
      source: t.source,
      startedAt: t.startedAt,
      endedAt: t.endedAt,
      // [時刻, 緯度, 経度, 精度, 高度]
      points: t.points.map((p) => [p.t, round7(p.lat), round7(p.lng), p.acc == null ? null : Math.round(p.acc * 10) / 10, p.alt == null ? null : Math.round(p.alt * 10) / 10]),
    })),
  });
}

const round7 = (x) => Math.round(x * 1e7) / 1e7;

/**
 * 書き出す
 * @param {'json'|'gpx'} format
 * @param {string} password 空なら暗号化しない
 * @param {object[]} [tracks] 省略時は全件
 */
export async function exportData(format, password = '', tracks = null) {
  const list = tracks || (await collectAll());
  if (!list.some((t) => t.points.length)) throw new Error('書き出す記録がありません');
  let text = format === 'gpx' ? toGPX(list.map((t) => ({ ...t, name: t.name || defaultName(t) }))) : buildJSON(list);
  let filename = `sokuseki-${stamp()}.${format === 'gpx' ? 'gpx' : 'json'}`;
  let mime = format === 'gpx' ? 'application/gpx+xml' : 'application/json';
  if (password) {
    const wrapped = await encryptText(text, password, format);
    text = JSON.stringify(wrapped);
    filename = `sokuseki-${stamp()}.${format}.locked.json`;
    mime = 'application/json';
  }
  downloadBlob(new Blob([text], { type: mime }), filename);
  // 全件を書き出したときだけ「最後にバックアップした日」を更新する
  if (!tracks) await db.setMeta('lastBackupAt', Date.now());
  return filename;
}

export function defaultName(t) {
  const d = new Date(t.startedAt);
  return `${d.getFullYear()}/${d.getMonth() + 1}/${d.getDate()} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')} の足跡`;
}

/**
 * ファイルの中身を調べて、暗号化されているか判定する
 * @returns {{encrypted:boolean, obj?:object}}
 */
export function inspect(text) {
  const head = text.trimStart();
  if (head.startsWith('{')) {
    try {
      const obj = JSON.parse(text);
      return { encrypted: isEncrypted(obj), obj };
    } catch (e) {
      throw new Error('ファイルを読み取れませんでした');
    }
  }
  return { encrypted: false };
}

/**
 * ファイルを読み込んで記録に追加する（JSONバックアップ / GPX / 暗号化ファイル）
 * 同じ記録（uidが同じ）が既にあればスキップする
 * @returns {Promise<{added:number, skipped:number, points:number, timeMissing:boolean}>}
 */
export async function importText(text, password = '') {
  let { encrypted, obj } = inspect(text);
  if (encrypted) {
    const res = await decryptText(obj, password);
    text = res.text;
    ({ obj } = inspect(text));
  }
  if (obj) {
    if (obj.app === 'sokuseki' && obj.kind === 'backup') return restoreBackup(obj);
    throw new Error('このアプリのバックアップ形式ではありません');
  }
  // JSONでなければGPXとして読む
  const parsed = parseGPX(text);
  let added = 0, points = 0, timeMissing = false;
  for (const tr of parsed) {
    await saveTrack({
      uid: uid(),
      name: tr.name,
      source: 'import',
      startedAt: tr.points[0].t,
      endedAt: tr.points[tr.points.length - 1].t,
    }, tr.points);
    added++;
    points += tr.points.length;
    timeMissing ||= tr.timeMissing;
  }
  return { added, skipped: 0, points, timeMissing };
}

async function restoreBackup(obj) {
  let added = 0, skipped = 0, points = 0;
  for (const t of obj.tracks || []) {
    if (t.uid && (await db.findTrackByUid(t.uid))) { skipped++; continue; }
    const pts = (t.points || [])
      .map(([tt, lat, lng, acc, alt]) => ({ t: tt, lat, lng, acc, alt }))
      .filter((p) => isFinite(p.t) && isFinite(p.lat) && isFinite(p.lng));
    await saveTrack({
      uid: t.uid || uid(),
      name: t.name || '',
      source: t.source || 'import',
      startedAt: t.startedAt ?? pts[0]?.t ?? Date.now(),
      endedAt: t.endedAt ?? pts[pts.length - 1]?.t ?? Date.now(),
    }, pts);
    added++;
    points += pts.length;
  }
  return { added, skipped, points, timeMissing: false };
}

async function saveTrack(track, points) {
  const id = await db.addTrack(track);
  await db.addPoints(points.map((p) => ({ ...p, trackId: id })));
  return id;
}

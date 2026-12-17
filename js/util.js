// =============================================================
// util.js — 共通の小さな関数（距離計算・日時書式・DOMヘルパー）
// =============================================================

/** 2点間の距離（メートル）をハバーサイン公式で求める */
export function haversine(lat1, lng1, lat2, lng2) {
  const R = 6371008.8; // 地球の平均半径(m)
  const toRad = (d) => (d * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(a)));
}

/** 点の配列（{lat,lng}）の合計距離（メートル） */
export function pathLength(points) {
  let d = 0;
  for (let i = 1; i < points.length; i++) {
    const a = points[i - 1], b = points[i];
    d += haversine(a.lat, a.lng, b.lat, b.lng);
  }
  return d;
}

/** 距離を見やすい文字列に（例: 850 m / 3.24 km） */
export function fmtDistance(m) {
  if (!isFinite(m)) return '—';
  return m < 1000 ? `${Math.round(m)} m` : `${(m / 1000).toFixed(2)} km`;
}

/** ミリ秒を「1時間23分」「4分56秒」のような文字列に */
export function fmtDuration(ms) {
  if (!isFinite(ms) || ms < 0) ms = 0;
  const s = Math.floor(ms / 1000);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  if (h > 0) return `${h}時間${String(m).padStart(2, '0')}分`;
  if (m > 0) return `${m}分${String(sec).padStart(2, '0')}秒`;
  return `${sec}秒`;
}

/** タイムスタンプを端末のローカル日付キー（YYYY-MM-DD）に */
export function dateKey(t) {
  const d = new Date(t);
  const y = d.getFullYear();
  const mo = String(d.getMonth() + 1).padStart(2, '0');
  const da = String(d.getDate()).padStart(2, '0');
  return `${y}-${mo}-${da}`;
}

/** 日付キーを「12/13(土)」表記に */
export function fmtDateKey(key) {
  const [y, m, d] = key.split('-').map(Number);
  const wd = '日月火水木金土'[new Date(y, m - 1, d).getDay()];
  return `${y}/${m}/${d}(${wd})`;
}

/** 時刻を「14:05:09」表記に */
export function fmtTime(t) {
  const d = new Date(t);
  return [d.getHours(), d.getMinutes(), d.getSeconds()]
    .map((n) => String(n).padStart(2, '0'))
    .join(':');
}

/** 日時を「2026/12/13 14:05」表記に */
export function fmtDateTime(t) {
  const d = new Date(t);
  return `${d.getFullYear()}/${d.getMonth() + 1}/${d.getDate()} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

/** ランダムなID（バックアップ復元時の重複判定に使う） */
export function uid() {
  const b = crypto.getRandomValues(new Uint8Array(12));
  return Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
}

/** querySelector の短縮形 */
export const $ = (sel, root = document) => root.querySelector(sel);

/** 要素を作る小さなヘルパー（innerHTMLを使わずにDOMを組み立てるため） */
export function el(tag, attrs = {}, ...children) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v == null || v === false) continue;
    if (k === 'class') e.className = v;
    else if (k === 'text') e.textContent = v;
    else if (k.startsWith('on')) e.addEventListener(k.slice(2), v);
    else e.setAttribute(k, v === true ? '' : v);
  }
  for (const c of children.flat()) {
    if (c == null || c === false) continue;
    e.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
  return e;
}

/** ファイルとしてダウンロードさせる（端末内で完結、外部送信なし） */
export function downloadBlob(blob, filename) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10000);
}

/** ファイル名用の日時文字列（20261213-1405） */
export function stamp(t = Date.now()) {
  const d = new Date(t);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}`;
}

/** 日付ごとの足跡の色（黄色〜オレンジ系で少しずつ変える） */
const TRAIL_COLORS = ['#ffd84a', '#ffa83a', '#ffe98a', '#ff8a3d', '#f5c542', '#ffb86b', '#ffcf3f', '#ff9d5c'];
export function colorForIndex(i) {
  return TRAIL_COLORS[((i % TRAIL_COLORS.length) + TRAIL_COLORS.length) % TRAIL_COLORS.length];
}

// =============================================================
// gpx.js — GPX 形式の書き出しと読み込み
//
// 他のアプリ（登山アプリ、ランニングアプリ等）の記録も取り込めるよう、
// <trk>/<trkseg>/<trkpt> と <rte>/<rtept> の両方を読む。
// =============================================================

/** XML用のエスケープ */
function esc(s) {
  return String(s).replace(/[<>&"']/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&apos;' }[c]));
}

/**
 * GPX文字列を作る
 * @param {{name:string, points:{t:number,lat:number,lng:number,alt?:number}[]}[]} tracks
 */
export function toGPX(tracks) {
  const out = [];
  out.push('<?xml version="1.0" encoding="UTF-8"?>');
  out.push('<gpx version="1.1" creator="Sokuseki" xmlns="http://www.topografix.com/GPX/1/1">');
  out.push(`  <metadata><time>${new Date().toISOString()}</time></metadata>`);
  for (const tr of tracks) {
    if (!tr.points.length) continue;
    out.push('  <trk>');
    out.push(`    <name>${esc(tr.name || '足跡')}</name>`);
    out.push('    <trkseg>');
    for (const p of tr.points) {
      let line = `      <trkpt lat="${p.lat.toFixed(7)}" lon="${p.lng.toFixed(7)}">`;
      if (p.alt != null && isFinite(p.alt)) line += `<ele>${p.alt.toFixed(1)}</ele>`;
      line += `<time>${new Date(p.t).toISOString()}</time>`;
      if (p.acc != null && isFinite(p.acc)) line += `<hdop>${(p.acc / 5).toFixed(1)}</hdop>`; // 目安の換算
      line += '</trkpt>';
      out.push(line);
    }
    out.push('    </trkseg>');
    out.push('  </trk>');
  }
  out.push('</gpx>');
  return out.join('\n');
}

/** 名前空間に関係なくタグ名で子孫要素を探す */
function byTag(root, name) {
  return Array.from(root.getElementsByTagNameNS('*', name));
}

function childText(node, name) {
  const c = byTag(node, name)[0];
  return c ? c.textContent.trim() : null;
}

/**
 * GPX文字列を読み込む
 * @returns {{name:string, points:{t:number,lat:number,lng:number,alt:number|null}[], timeMissing:boolean}[]}
 */
export function parseGPX(text) {
  const doc = new DOMParser().parseFromString(text, 'application/xml');
  if (doc.getElementsByTagName('parsererror').length) {
    throw new Error('GPXファイルを読み取れませんでした');
  }
  const results = [];
  const groups = [
    ...byTag(doc, 'trk').map((n) => ({ node: n, ptTag: 'trkpt' })),
    ...byTag(doc, 'rte').map((n) => ({ node: n, ptTag: 'rtept' })),
  ];
  let fallbackBase = Date.now();

  for (const { node, ptTag } of groups) {
    const name = childText(node, 'name') || '';
    const points = [];
    let timeMissing = false;
    let prevT = null;
    for (const pt of byTag(node, ptTag)) {
      const lat = parseFloat(pt.getAttribute('lat'));
      const lng = parseFloat(pt.getAttribute('lon'));
      if (!isFinite(lat) || !isFinite(lng)) continue;
      const ele = childText(pt, 'ele');
      const timeStr = childText(pt, 'time');
      let t = timeStr ? Date.parse(timeStr) : NaN;
      if (!isFinite(t)) {
        // 時刻がない点は、前の点の1秒後とみなす（再生の順番だけは保つ）
        timeMissing = true;
        t = prevT != null ? prevT + 1000 : fallbackBase;
      }
      prevT = t;
      points.push({ t, lat, lng, alt: ele != null && ele !== '' ? parseFloat(ele) : null, acc: null });
    }
    if (points.length) {
      points.sort((a, b) => a.t - b.t);
      results.push({ name, points, timeMissing });
      fallbackBase = points[points.length - 1].t + 60000;
    }
  }
  if (!results.length) throw new Error('GPXに経路（trk / rte）が見つかりませんでした');
  return results;
}

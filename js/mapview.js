// =============================================================
// mapview.js — Leaflet で地図と足跡を描く
//
// ・地図タイルは 地理院タイル（既定）または OpenStreetMap を切り替えられる
//   （どちらもCSSフィルタで暗い青緑のトーンにする）
// ・足跡は「セグメント」（1トラック×1日付）ごとに点線ポリラインで描く
// ・showUpTo(時刻) でその時刻までの足跡だけを描く（再生モード用）
// ※ L は vendor/leaflet/leaflet.js が読み込むグローバル変数
// =============================================================

/* global L */

/**
 * タイルを取得するときのリファラーポリシー。
 * サイトのドメイン（例: https://xxx.github.io/）だけを送り、ページのパスや
 * 位置データは送らない。OpenStreetMap のタイル利用規約では Referer が必須。
 */
const TILE_REFERRER_POLICY = 'strict-origin-when-cross-origin';

/** 使える地図の種類（タイルのドメインは index.html の CSP と sw.js にも書くこと） */
export const BASEMAPS = {
  gsi: {
    label: '地理院地図（国土地理院）',
    url: 'https://cyberjapandata.gsi.go.jp/xyz/std/{z}/{x}/{y}.png',
    maxNativeZoom: 18,
    attribution: '<a href="https://maps.gsi.go.jp/development/ichiran.html" target="_blank" rel="noopener">国土地理院</a>',
  },
  osm: {
    label: 'OpenStreetMap',
    url: 'https://tile.openstreetmap.org/{z}/{x}/{y}.png',
    maxNativeZoom: 19,
    attribution: '&copy; <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener">OpenStreetMap</a> contributors',
  },
};
export const DEFAULT_BASEMAP = 'gsi';

/**
 * fetch() でタイルを取得する TileLayer。
 * <img src> に直接URLを入れると、サーバーがエラー画像（403 Access blocked など）を
 * 返したときにそのまま並んでしまう。fetch なら HTTP ステータスを確認でき、
 * 失敗したタイルは表示せずに「地図を読み込めませんでした」と案内できる。
 */
const FetchTileLayer = L.TileLayer.extend({
  createTile(coords, done) {
    const img = document.createElement('img');
    img.alt = '';
    img.setAttribute('role', 'presentation');
    const ac = new AbortController();
    img._ac = ac;
    fetch(this.getTileUrl(coords), {
      mode: 'cors',
      credentials: 'omit',             // Cookie などは送らない
      referrerPolicy: TILE_REFERRER_POLICY,
      signal: ac.signal,
    })
      .then((res) => {
        if (!res.ok) {
          const err = new Error(`HTTP ${res.status}`);
          err.status = res.status;
          throw err;
        }
        return res.blob();
      })
      .then((blob) => {
        const u = URL.createObjectURL(blob);
        img.onload = () => { URL.revokeObjectURL(u); done(null, img); };
        img.onerror = () => { URL.revokeObjectURL(u); done(new Error('画像を表示できません'), img); };
        img.src = u;
      })
      .catch((err) => {
        if (err.name === 'AbortError') return; // スクロールで不要になったタイル
        done(err, img);
      });
    return img;
  },
});

export class MapView {
  /** 地図タイルは、最初の表示位置が決まってから setBasemap() で読み込む */
  constructor(elementId) {
    this.map = L.map(elementId, {
      zoomControl: false,
      attributionControl: true,
      worldCopyJump: true,
    }).setView([35.681, 139.767], 15); // 初期表示（現在地が取れたら移動する）

    // クレジット表記は右下に常に表示する
    this.map.attributionControl.setPosition('bottomright');
    this.map.attributionControl.setPrefix('<a href="https://leafletjs.com" target="_blank" rel="noopener">Leaflet</a>');
    this.baseLayer = null;
    this.coarseLayer = null;
    this.basemap = null;
    this.onTileStatus = () => {}; // (ok:boolean, error|null) 地図の読み込み状態

    L.control.zoom({ position: 'topright' }).addTo(this.map);
    L.control.scale({ position: 'bottomleft', imperial: false }).addTo(this.map);

    this.trailLayer = L.layerGroup().addTo(this.map);
    this.segments = [];
    this.headMarker = null;
    this.curMarker = null;
    this.curCircle = null;
    this.lastCurrent = null;
    this.followCurrent = false;

    // 地図をドラッグしたら現在地追従をやめる
    this.map.on('dragstart', () => {
      this.followCurrent = false;
      this.onFollowChange?.(false);
    });
  }

  /** 地図の種類を切り替える（'gsi' | 'osm'） */
  setBasemap(key) {
    const def = BASEMAPS[key] || BASEMAPS[DEFAULT_BASEMAP];
    key = BASEMAPS[key] ? key : DEFAULT_BASEMAP;
    if (this.basemap === key) return;
    this.baseLayer?.remove();
    this.coarseLayer?.remove();
    this.basemap = key;

    // 下敷き：2段階粗いタイルを4倍に引き伸ばして敷く。1〜数枚で画面全体を覆えるので、
    // 詳細なタイルが届くまで真っ暗にならない（取得するのは表示中の範囲だけ）
    const coarse = new FetchTileLayer(def.url, {
      minZoom: 7,
      maxZoom: 19,
      maxNativeZoom: def.maxNativeZoom,
      tileSize: 1024,
      zoomOffset: -2,
      zIndex: 1,
    });

    const layer = new FetchTileLayer(def.url, {
      maxZoom: 19,
      maxNativeZoom: def.maxNativeZoom, // これより拡大するとタイルを引き伸ばして使う
      attribution: def.attribution,
      updateWhenIdle: false, // スマホでも、指を離す前から移動先のタイルを読み込む
      zIndex: 2,
    });

    // 表示範囲のタイルが全部失敗したら「読み込めませんでした」を出す
    let ok = 0, ng = 0, lastErr = null;
    layer.on('loading', () => { ok = 0; ng = 0; lastErr = null; });
    layer.on('tileload', () => { ok++; });
    layer.on('tileerror', (e) => { ng++; lastErr = e.error; });
    layer.on('load', () => {
      if (ok > 0) this.onTileStatus(true, null);
      else if (ng > 0) this.onTileStatus(false, lastErr);
    });
    // 画面外に出たタイルの取得は中止する（無駄な通信をしない）
    for (const l of [coarse, layer]) {
      l.on('tileunload tileabort', (e) => e.tile?._ac?.abort());
      l.addTo(this.map);
    }
    this.coarseLayer = coarse;
    this.baseLayer = layer;
  }

  /** 地図タイルを読み込み直す */
  reloadTiles() {
    this.coarseLayer?.redraw();
    this.baseLayer?.redraw();
  }

  /** セグメント一覧から足跡レイヤーを作り直す */
  setSegments(segments) {
    this.trailLayer.clearLayers();
    this.segments = segments;
    for (const seg of segments) {
      // 下にうっすら光る太線、上に点線（足跡）を重ねる
      seg.glow = L.polyline([], {
        color: seg.color, weight: 10, opacity: 0.18, lineCap: 'round', lineJoin: 'round', interactive: false,
      });
      seg.line = L.polyline([], {
        color: seg.color, weight: 5.5, opacity: 0.95, dashArray: '0.5 11', lineCap: 'round', lineJoin: 'round', interactive: false,
      });
      seg.glow.addTo(this.trailLayer);
      seg.line.addTo(this.trailLayer);
      seg.shown = -1;
    }
  }

  /** セグメントに点が追加されたとき（記録中）に呼ぶ */
  refreshSegment(seg) {
    seg.shown = -1;
  }

  /**
   * 時刻 t までの足跡を描く。戻り値は「最後に描いた点」（再生ヘッドの位置）
   */
  showUpTo(t) {
    let head = null;
    for (const seg of this.segments) {
      const n = countUpTo(seg.points, t);
      if (n !== seg.shown) {
        const ll = seg.points.slice(0, n).map((p) => [p.lat, p.lng]);
        seg.line.setLatLngs(ll);
        seg.glow.setLatLngs(ll);
        seg.shown = n;
      }
      if (n > 0) {
        const p = seg.points[n - 1];
        if (!head || p.t > head.t) head = p;
      }
    }
    return head;
  }

  /** 再生ヘッド（光る点）を表示する。null で隠す */
  setHead(p) {
    if (!p) {
      if (this.headMarker) { this.headMarker.remove(); this.headMarker = null; }
      return;
    }
    if (!this.headMarker) {
      this.headMarker = L.marker([p.lat, p.lng], {
        icon: L.divIcon({ className: 'head-marker', iconSize: [22, 22] }),
        interactive: false,
        keyboard: false,
        zIndexOffset: 500,
      }).addTo(this.map);
    } else {
      this.headMarker.setLatLng([p.lat, p.lng]);
    }
  }

  /** 再生中、ヘッドが画面外に出たら地図を動かす */
  keepInView(p) {
    if (!p) return;
    const b = this.map.getBounds().pad(-0.15);
    if (!b.contains([p.lat, p.lng])) this.map.panTo([p.lat, p.lng], { animate: true, duration: 0.4 });
  }

  /** 表示中の足跡全体が入るように地図を合わせる */
  fitToData() {
    const pts = [];
    for (const seg of this.segments) for (const p of seg.points) pts.push([p.lat, p.lng]);
    if (pts.length === 0) return false;
    if (pts.length === 1) this.map.setView(pts[0], 17);
    else this.map.fitBounds(L.latLngBounds(pts), { padding: [40, 40], maxZoom: 18 });
    return true;
  }

  /** 現在地マーカーを更新する */
  setCurrent(p) {
    this.lastCurrent = p;
    const ll = [p.lat, p.lng];
    if (!this.curMarker) {
      this.curCircle = L.circle(ll, {
        radius: p.acc || 0, color: '#7fe7e0', weight: 1, opacity: 0.5, fillOpacity: 0.08, interactive: false,
      }).addTo(this.map);
      this.curMarker = L.marker(ll, {
        icon: L.divIcon({ className: 'cur-marker', iconSize: [26, 26] }),
        interactive: false,
        keyboard: false,
        zIndexOffset: 1000,
      }).addTo(this.map);
    } else {
      this.curMarker.setLatLng(ll);
      this.curCircle.setLatLng(ll);
      this.curCircle.setRadius(p.acc || 0);
    }
    if (this.followCurrent) this.map.panTo(ll, { animate: true });
  }

  /** 現在地へ移動し、追従を始める */
  centerOnCurrent() {
    if (!this.lastCurrent) return false;
    this.followCurrent = true;
    this.onFollowChange?.(true);
    this.map.setView([this.lastCurrent.lat, this.lastCurrent.lng], Math.max(this.map.getZoom(), 17));
    return true;
  }

  /** 地図の大きさが変わったときに呼ぶ */
  invalidate() {
    this.map.invalidateSize();
  }
}

/** 時刻順に並んだ点のうち、t 以下のものの個数（二分探索） */
function countUpTo(points, t) {
  let lo = 0, hi = points.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (points[mid].t <= t) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

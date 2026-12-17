// =============================================================
// recorder.js — GPSで位置を記録する
//
// ・Geolocation API の watchPosition で位置を受け取る
// ・精度(accuracy)が悪い点、ありえない速さで飛んだ点は捨てる
// ・一定距離動いた／一定時間たったときだけ1点保存する
// ・Screen Wake Lock API が使えれば画面スリープを防ぐ
// =============================================================

import { haversine } from './util.js';
import * as db from './db.js';

export const DEFAULT_SETTINGS = {
  maxAccuracy: 30,  // これより精度が悪い(m)点は捨てる
  minDistance: 5,   // これ以上動いたら保存(m)
  heartbeat: 30,    // 動いていなくても、この秒数ごとに1点保存
  minInterval: 2,   // 保存の最短間隔(秒)。点が多すぎないように
  maxSpeed: 70,     // これより速い移動(m/s ≒ 250km/h)はGPSの飛びとみなして捨てる
  wakeLock: true,   // 記録中は画面スリープを防ぐ
};

export class Recorder {
  constructor() {
    this.settings = { ...DEFAULT_SETTINGS };
    this.watchId = null;
    this.trackId = null;
    this.lastSaved = null;      // 最後に保存した点
    this.wakeLock = null;
    this.recording = false;
    // コールバック（app.js が差し替える）
    this.onPosition = () => {}; // 生の位置（現在地マーカー用）
    this.onPoint = () => {};    // 保存した点
    this.onReject = () => {};   // 捨てた点（理由つき）
    this.onError = () => {};
    this.onWakeLock = () => {}; // Wake Lock の状態変化

    // 画面に戻ってきたら Wake Lock を取り直し、位置の監視も張り直す
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') {
        if (this.recording) {
          this.requestWakeLock();
          this.restartWatch();
        }
      }
    });
  }

  get supported() {
    return 'geolocation' in navigator;
  }

  /** 現在地の表示だけ（記録はしない）のための監視を始める */
  startPreview() {
    if (!this.supported || this.watchId != null) return;
    this.startWatch();
  }

  startWatch() {
    this.watchId = navigator.geolocation.watchPosition(
      (pos) => this.handlePosition(pos),
      (err) => this.onError(err),
      { enableHighAccuracy: true, maximumAge: 0, timeout: 30000 }
    );
  }

  restartWatch() {
    if (this.watchId != null) navigator.geolocation.clearWatch(this.watchId);
    this.watchId = null;
    this.startWatch();
  }

  /**
   * 記録を開始する。resumeTrackId を渡すと、途中だったトラックの続きから記録する
   */
  async start(resumeTrackId = null) {
    if (!this.supported) throw new Error('この端末では位置情報が使えません');
    if (resumeTrackId != null && (await db.getTrack(resumeTrackId))) {
      this.trackId = resumeTrackId;
    } else {
      const now = Date.now();
      this.trackId = await db.addTrack({
        uid: crypto.randomUUID ? crypto.randomUUID() : String(now) + Math.random(),
        name: '',
        source: 'gps',
        startedAt: now,
        endedAt: now,
      });
    }
    // アプリが落ちても再開できるよう、記録中のトラックIDを覚えておく
    await db.setMeta('activeTrackId', this.trackId);
    this.lastSaved = null;
    this.recording = true;
    if (this.watchId == null) this.startWatch();
    else this.restartWatch();
    await this.requestWakeLock();
    return this.trackId;
  }

  /** 記録を停止する（現在地の表示用の監視は続ける） */
  async stop() {
    this.recording = false;
    const id = this.trackId;
    this.trackId = null;
    this.lastSaved = null;
    await db.delMeta('activeTrackId');
    await this.releaseWakeLock();
    return id;
  }

  /** 位置を受け取ったときの処理（フィルタして保存） */
  async handlePosition(pos) {
    const c = pos.coords;
    const p = {
      t: pos.timestamp || Date.now(),
      lat: c.latitude,
      lng: c.longitude,
      acc: c.accuracy,
      alt: c.altitude,
    };
    this.onPosition(p);
    if (!this.recording || this.trackId == null) return;

    const s = this.settings;
    // 1) 精度が悪い点は捨てる
    if (p.acc > s.maxAccuracy) {
      this.onReject(p, `精度が低い (±${Math.round(p.acc)}m)`);
      return;
    }
    const last = this.lastSaved;
    if (last) {
      const dt = (p.t - last.t) / 1000;
      if (dt <= 0) return;
      const dist = haversine(last.lat, last.lng, p.lat, p.lng);
      // 2) ありえない速さ → GPSの飛び
      if (dist / dt > s.maxSpeed) {
        this.onReject(p, 'GPSの飛び');
        return;
      }
      // 3) 保存の間隔が短すぎる
      if (dt < s.minInterval) return;
      // 4) 一定距離動いた、または一定時間たったときだけ保存
      if (dist < s.minDistance && dt < s.heartbeat) return;
    }

    const point = { trackId: this.trackId, ...p };
    this.lastSaved = point;
    try {
      point.id = await db.addPoint(point);
      const tr = await db.getTrack(this.trackId);
      if (tr) {
        tr.endedAt = p.t;
        await db.updateTrack(tr);
      }
      this.onPoint(point);
    } catch (e) {
      this.onError(e);
    }
  }

  // ---------- Screen Wake Lock ----------

  get wakeLockSupported() {
    return 'wakeLock' in navigator;
  }

  async requestWakeLock() {
    if (!this.settings.wakeLock || !this.wakeLockSupported) {
      this.onWakeLock(false);
      return;
    }
    if (this.wakeLock && !this.wakeLock.released) return;
    try {
      this.wakeLock = await navigator.wakeLock.request('screen');
      this.onWakeLock(true);
      this.wakeLock.addEventListener('release', () => this.onWakeLock(false));
    } catch (e) {
      // 省電力モードなどで拒否されることがある
      this.onWakeLock(false);
    }
  }

  async releaseWakeLock() {
    if (this.wakeLock) {
      try { await this.wakeLock.release(); } catch (e) { /* 無視 */ }
      this.wakeLock = null;
    }
    this.onWakeLock(false);
  }
}

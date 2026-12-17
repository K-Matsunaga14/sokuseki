// =============================================================
// playback.js — タイムラインと再生アニメーション
//
// 足跡を時間順に伸ばしていく。
// 夜間など長い空白時間があると再生が退屈なので、「空白をとばす」が
// ONのときは一定以上の空白を短く圧縮した「仮想時間」でタイムラインを作る。
// =============================================================

const GAP_MS = 2 * 60 * 1000;    // これ以上の空白は圧縮する
const GAP_SHOW_MS = 3 * 1000;    // 圧縮後の長さ
const SLIDER_MAX = 10000;        // スライダーの分解能

export const SPEEDS = [1, 10, 60, 300];

export class Playback {
  /**
   * @param {HTMLInputElement} slider タイムラインのスライダー
   * @param {(realT:number, atEnd:boolean) => void} onUpdate 時刻が変わったときに呼ぶ
   */
  constructor(slider, onUpdate) {
    this.slider = slider;
    this.onUpdate = onUpdate;
    this.real = [];   // 実際の時刻
    this.virt = [];   // 仮想時間（先頭からの経過ms、空白は圧縮）
    this.v = 0;       // 現在の仮想時間
    this.playing = false;
    this.speedIndex = 1;
    this.skipGaps = true;
    this.raf = 0;
    this.onPlayState = () => {};

    slider.max = String(SLIDER_MAX);
    slider.addEventListener('input', () => {
      this.pause();
      this.v = (Number(slider.value) / SLIDER_MAX) * this.total;
      this.emit();
    });
  }

  get speed() { return SPEEDS[this.speedIndex]; }
  get total() { return this.virt.length ? this.virt[this.virt.length - 1] : 0; }
  get atEnd() { return this.v >= this.total - 1e-6; }
  get empty() { return this.real.length === 0; }

  /** 次の速度に切り替える */
  cycleSpeed() {
    this.speedIndex = (this.speedIndex + 1) % SPEEDS.length;
    return this.speed;
  }

  /**
   * 表示対象の点の時刻一覧（昇順）をセットする
   * @param {number[]} times
   * @param {boolean} stickToEnd 末尾にいたら末尾に留まる（記録中のライブ表示用）
   */
  setTimes(times, stickToEnd = true) {
    const wasAtEnd = this.atEnd || this.empty;
    const prevReal = this.currentReal();
    this.real = times;
    this.virt = new Array(times.length);
    let v = 0;
    for (let i = 0; i < times.length; i++) {
      if (i > 0) {
        const gap = times[i] - times[i - 1];
        v += this.skipGaps && gap > GAP_MS ? GAP_SHOW_MS : gap;
      }
      this.virt[i] = v;
    }
    if (wasAtEnd && stickToEnd) this.v = this.total;
    else this.v = this.realToVirt(prevReal);
    this.syncSlider();
  }

  /** 現在の仮想時間を実時刻に変換 */
  currentReal() {
    return this.virtToReal(this.v);
  }

  virtToReal(v) {
    const n = this.virt.length;
    if (n === 0) return 0;
    if (v <= 0) return this.real[0];
    if (v >= this.virt[n - 1]) return this.real[n - 1];
    // 二分探索で v を含む区間を探す
    let lo = 0, hi = n - 1;
    while (hi - lo > 1) {
      const mid = (lo + hi) >> 1;
      if (this.virt[mid] <= v) lo = mid; else hi = mid;
    }
    const dv = this.virt[hi] - this.virt[lo];
    const r = dv > 0 ? (v - this.virt[lo]) / dv : 0;
    return this.real[lo] + r * (this.real[hi] - this.real[lo]);
  }

  realToVirt(t) {
    const n = this.real.length;
    if (n === 0) return 0;
    if (t <= this.real[0]) return 0;
    if (t >= this.real[n - 1]) return this.virt[n - 1];
    let lo = 0, hi = n - 1;
    while (hi - lo > 1) {
      const mid = (lo + hi) >> 1;
      if (this.real[mid] <= t) lo = mid; else hi = mid;
    }
    const dr = this.real[hi] - this.real[lo];
    const r = dr > 0 ? (t - this.real[lo]) / dr : 0;
    return this.virt[lo] + r * (this.virt[hi] - this.virt[lo]);
  }

  syncSlider() {
    this.slider.value = String(this.total > 0 ? Math.round((this.v / this.total) * SLIDER_MAX) : SLIDER_MAX);
  }

  emit() {
    this.syncSlider();
    this.onUpdate(this.currentReal(), this.atEnd);
  }

  /** 再生／一時停止の切り替え */
  toggle() {
    if (this.playing) this.pause();
    else this.play();
  }

  play() {
    if (this.empty) return;
    if (this.atEnd) this.v = 0; // 最後まで再生済みなら最初から
    this.playing = true;
    this.onPlayState(true);
    let last = performance.now();
    const step = (now) => {
      if (!this.playing) return;
      const dt = Math.min(now - last, 250); // タブ復帰時の大ジャンプを防ぐ
      last = now;
      this.v = Math.min(this.total, this.v + dt * this.speed);
      this.emit();
      if (this.atEnd) {
        this.pause();
        return;
      }
      this.raf = requestAnimationFrame(step);
    };
    this.raf = requestAnimationFrame(step);
  }

  pause() {
    if (!this.playing) return;
    this.playing = false;
    cancelAnimationFrame(this.raf);
    this.onPlayState(false);
  }

  /** 末尾（全部表示）へ移動 */
  seekToEnd() {
    this.pause();
    this.v = this.total;
    this.emit();
  }
}

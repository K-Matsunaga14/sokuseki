// =============================================================
// pocket.js — ポケットモード
//
// ・記録中に画面を真っ黒にして、ポケットの中での誤操作を防ぐ
//   （画面はついたまま。電源ボタンで消すと、ブラウザの制限で記録は止まる）
// ・1回タップすると状態が数秒だけ出る → 中央の輪を2秒押し続けると解除
// =============================================================

import { $ } from './util.js';

const SHOW_MS = 5000;  // 説明や状態を出しておく時間
const HOLD_MS = 2000;  // 解除に必要な長押しの時間
const MOVE_PX = 30;    // 押している間にこれ以上動いたら、長押しとみなさない

export class PocketMode {
  /**
   * @param {() => string} getStatus 画面に出す状態の文字列を返す
   * @param {(on: boolean) => void} onChange 開始・解除のときに呼ぶ
   */
  constructor(getStatus, onChange) {
    this.getStatus = getStatus;
    this.onChange = onChange;
    this.active = false;
    this.lit = false;      // 説明・状態が見えているか
    this.hideTimer = 0;
    this.holdTimer = 0;
    this.pointers = new Set();
    this.start = null;
    this.box = $('#pocket');
    this.ring = $('#pocket-ring');

    this.box.addEventListener('pointerdown', (e) => this.down(e));
    this.box.addEventListener('pointermove', (e) => {
      if (this.start && Math.hypot(e.clientX - this.start.x, e.clientY - this.start.y) > MOVE_PX) this.cancelHold();
    });
    for (const type of ['pointerup', 'pointercancel']) {
      this.box.addEventListener(type, (e) => { this.pointers.delete(e.pointerId); this.cancelHold(); });
    }
    this.box.addEventListener('contextmenu', (e) => e.preventDefault());
    // キーボードや読み上げ機能からは、普通のボタンとして解除できる
    this.ring.addEventListener('click', (e) => { if (e.detail === 0) this.exit(); });

    // Android の「戻る」でアプリが閉じないようにする
    window.addEventListener('popstate', () => {
      if (this.active) { history.pushState({ pocket: true }, ''); this.reveal(); }
    });
    document.addEventListener('visibilitychange', () => {
      if (this.active && document.visibilityState === 'visible') {
        this.pointers.clear();
        this.note('画面が消えていた間は、記録が止まっていた可能性があります。');
        this.reveal();
      }
    });
  }

  enter() {
    if (this.active) return;
    this.active = true;
    this.pointers.clear();
    this.note('');
    this.box.hidden = false;
    document.body.classList.add('pocket');
    $('#app').inert = true;
    history.pushState({ pocket: true }, '');
    // 対応端末では全画面にして、時刻や電池の表示も隠す（iPhone は非対応）
    try { document.documentElement.requestFullscreen?.()?.catch(() => {}); } catch (e) { /* 無視 */ }
    this.ring.focus({ preventScroll: true });
    this.onChange(true);
    this.reveal();
  }

  exit() {
    if (!this.active) return;
    this.active = false;
    this.cancelHold();
    clearTimeout(this.hideTimer);
    this.box.hidden = true;
    document.body.classList.remove('pocket');
    $('#app').inert = false;
    if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
    if (history.state?.pocket) history.back();
    this.onChange(false);
  }

  /** 注意書きを出す（空なら消す） */
  note(text) {
    $('#pocket-note').textContent = text;
  }

  /** 状態を数秒だけ表示して、また真っ黒に戻す */
  reveal() {
    this.lit = true;
    this.refresh();
    this.box.classList.add('lit');
    clearTimeout(this.hideTimer);
    this.hideTimer = setTimeout(() => {
      this.lit = false;
      this.box.classList.remove('lit');
    }, SHOW_MS);
  }

  /** 表示中なら状態を更新する（1秒ごとに呼ばれる） */
  refresh() {
    if (this.active && this.lit) $('#pocket-status').textContent = this.getStatus();
  }

  down(e) {
    this.pointers.add(e.pointerId);
    const wasLit = this.lit;
    this.reveal();
    this.cancelHold();
    // 真っ黒なときの最初のタッチ・輪の外・複数箇所のタッチでは解除しない
    if (!wasLit || this.pointers.size > 1 || !this.ring.contains(e.target)) return;
    this.start = { x: e.clientX, y: e.clientY };
    this.ring.classList.add('holding');
    this.holdTimer = setTimeout(() => this.exit(), HOLD_MS);
  }

  cancelHold() {
    clearTimeout(this.holdTimer);
    this.start = null;
    this.ring.classList.remove('holding');
  }
}

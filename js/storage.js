// =============================================================
// storage.js — データを消されないための対策
//
// ・navigator.storage.persist() で永続ストレージを要求する
// ・ホーム画面に追加していない場合は追加を促す（Safariは、ホーム画面に
//   追加していないサイトのデータを、7日間使わないと消すことがある）
// ・最後のバックアップから一定期間たったら知らせる
// =============================================================

import * as db from './db.js';

export const BACKUP_REMIND_DAYS = 14;

/** 永続ストレージを要求し、結果を返す */
export async function requestPersist() {
  const r = { supported: false, persisted: false, usage: null, quota: null };
  if (!navigator.storage) return r;
  r.supported = typeof navigator.storage.persist === 'function';
  try {
    r.persisted = (await navigator.storage.persisted?.()) || false;
    if (!r.persisted && r.supported) r.persisted = await navigator.storage.persist();
  } catch (e) { /* 失敗しても動作は続ける */ }
  try {
    const est = await navigator.storage.estimate?.();
    if (est) { r.usage = est.usage; r.quota = est.quota; }
  } catch (e) { /* 無視 */ }
  return r;
}

/** ホーム画面から起動しているか（PWAとして動いているか） */
export function isStandalone() {
  return window.matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;
}

/** iPhone / iPad か（iPadOSはMacのふりをするのでタッチ対応で判定） */
export function isIOS() {
  return /iPhone|iPad|iPod/.test(navigator.userAgent) ||
    (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
}

// Android Chrome などの「インストール」イベントを取っておく
let deferredPrompt = null;
const installListeners = new Set();
window.addEventListener('beforeinstallprompt', (e) => {
  e.preventDefault();
  deferredPrompt = e;
  installListeners.forEach((f) => f(true));
});
window.addEventListener('appinstalled', () => {
  deferredPrompt = null;
  installListeners.forEach((f) => f(false));
});

export function onInstallAvailable(f) {
  installListeners.add(f);
  if (deferredPrompt) f(true);
}

export function canPromptInstall() {
  return !!deferredPrompt;
}

/** インストールのダイアログを出す（対応ブラウザのみ） */
export async function promptInstall() {
  if (!deferredPrompt) return false;
  deferredPrompt.prompt();
  const { outcome } = await deferredPrompt.userChoice;
  deferredPrompt = null;
  return outcome === 'accepted';
}

/**
 * バックアップの状態を返す
 * @returns {Promise<{lastBackupAt:number|null, days:number|null, overdue:boolean}>}
 */
export async function backupStatus(hasData) {
  const last = await db.getMeta('lastBackupAt', null);
  const days = last ? Math.floor((Date.now() - last) / 86400000) : null;
  // 記録がある状態で、一度もバックアップしていない or 期限切れ
  let overdue = false;
  if (hasData) {
    if (last == null) {
      // 初回は、最初の記録から期限がたったら知らせる
      const first = await db.getMeta('firstRecordAt', null);
      overdue = first != null && Date.now() - first > BACKUP_REMIND_DAYS * 86400000;
    } else {
      overdue = days >= BACKUP_REMIND_DAYS;
    }
  }
  // 「あとで」を押した場合は3日間だまる
  const snoozed = await db.getMeta('backupSnoozeUntil', 0);
  if (Date.now() < snoozed) overdue = false;
  return { lastBackupAt: last, days, overdue };
}

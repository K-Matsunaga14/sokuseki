// =============================================================
// lock.js — アプリ内パスコードロック（任意）
//
// ・起動時と、アプリを1分以上離れて戻ったときにロック画面を出す
// ・パスコードは PBKDF2 でハッシュ化して IndexedDB に保存する
// ※ これは「画面ののぞき見防止」です。IndexedDB 内の記録そのものは
//   暗号化されません（端末のロックと併用してください）。
// =============================================================

import * as db from './db.js';
import { hashPasscode, verifyPasscode } from './crypto.js';
import { $, el } from './util.js';

const RELOCK_AFTER_MS = 60 * 1000;
let stored = null;
let hiddenAt = 0;
let unlockResolver = null;

/** パスコードが設定されているか */
export function hasPasscode() {
  return !!stored;
}

/** 起動時に呼ぶ。設定されていればロック画面を出し、解除されるまで待つ */
export async function initLock() {
  stored = await db.getMeta('passcode', null);
  document.addEventListener('visibilitychange', () => {
    if (!stored) return;
    if (document.visibilityState === 'hidden') hiddenAt = Date.now();
    else if (hiddenAt && Date.now() - hiddenAt > RELOCK_AFTER_MS) showLock();
  });
  buildKeypad();
  if (stored) await showLock();
}

/** パスコードを設定（または変更）する */
export async function setPasscode(code) {
  stored = await hashPasscode(code);
  await db.setMeta('passcode', stored);
}

/** パスコードを解除する */
export async function clearPasscode() {
  stored = null;
  await db.delMeta('passcode');
}

/** 今すぐロックする */
export function lockNow() {
  if (stored) showLock();
}

let entered = '';

function showLock() {
  const overlay = $('#lock');
  entered = '';
  updateDots();
  $('#lock-msg').textContent = 'パスコードを入力';
  overlay.hidden = false;
  return new Promise((resolve) => { unlockResolver = resolve; });
}

function hideLock() {
  $('#lock').hidden = true;
  unlockResolver?.();
  unlockResolver = null;
}

function updateDots() {
  const dots = $('#lock-dots');
  dots.replaceChildren(...Array.from({ length: Math.max(4, entered.length) }, (_, i) =>
    el('span', { class: i < entered.length ? 'dot on' : 'dot' })));
}

/** テンキーを組み立てる */
function buildKeypad() {
  const pad = $('#lock-pad');
  const keys = ['1', '2', '3', '4', '5', '6', '7', '8', '9', 'del', '0', 'ok'];
  pad.replaceChildren(...keys.map((k) =>
    el('button', {
      type: 'button',
      class: 'key' + (k === 'ok' ? ' key-ok' : '') + (k === 'del' ? ' key-del' : ''),
      'aria-label': k === 'del' ? '1文字消す' : k === 'ok' ? '決定' : k,
      onclick: () => press(k),
      text: k === 'del' ? '⌫' : k === 'ok' ? '解除' : k,
    })));
  $('#lock-forgot').addEventListener('click', forgot);
}

async function press(k) {
  if (k === 'del') entered = entered.slice(0, -1);
  else if (k === 'ok') return tryUnlock();
  else if (entered.length < 12) entered += k;
  updateDots();
}

async function tryUnlock() {
  if (!entered) return;
  $('#lock-msg').textContent = '確認中…';
  const ok = await verifyPasscode(entered, stored);
  if (ok) {
    hideLock();
  } else {
    entered = '';
    updateDots();
    $('#lock-msg').textContent = 'パスコードが違います';
    $('#lock-dots').classList.remove('shake');
    void $('#lock-dots').offsetWidth; // アニメーションを再生し直す
    $('#lock-dots').classList.add('shake');
  }
}

/** パスコードを忘れた場合：全データを消去してロックを外す */
async function forgot() {
  const a = confirm('パスコードを忘れた場合は、この端末内の全記録と設定を消去するしかありません。\n（バックアップファイルがあれば後で復元できます）\n\n消去しますか？');
  if (!a) return;
  const b = prompt('本当に消去する場合は「消去」と入力してください');
  if (b !== '消去') return;
  await db.wipeAll();
  stored = null;
  location.reload();
}

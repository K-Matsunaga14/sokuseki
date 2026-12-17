// =============================================================
// crypto.js — Web Crypto API による暗号化
//
// ・バックアップ: パスワード → PBKDF2(SHA-256) で鍵を作り AES-GCM(256bit) で暗号化
// ・パスコード: PBKDF2 でハッシュ化して保存（パスコードそのものは保存しない）
// =============================================================

export const PBKDF2_ITERATIONS = 600000; // OWASP推奨値（2023〜）
const enc = new TextEncoder();
const dec = new TextDecoder();

/** Uint8Array → Base64（大きなデータでも落ちないよう分割して変換） */
export function bytesToB64(bytes) {
  let s = '';
  const CHUNK = 0x8000;
  for (let i = 0; i < bytes.length; i += CHUNK) {
    s += String.fromCharCode.apply(null, bytes.subarray(i, i + CHUNK));
  }
  return btoa(s);
}

/** Base64 → Uint8Array */
export function b64ToBytes(b64) {
  const s = atob(b64);
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
  return out;
}

/** パスワードから AES-GCM 鍵を作る */
async function deriveKey(password, salt, iterations) {
  const base = await crypto.subtle.importKey('raw', enc.encode(password), 'PBKDF2', false, ['deriveKey']);
  return crypto.subtle.deriveKey(
    { name: 'PBKDF2', salt, iterations, hash: 'SHA-256' },
    base,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt']
  );
}

/**
 * 文字列を暗号化して、保存用のオブジェクトを返す
 * @param {string} plaintext
 * @param {string} password
 * @param {string} format 中身の形式（'json' | 'gpx'）
 */
export async function encryptText(plaintext, password, format) {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const key = await deriveKey(password, salt, PBKDF2_ITERATIONS);
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, enc.encode(plaintext)));
  return {
    app: 'sokuseki',
    kind: 'encrypted-backup',
    version: 1,
    cipher: 'AES-GCM-256',
    kdf: 'PBKDF2-SHA256',
    iterations: PBKDF2_ITERATIONS,
    salt: bytesToB64(salt),
    iv: bytesToB64(iv),
    format,
    createdAt: new Date().toISOString(),
    data: bytesToB64(ct),
  };
}

/** 暗号化されたバックアップかどうか */
export function isEncrypted(obj) {
  return obj && obj.app === 'sokuseki' && obj.kind === 'encrypted-backup';
}

/**
 * 復号する。パスワードが違うと例外になる（AES-GCMの改ざん検知で失敗する）
 * @returns {Promise<{format:string, text:string}>}
 */
export async function decryptText(obj, password) {
  const key = await deriveKey(password, b64ToBytes(obj.salt), obj.iterations || PBKDF2_ITERATIONS);
  try {
    const pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: b64ToBytes(obj.iv) }, key, b64ToBytes(obj.data));
    return { format: obj.format || 'json', text: dec.decode(pt) };
  } catch (e) {
    throw new Error('パスワードが違うか、ファイルが壊れています');
  }
}

// ---------- パスコードのハッシュ ----------

/** パスコードをハッシュ化して { salt, hash, iterations } を返す */
export async function hashPasscode(code, iterations = 200000) {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const hash = await pbkdf2Bits(code, salt, iterations);
  return { salt: bytesToB64(salt), hash: bytesToB64(hash), iterations };
}

/** パスコードが正しいか確かめる */
export async function verifyPasscode(code, stored) {
  const hash = await pbkdf2Bits(code, b64ToBytes(stored.salt), stored.iterations);
  const a = bytesToB64(hash);
  // 長さが同じ文字列を1文字ずつ比較（簡易的な定数時間比較）
  if (a.length !== stored.hash.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ stored.hash.charCodeAt(i);
  return diff === 0;
}

async function pbkdf2Bits(code, salt, iterations) {
  const base = await crypto.subtle.importKey('raw', enc.encode(code), 'PBKDF2', false, ['deriveBits']);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: 'PBKDF2', salt, iterations, hash: 'SHA-256' }, base, 256));
}

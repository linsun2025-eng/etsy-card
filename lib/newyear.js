// lib/newyear.js —— 新年互動卡正式版：上傳 token、卡片 metadata（只有文字，無照片/錄音）。
// 沿用 etsy-card 的 Upstash Redis REST + Resend 通知流程；不讀取、不輸出任何密鑰值；
// 錯誤訊息一律通用，不洩漏內部細節。
// 合併部署：Redis key 全部加 newyear: 前綴（newyear:card:/newyear:upload:…），
// 避免與生日卡的 card:/upload:、樹卡的 tree:card:/tree:upload: 衝突；
// CardError 與生日卡共用同一 class，lib/http.js 的 sendError 才能正確辨認。
import { CardError } from './birthday.js';
export { CardError };

export const LIMITS = {
  maxTo: 36,
  maxFrom: 36,
  maxMsg: 180,
  tokenTtlSec: 7 * 24 * 3600,      // 上傳連結 7 天有效、用後失效
  cardTtlSec: 90 * 24 * 3600,      // 收禮人卡片保存 90 天
};

/* ================= Redis（Upstash REST） ================= */

const redisUrl = () => (process.env.UPSTASH_REDIS_REST_URL || '').replace(/\/$/, '');

export async function redisCmd(...args) {
  const r = await fetch(redisUrl(), {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${process.env.UPSTASH_REDIS_REST_TOKEN}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(args),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || j.error) throw new CardError('storage-unavailable', 503);
  return j.result ?? null;
}

const redisGet = (key) => redisCmd('GET', key);
const redisSet = (key, value, ttlSec) =>
  ttlSec ? redisCmd('SET', key, value, 'EX', ttlSec) : redisCmd('SET', key, value);
const redisDel = (...keys) => redisCmd('DEL', ...keys);

function parseJson(raw) {
  if (!raw) return null;
  try { return typeof raw === 'string' ? JSON.parse(raw) : raw; } catch { return null; }
}

/* ================= 隨機 id / token ================= */

function randomHex(bytes) {
  const b = new Uint8Array(bytes);
  crypto.getRandomValues(b);
  return [...b].map((x) => x.toString(16).padStart(2, '0')).join('');
}

// token 明文只出現在給買家的連結裡；Redis 只存 SHA-256 雜湊，
// 就算有人看到 Redis 內容也拼不回可用連結。
export async function tokenHash(token) {
  const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(String(token)));
  return [...new Uint8Array(d)].map((x) => x.toString(16).padStart(2, '0')).join('');
}

const TOKEN_RE = /^[a-f0-9]{48}$/;
const CARD_ID_RE = /^[a-f0-9]{32}$/;

/* ================= 輸入驗證 ================= */

function cleanText(v, max) {
  return String(v ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, max);
}

export function validateCardInput(input = {}) {
  const to = cleanText(input.to, LIMITS.maxTo);
  const from = cleanText(input.from, LIMITS.maxFrom);
  const msg = cleanText(input.msg, LIMITS.maxMsg);
  if (!to) throw new CardError('missing-to');
  return { to, from, msg };
}

export const publicLimits = () => ({
  maxTo: LIMITS.maxTo,
  maxFrom: LIMITS.maxFrom,
  maxMsg: LIMITS.maxMsg,
});

/* ================= 上傳 token ================= */

export async function createUploadToken({ receiptId, fields = {} } = {}) {
  const token = randomHex(24); // 48 hex chars，不可枚舉
  const hash = await tokenHash(token);
  const now = Date.now();
  const record = {
    receipt_id: String(receiptId || ''),
    prefill: {
      to: cleanText(fields.to, LIMITS.maxTo),
      from: cleanText(fields.from, LIMITS.maxFrom),
      msg: cleanText(fields.msg, LIMITS.maxMsg),
    },
    created_at: new Date(now).toISOString(),
    expires_at: now + LIMITS.tokenTtlSec * 1000,
    used: false,
  };
  await redisSet(`newyear:upload:${hash}`, JSON.stringify(record), LIMITS.tokenTtlSec);
  if (record.receipt_id) {
    await redisSet(`newyear:upload-by-receipt:${record.receipt_id}`, hash, LIMITS.tokenTtlSec);
  }
  return { token, expiresAt: record.expires_at };
}

export async function getUploadRecord(token) {
  if (!TOKEN_RE.test(String(token || ''))) throw new CardError('invalid-link', 410);
  const hash = await tokenHash(token);
  const record = parseJson(await redisGet(`newyear:upload:${hash}`));
  if (!record || record.used || Date.now() > record.expires_at) {
    throw new CardError('invalid-link', 410);
  }
  return { hash, record };
}

export async function validateUploadToken(token) {
  const { record } = await getUploadRecord(token);
  return { prefill: record.prefill, expiresAt: record.expires_at, limits: publicLimits() };
}

/* ================= 完成 → 產生卡片 ================= */

export async function completeUpload(token, input) {
  const { hash, record } = await getUploadRecord(token);
  const card = validateCardInput(input);

  // 一次性：先用 SET NX 搶下完成權，併發重送只有一筆能成功。
  const claim = await redisCmd('SET', `newyear:upload-claim:${hash}`, '1', 'EX', 600, 'NX');
  if (claim !== 'OK') throw new CardError('already-completed', 409);

  try {
    const id = randomHex(16); // 32 hex chars，收禮人連結不可枚舉
    const now = Date.now();
    const metadata = {
      ...card,
      receipt_id: record.receipt_id || null, // 只存後端，/api/newyear-card 不回傳
      created_at: new Date(now).toISOString(),
      expires_at: now + LIMITS.cardTtlSec * 1000,
    };
    await redisSet(`newyear:card:${id}`, JSON.stringify(metadata), LIMITS.cardTtlSec);
    await redisDel(`newyear:upload:${hash}`);
    if (record.receipt_id) {
      await redisDel(`newyear:upload-by-receipt:${record.receipt_id}`, `newyear:upload-link:${record.receipt_id}`);
    }
    return { id, receiptId: record.receipt_id, card: publicCard(metadata) };
  } catch (e) {
    await redisDel(`newyear:upload-claim:${hash}`).catch(() => {});
    throw e;
  }
}

/* ================= 收禮人讀取（只讀、去買家資料） ================= */

export function publicCard(m) {
  return {
    to: m.to,
    from: m.from,
    msg: m.msg,
    created_at: m.created_at,
    expires_at: m.expires_at,
  };
}

export async function getCard(id) {
  if (!CARD_ID_RE.test(String(id || ''))) throw new CardError('not-found', 404);
  const metadata = parseJson(await redisGet(`newyear:card:${id}`));
  if (!metadata || Date.now() > metadata.expires_at) throw new CardError('not-found', 404);
  return publicCard(metadata);
}

export const recipientLink = (cardBase, id) =>
  `${String(cardBase).replace(/\/?$/, '/')}new-year/?id=${id}`;
export const uploadLink = (cardBase, token) =>
  `${String(cardBase).replace(/\/?$/, '/')}new-year/upload?token=${token}`;

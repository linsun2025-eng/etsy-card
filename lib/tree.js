// lib/tree.js —— 聖誕粒子樹互動卡正式版：上傳 token、檔案驗證、卡片 metadata。
// 沿用 etsy-card 的 Upstash Redis REST + Resend；照片/錄音存 Vercel Blob（REST，免 SDK）。
// 不讀取、不輸出任何密鑰值；錯誤訊息一律通用，不洩漏內部細節。
// 合併部署：Redis key 全部加 tree: 前綴（tree:card:/tree:upload:…），
// 避免與生日卡的 card:/upload: 衝突；CardError 與生日卡共用同一 class，
// lib/http.js 的 sendError 才能正確辨認樹卡錯誤。
import { CardError } from './birthday.js';
export { CardError };

export const LIMITS = {
  maxPhotos: 12,
  // Vercel Function 請求上限約 4.5MB，所以逐檔上傳、單檔壓在 4MB 內。
  // 上傳頁會先把照片壓到 ≤1600px / 約 1.2MB，一般買家碰不到這個上限。
  maxPhotoBytes: 4 * 1024 * 1024,
  maxVoiceBytes: 4 * 1024 * 1024,
  maxTo: 36,
  maxFrom: 36,
  maxMsg: 180,
  maxChildNames: 5,
  maxChildName: 36,
  tokenTtlSec: 7 * 24 * 3600,      // 上傳連結 7 天有效、用後失效
  cardTtlSec: 90 * 24 * 3600,      // 收禮人卡片保存 90 天
};

export const PHOTO_TYPES = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
};
export const VOICE_TYPES = {
  'audio/webm': 'webm',
  'audio/ogg': 'ogg',
  'audio/mp4': 'm4a',
  'audio/x-m4a': 'm4a',
  'audio/mpeg': 'mp3',
  'audio/wav': 'wav',
  'audio/x-wav': 'wav',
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

// Santa 可依序喊最多 5 個小孩名字。接受陣列 childNames，或舊版/試玩用
// 逗號分隔字串 childName；儲存時同時保留 childNames 與相容欄位 childName。
export function normalizeChildNames(input) {
  const raw = Array.isArray(input) ? input : String(input ?? '').split(/[,，;；\n]+/);
  return raw
    .flatMap((v) => String(v ?? '').split(/[,，;；\n]+/))
    .map((v) => cleanText(v, LIMITS.maxChildName))
    .filter(Boolean)
    .slice(0, LIMITS.maxChildNames);
}

export function validateCardInput(input = {}) {
  const to = cleanText(input.to, LIMITS.maxTo);
  const from = cleanText(input.from, LIMITS.maxFrom);
  const msg = cleanText(input.msg, LIMITS.maxMsg);
  const style = ['classic','pink','navy','snow'].includes(input.style) ? input.style : null;
  if (!to) throw new CardError('missing-to');
  if (!style) throw new CardError('bad-style');
  const childNames = normalizeChildNames(input.childNames ?? input.childName);
  return { to, from, msg, style, childNames, childName: childNames.join(', ') };
}

// 副檔名與 Content-Type 都能偽造，所以再看檔案開頭的 magic bytes。
export function sniffKind(buf) {
  if (!buf || buf.length < 12) return null;
  const hex = (a, b) => [...buf.subarray(a, b)].map((x) => x.toString(16).padStart(2, '0')).join('');
  const ascii = (a, b) => Buffer.from(buf.subarray(a, b)).toString('latin1');
  if (hex(0, 3) === 'ffd8ff') return 'image/jpeg';
  if (hex(0, 8) === '89504e470d0a1a0a') return 'image/png';
  if (ascii(0, 4) === 'RIFF' && ascii(8, 12) === 'WEBP') return 'image/webp';
  if (ascii(0, 4) === 'RIFF' && ascii(8, 12) === 'WAVE') return 'audio/wav';
  if (hex(0, 4) === '1a45dfa3') return 'audio/webm';
  if (ascii(0, 4) === 'OggS') return 'audio/ogg';
  if (ascii(0, 3) === 'ID3' || hex(0, 2) === 'fffb' || hex(0, 2) === 'fff3' || hex(0, 2) === 'fff2') return 'audio/mpeg';
  if (ascii(4, 8) === 'ftyp') return 'audio/mp4';
  return null;
}

export function validateFile({ kind, contentType, buffer }) {
  const table = kind === 'photo' ? PHOTO_TYPES : kind === 'voice' ? VOICE_TYPES : null;
  if (!table) throw new CardError('bad-kind');
  const declared = String(contentType || '').split(';')[0].trim().toLowerCase();
  if (!table[declared]) throw new CardError('bad-file-type', 415);
  const size = buffer?.length || 0;
  const max = kind === 'photo' ? LIMITS.maxPhotoBytes : LIMITS.maxVoiceBytes;
  if (!size) throw new CardError('empty-file');
  if (size > max) throw new CardError('file-too-large', 413);
  const sniffed = sniffKind(buffer);
  // m4a / wav 的宣告名稱有別名，歸一化後再比對。
  const norm = (t) => (t === 'audio/x-m4a' ? 'audio/mp4' : t === 'audio/x-wav' ? 'audio/wav' : t);
  if (!sniffed || norm(sniffed) !== norm(declared)) throw new CardError('bad-file-content', 415);
  return { kind, contentType: norm(declared), ext: table[declared], size };
}

/* ================= Vercel Blob（REST） ================= */

export const blobConfigured = () => !!process.env.BLOB_READ_WRITE_TOKEN;

// 只寫程式介面：實際開通 Blob、填 BLOB_READ_WRITE_TOKEN 需 Lin瑄 授權後在 Vercel 操作。
export async function putBlob(pathname, buffer, contentType) {
  if (!blobConfigured()) throw new CardError('storage-not-configured', 503);
  const r = await fetch(`https://blob.vercel-storage.com/${pathname}`, {
    method: 'PUT',
    headers: {
      Authorization: `Bearer ${process.env.BLOB_READ_WRITE_TOKEN}`,
      'x-api-version': '7',
      'x-content-type': contentType,
      'x-add-random-suffix': '0',
      'x-cache-control-max-age': String(LIMITS.cardTtlSec),
    },
    body: buffer,
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || !j.url) throw new CardError('storage-unavailable', 503);
  return j.url;
}

/* ================= 上傳 token ================= */

export async function createUploadToken({ receiptId, fields = {}, style = 'classic' } = {}) {
  const token = randomHex(24); // 48 hex chars，不可枚舉
  const hash = await tokenHash(token);
  const now = Date.now();
  const childNames = normalizeChildNames(fields.childNames ?? fields.childName);
  const record = {
    receipt_id: String(receiptId || ''),
    prefill: {
      to: cleanText(fields.to, LIMITS.maxTo),
      from: cleanText(fields.from, LIMITS.maxFrom),
      msg: cleanText(fields.msg, LIMITS.maxMsg),
      childNames,
      childName: childNames.join(', '),
      style: ['classic','pink','navy','snow'].includes(style) ? style : 'classic',
    },
    created_at: new Date(now).toISOString(),
    expires_at: now + LIMITS.tokenTtlSec * 1000,
    used: false,
  };
  await redisSet(`tree:upload:${hash}`, JSON.stringify(record), LIMITS.tokenTtlSec);
  if (record.receipt_id) {
    await redisSet(`tree:upload-by-receipt:${record.receipt_id}`, hash, LIMITS.tokenTtlSec);
  }
  return { token, expiresAt: record.expires_at };
}

export async function getUploadRecord(token) {
  if (!TOKEN_RE.test(String(token || ''))) throw new CardError('invalid-link', 410);
  const hash = await tokenHash(token);
  const record = parseJson(await redisGet(`tree:upload:${hash}`));
  if (!record || record.used || Date.now() > record.expires_at) {
    throw new CardError('invalid-link', 410);
  }
  return { hash, record };
}

export async function validateUploadToken(token) {
  const { record } = await getUploadRecord(token);
  return { prefill: record.prefill, expiresAt: record.expires_at, limits: publicLimits() };
}

export const publicLimits = () => ({
  maxPhotos: LIMITS.maxPhotos,
  maxPhotoBytes: LIMITS.maxPhotoBytes,
  maxVoiceBytes: LIMITS.maxVoiceBytes,
  maxTo: LIMITS.maxTo,
  maxFrom: LIMITS.maxFrom,
  maxMsg: LIMITS.maxMsg,
  maxChildNames: LIMITS.maxChildNames,
  maxChildName: LIMITS.maxChildName,
});

/* ================= 逐檔上傳 ================= */

const filesKey = (hash) => `tree:upload-files:${hash}`;

export async function listUploadedFiles(hash) {
  const members = (await redisCmd('SMEMBERS', filesKey(hash))) || [];
  return members.map(parseJson).filter(Boolean);
}

export async function acceptUploadedFile(token, { kind, contentType, buffer }, deps = {}) {
  const { hash } = await getUploadRecord(token);
  const meta = validateFile({ kind, contentType, buffer });

  const existing = await listUploadedFiles(hash);
  const sameKind = existing.filter((f) => f.kind === kind).length;
  if (kind === 'photo' && sameKind >= LIMITS.maxPhotos) throw new CardError('too-many-photos');
  if (kind === 'voice' && sameKind >= LIMITS.maxPhotos + 1) throw new CardError('too-many-voice');

  const store = deps.storeFile || putBlob;
  const pathname = `christmas-tree/${hash.slice(0, 16)}/${randomHex(12)}.${meta.ext}`;
  const url = await store(pathname, buffer, meta.contentType);
  const record = { url, kind, contentType: meta.contentType, size: meta.size };
  await redisCmd('SADD', filesKey(hash), JSON.stringify(record));
  await redisCmd('EXPIRE', filesKey(hash), LIMITS.tokenTtlSec);
  return record;
}

/* ================= 完成上傳 → 產生卡片 ================= */

export async function completeUpload(token, input, deps = {}) {
  const { hash, record } = await getUploadRecord(token);
  const card = validateCardInput(input);

  const photoInputs = Array.isArray(input.photos) ? input.photos.map((p) => typeof p === 'string' ? { url: p } : { url: String(p?.url||''), voiceUrl: p?.voiceUrl ? String(p.voiceUrl) : '' }) : [];
  const photoUrls = photoInputs.map((p) => p.url);
  const voiceUrl = input.voiceUrl ? String(input.voiceUrl) : '';
  if (photoUrls.length > LIMITS.maxPhotos) throw new CardError('too-many-photos');
  if (new Set(photoUrls).size !== photoUrls.length) throw new CardError('duplicate-photo');

  // 只接受「這個 token 剛剛上傳過」的檔案網址，買家不能塞任意外部連結進卡片。
  const uploaded = await listUploadedFiles(hash);
  const byUrl = new Map(uploaded.map((f) => [f.url, f]));
  for (const u of photoUrls) {
    if (byUrl.get(u)?.kind !== 'photo') throw new CardError('unknown-photo');
  }
  if (voiceUrl && byUrl.get(voiceUrl)?.kind !== 'voice') throw new CardError('unknown-voice');
  const photoVoiceUrls = photoInputs.map((p) => p.voiceUrl).filter(Boolean);
  if (new Set(photoVoiceUrls).size !== photoVoiceUrls.length) throw new CardError('duplicate-voice');
  for (const u of photoVoiceUrls) if (byUrl.get(u)?.kind !== 'voice') throw new CardError('unknown-voice');

  // 一次性：先用 SET NX 搶下完成權，併發重送只有一筆能成功。
  const claim = await redisCmd('SET', `tree:upload-claim:${hash}`, '1', 'EX', 600, 'NX');
  if (claim !== 'OK') throw new CardError('already-completed', 409);

  try {
    const id = randomHex(16); // 32 hex chars，收禮人連結不可枚舉
    const now = Date.now();
    const metadata = {
      ...card,
      photos: photoInputs.map((p) => ({ url: p.url, voiceUrl: p.voiceUrl || null })),
      voiceUrl: voiceUrl || null,
      receipt_id: record.receipt_id || null, // 只存後端，/api/tree-card 不回傳
      created_at: new Date(now).toISOString(),
      expires_at: now + LIMITS.cardTtlSec * 1000,
    };
    await redisSet(`tree:card:${id}`, JSON.stringify(metadata), LIMITS.cardTtlSec);
    await redisDel(`tree:upload:${hash}`, filesKey(hash));
    if (record.receipt_id) await redisDel(`tree:upload-by-receipt:${record.receipt_id}`, `tree:upload-link:${record.receipt_id}`);
    return { id, receiptId: record.receipt_id, card: publicCard(metadata) };
  } catch (e) {
    await redisDel(`tree:upload-claim:${hash}`).catch(() => {});
    throw e;
  }
}

/* ================= 收禮人讀取（只讀、去買家資料） ================= */

export function publicCard(m) {
  const childNames = normalizeChildNames(m.childNames ?? m.childName);
  return {
    to: m.to,
    from: m.from,
    msg: m.msg,
    style: m.style,
    childNames,
    childName: childNames.join(', '),
    photos: (m.photos || []).map((p) => ({ url: p.url, voiceUrl: p.voiceUrl || null })),
    voiceUrl: m.voiceUrl || null,
    created_at: m.created_at,
    expires_at: m.expires_at,
  };
}

export async function getCard(id) {
  if (!CARD_ID_RE.test(String(id || ''))) throw new CardError('not-found', 404);
  const metadata = parseJson(await redisGet(`tree:card:${id}`));
  if (!metadata || Date.now() > metadata.expires_at) throw new CardError('not-found', 404);
  return publicCard(metadata);
}

export const recipientLink = (cardBase, id) =>
  `${String(cardBase).replace(/\/?$/, '/')}christmas-tree/?id=${id}`;
export const uploadLink = (cardBase, token) =>
  `${String(cardBase).replace(/\/?$/, '/')}christmas-tree/upload?token=${token}`;

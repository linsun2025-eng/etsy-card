// lib/http.js —— Vercel Function 共用：讀 body、通用錯誤回應。
// 錯誤只回代碼，不回堆疊、不回密鑰、不回買家資料。
import { CardError } from './birthday.js';

export async function readBody(req, maxBytes) {
  if (Buffer.isBuffer(req.body)) {
    if (req.body.length > maxBytes) throw new CardError('file-too-large', 413);
    return req.body;
  }
  if (typeof req.body === 'string') {
    const b = Buffer.from(req.body);
    if (b.length > maxBytes) throw new CardError('file-too-large', 413);
    return b;
  }
  if (req.body && typeof req.body === 'object') {
    return Buffer.from(JSON.stringify(req.body));
  }
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > maxBytes) throw new CardError('file-too-large', 413);
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

export async function readJson(req, maxBytes = 64 * 1024) {
  if (req.body && typeof req.body === 'object' && !Buffer.isBuffer(req.body)) return req.body;
  const raw = await readBody(req, maxBytes);
  try { return JSON.parse(raw.toString('utf8') || '{}'); }
  catch { throw new CardError('bad-json'); }
}

export function sendError(res, e) {
  if (e instanceof CardError) {
    res.status(e.status).json({ ok: false, error: e.code });
    return;
  }
  res.status(500).json({ ok: false, error: 'internal-error' });
}

export function methodGuard(req, res, allowed) {
  if (allowed.includes(req.method || 'GET')) return true;
  res.setHeader?.('Allow', allowed.join(', '));
  res.status(405).json({ ok: false, error: 'method-not-allowed' });
  return false;
}

export function noIndex(res) {
  res.setHeader?.('X-Robots-Tag', 'noindex, nofollow');
  res.setHeader?.('Cache-Control', 'private, no-store');
}

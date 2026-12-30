// POST /api/valentine-upload-token（需 x-cron-secret，與 /api/run 同一把鑰匙）
// 手動管道（Gumroad / Ko-fi / Payhip）或補發時，賣家產生一次性上傳連結。
// JSON {receipt_id, to, from, msg, style} → {ok, uploadUrl, expiresAt}
// CRON_SECRET 未設定時 fail-closed。
import { createUploadToken, uploadLink } from '../valentine.js';
import { methodGuard, noIndex, readJson, sendError } from '../http.js';

export default async function handler(req, res) {
  noIndex(res);
  if (!methodGuard(req, res, ['POST'])) return;
  const secret = process.env.CRON_SECRET;
  if (!secret || req.headers?.['x-cron-secret'] !== secret) {
    res.status(401).json({ ok: false, error: 'unauthorized' });
    return;
  }
  try {
    const body = await readJson(req);
    const { token, expiresAt } = await createUploadToken({
      receiptId: body.receipt_id || body.receiptId || '',
      fields: body,
      style: body.style,
    });
    const cardBase = process.env.CARD_BASE
      || `https://${process.env.VERCEL_PROJECT_PRODUCTION_URL || process.env.VERCEL_URL}/`;
    res.status(200).json({ ok: true, uploadUrl: uploadLink(cardBase, token), expiresAt });
  } catch (e) {
    sendError(res, e);
  }
}

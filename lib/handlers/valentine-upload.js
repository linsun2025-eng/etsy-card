// GET /api/valentine-upload?token=<48 hex> —— 買家上傳頁開啟時驗證一次性連結，
// 回預填的 To/From/Message/色系與上傳上限。token 無效/過期/已用一律 410 通用錯誤。
import { validateUploadToken } from '../valentine.js';
import { methodGuard, noIndex, sendError } from '../http.js';

export default async function handler(req, res) {
  noIndex(res);
  if (!methodGuard(req, res, ['GET'])) return;
  try {
    const out = await validateUploadToken(req.query?.token);
    res.status(200).json({ ok: true, ...out });
  } catch (e) {
    sendError(res, e);
  }
}

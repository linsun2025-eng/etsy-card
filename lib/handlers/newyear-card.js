// GET /api/newyear-card?id=<32 hex> —— 收禮人唯讀卡片資料。
// 只回 to/from/msg，不回 receipt_id 或任何買家資料。
import { getCard } from '../newyear.js';
import { methodGuard, noIndex, sendError } from '../http.js';

export default async function handler(req, res) {
  noIndex(res);
  if (!methodGuard(req, res, ['GET'])) return;
  try {
    const card = await getCard(req.query?.id);
    res.status(200).json({ ok: true, card });
  } catch (e) {
    sendError(res, e);
  }
}

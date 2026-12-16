import { listPending, redisDel } from '../lib/etsy.js';

// 待手動交付清單（無 buyer_email 的訂單專屬連結）。
// 需帶 x-cron-secret header，跟 /api/run 同一把鑰匙；未設定 CRON_SECRET 時 fail-closed。
// GET /api/pending                → 列出待交付
// GET /api/pending?done=<receipt> → 賣家已貼到 Etsy Messages 後清掉該筆
export default async function handler(req, res) {
  const secret = process.env.CRON_SECRET;
  if (!secret || req.headers['x-cron-secret'] !== secret) {
    res.status(401).json({ ok: false, error: 'unauthorized' });
    return;
  }
  try {
    if (req.query?.done) await redisDel('pending:' + String(req.query.done));
    const pending = await listPending();
    res.status(200).json({ ok: true, count: pending.length, pending });
  } catch (e) {
    res.status(500).json({ ok: false, error: String(e) });
  }
}

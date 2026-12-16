import { runOnce } from '../lib/etsy.js';

export default async function handler(req, res) {
  // GitHub Actions 呼叫時帶上這個 header；瀏覽器直接打開會被擋掉。
  // CRON_SECRET 未設定時 fail-closed，不開放任何人觸發抓單/寄信。
  const secret = process.env.CRON_SECRET;
  if (!secret || req.headers['x-cron-secret'] !== secret) {
    res.status(401).json({ ok: false, error: 'unauthorized' });
    return;
  }
  try {
    const out = await runOnce({ force: req.query?.force === '1' });
    res.status(200).json(out);
  } catch (e) {
    res.status(500).json({ ok: false, error: String(e) });
  }
}

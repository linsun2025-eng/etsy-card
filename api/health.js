import { redisGet } from '../lib/etsy.js';

export default async function handler(req, res) {
  const raw = await redisGet('etsy:token');
  const t = raw ? (typeof raw === 'string' ? JSON.parse(raw) : raw) : null;
  res.status(200).json({
    ok: true,
    authorized: !!t?.refresh,
    tokenValidForMin: t ? Math.round((t.expires_at - Date.now()) / 60000) : 0,
    cardBase: process.env.CARD_BASE || null,
    dryRun: process.env.DRY_RUN,
    listingIds: process.env.LISTING_IDS || null,
    hasRedis: !!process.env.UPSTASH_REDIS_REST_URL,
  });
}

import { redisGet } from '../lib/etsy.js';
import { blobConfigured } from '../lib/birthday.js';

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
    birthdayListingIds: process.env.BIRTHDAY_LISTING_IDS || null,
    christmasTreeListingIds: process.env.CHRISTMAS_TREE_LISTING_IDS || null,
    newYearListingIds: process.env.NEWYEAR_LISTING_IDS || null,
    valentineListingIds: process.env.VALENTINE_LISTING_IDS || null,
    hasRedis: !!process.env.UPSTASH_REDIS_REST_URL,
    // 只回「有沒有設定」，不回任何密鑰值。
    configured: {
      etsyKeystring: !!process.env.ETSY_KEYSTRING,
      etsySharedSecret: !!process.env.ETSY_SHARED_SECRET,
      shopId: !!process.env.SHOP_ID,
      redirectUri: !!process.env.REDIRECT_URI,
      cronSecret: !!process.env.CRON_SECRET,
      resend: !!(process.env.RESEND_KEY && process.env.MAIL_FROM),
      sellerNotifyEmail: !!process.env.SELLER_NOTIFY_EMAIL,
      blob: blobConfigured(),
    },
  });
}

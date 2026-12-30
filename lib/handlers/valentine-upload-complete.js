// POST /api/valentine-upload-complete  JSON {token,to,from,msg,style,photos:[url],voiceUrl}
// 驗證 token 與檔案歸屬 → 存 valentine:card:{id} 90 天 → token 失效 →
// 產生收禮人連結、存 pending:{receipt_id}、寄通知給賣家（沿用既有 pending 流程）。
import { completeUpload, recipientLink, LIMITS } from '../valentine.js';
import { recordReadyDelivery, sendValentineReadyNotice } from '../etsy.js';
import { methodGuard, noIndex, readJson, sendError } from '../http.js';

export default async function handler(req, res) {
  noIndex(res);
  if (!methodGuard(req, res, ['POST'])) return;
  try {
    const body = await readJson(req);
    const { id, receiptId, card } = await completeUpload(body.token, body);
    const cardBase = process.env.CARD_BASE
      || `https://${process.env.VERCEL_PROJECT_PRODUCTION_URL || process.env.VERCEL_URL}/`;
    const link = recipientLink(cardBase, id);

    if (receiptId) {
      // 合併進既有 pending（混合單不蓋掉其他卡種的交付紀錄）。
      // 寫 pending 失敗不能擋買家：卡片已產生、token 已消耗，這時回錯誤買家就
      // 永遠拿不到連結；連結仍會出現在下方回應與賣家通知信裡，可供交付。
      await recordReadyDelivery({
        receiptId, kind: 'valentine-card-ready', link,
        fields: { to: card.to, from: card.from, msg: card.msg, style: card.style },
        ttlSec: LIMITS.cardTtlSec,
      }).catch(() => {});
    }
    // 通知失敗不擋買家：連結已在回應裡，pending 也存了，賣家可由 /api/pending 查。
    const notice = await sendValentineReadyNotice({ receiptId, fields: card, link })
      .catch(() => ({ ok: false }));
    res.status(200).json({ ok: true, cardUrl: link, sellerNotified: !!notice.ok });
  } catch (e) {
    sendError(res, e);
  }
}

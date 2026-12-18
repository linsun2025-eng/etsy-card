// POST /api/tree-upload-complete  JSON {token,to,from,msg,style,photos:[url],voiceUrl}
// 驗證 token 與檔案歸屬 → 存 tree:card:{id} 90 天 → token 失效 →
// 產生收禮人連結、存 pending:{receipt_id}、寄通知給賣家（沿用聖誕卡 pending 流程）。
import { completeUpload, recipientLink, LIMITS } from '../tree.js';
import { recordReadyDelivery, sendChristmasTreeReadyNotice } from '../etsy.js';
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
      // 合併進既有 pending（混合單不蓋掉雪花球/生日卡的交付紀錄）。
      await recordReadyDelivery({
        receiptId, kind: 'christmas-tree-card-ready', link,
        fields: { to: card.to, from: card.from, msg: card.msg, style: card.style, childNames: card.childNames, childName: card.childName },
        ttlSec: LIMITS.cardTtlSec,
      });
    }
    // 通知失敗不擋買家：連結已在回應裡，pending 也存了，賣家可由 /api/pending 查。
    const notice = await sendChristmasTreeReadyNotice({ receiptId, fields: card, link })
      .catch(() => ({ ok: false }));
    res.status(200).json({ ok: true, cardUrl: link, sellerNotified: !!notice.ok });
  } catch (e) {
    sendError(res, e);
  }
}

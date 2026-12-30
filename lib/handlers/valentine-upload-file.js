// POST /api/valentine-upload-file?token=<redacted>&kind=photo|voice
// Body 是檔案原始 bytes，Content-Type 是檔案類型。逐檔上傳避開 Vercel 4.5MB 上限。
// 後端驗 token、類型白名單、magic bytes、大小與張數後才存 Vercel Blob，
// 並把網址登記在該 token 名下，完成時只能用登記過的網址。
import { acceptUploadedFile, LIMITS } from '../valentine.js';
import { methodGuard, noIndex, readBody, sendError } from '../http.js';

export default async function handler(req, res) {
  noIndex(res);
  if (!methodGuard(req, res, ['POST'])) return;
  try {
    const kind = req.query?.kind;
    const max = kind === 'voice' ? LIMITS.maxVoiceBytes : LIMITS.maxPhotoBytes;
    const buffer = await readBody(req, max);
    const record = await acceptUploadedFile(req.query?.token, {
      kind,
      contentType: req.headers?.['content-type'],
      buffer,
    });
    res.status(200).json({ ok: true, file: { url: record.url, kind: record.kind } });
  } catch (e) {
    sendError(res, e);
  }
}

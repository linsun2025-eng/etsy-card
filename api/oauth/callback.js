import { redisGet, redisSet } from '../../lib/etsy.js';

export default async function handler(req, res) {
  const { code, state, error } = req.query || {};
  if (error || !code || !state) {
    res.status(400).send(`授權失敗：${error || 'missing code/state'}`);
    return;
  }
  const verifier = await redisGet('pkce:' + state);
  if (!verifier) {
    res.status(400).send('state 已過期或被用過，請重新開 /api/oauth/start');
    return;
  }

  const body = new URLSearchParams({
    grant_type: 'authorization_code',
    client_id: process.env.ETSY_KEYSTRING,
    redirect_uri: process.env.REDIRECT_URI,
    code,
    code_verifier: verifier,
  });
  const r = await fetch('https://api.etsy.com/v3/public/oauth/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body,
  });
  const tok = await r.json();
  if (!tok.access_token) {
    res.status(400).json({ ok: false, detail: tok });
    return;
  }
  await redisSet('etsy:token', JSON.stringify({
    access: tok.access_token,
    refresh: tok.refresh_token,
    expires_at: Date.now() + (tok.expires_in || 3600) * 1000,
  }));
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.status(200).send('<h3 style="font-family:system-ui">授權成功 ✅</h3><p style="font-family:system-ui">可以關掉這頁了。之後 token 會自動續期。</p>');
}

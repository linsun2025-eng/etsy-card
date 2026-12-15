// lib/etsy.js —— 共用邏輯：解析訂單、組連結、Upstash 讀寫、Etsy API、寄信
// 只用 fetch，不裝任何套件，Vercel 與本機 node 都能跑。

const ETSY_API = 'https://openapi.etsy.com/v3/application';
const ETSY_TOKEN = 'https://api.etsy.com/v3/public/oauth/token';

/* ================= 客製欄位解析 ================= */

const FIELD_KEYS = {
  to: ['to', 'recipient', 'receiver', '收件人', '給'],
  from: ['from', 'sender', 'sign', 'your name', '署名', '送禮者'],
  msg: ['message', 'msg', 'greeting', 'wish', '祝福', '訊息', '信息'],
};

export function pickFields(answers = []) {
  const out = { to: '', from: '', msg: '' };
  if (!Array.isArray(answers) || answers.length === 0) return out;

  const matched = { to: '', from: '', msg: '' };
  let matchedCount = 0;
  for (const a of answers) {
    const q = String(a.question || a.name || '').toLowerCase();
    const v = String(a.value ?? a.answer ?? '').trim();
    if (!v) continue;
    for (const [key, words] of Object.entries(FIELD_KEYS)) {
      if (!matched[key] && words.some((w) => q.includes(w))) {
        matched[key] = v;
        matchedCount++;
        break;
      }
    }
  }
  if (matchedCount >= 2) return matched;

  const joined = answers.map((a) => String(a.value ?? a.answer ?? '')).filter(Boolean).join('\n').trim();
  if (!joined) return out;
  const lines = joined.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);

  if (lines.length >= 2) {
    out.to = stripLabel(lines[0]);
    const rest = lines.slice(1);
    const sig = rest.findIndex((l) => /^(love|with love|from|xoxo|best wishes|sincerely|yours|祝福|愛你的)[\s,，:：]/i.test(l));
    if (sig >= 0) {
      out.from = stripLabel(rest[sig]);
      out.msg = rest.filter((_, i) => i !== sig).map(stripLabel).join(' ');
    } else if (rest.length >= 2) {
      out.msg = stripLabel(rest[0]);
      out.from = stripLabel(rest[rest.length - 1]);
    } else {
      out.msg = stripLabel(rest[0]);
    }
    return out;
  }

  const parts = joined.split(/\s*[|;；]\s*/).filter(Boolean);
  if (parts.length >= 3) return { to: parts[0], msg: parts[1], from: parts[2] };
  if (parts.length === 2) return { to: parts[0], msg: parts[1], from: '' };
  return { to: '', msg: joined, from: '' };
}

function stripLabel(s = '') {
  return s.replace(/^\s*(to|from|message|msg|greeting)\s*[:：-]\s*/i, '').trim();
}

export function buildCardLink(baseUrl, fields, opts = {}) {
  const { maxMsg = 180, maxName = 36 } = opts;
  const u = new URL(baseUrl);
  if (fields.to) u.searchParams.set('to', String(fields.to).slice(0, maxName));
  if (fields.from) u.searchParams.set('from', String(fields.from).slice(0, maxName));
  if (fields.msg) u.searchParams.set('msg', String(fields.msg).slice(0, maxMsg));
  u.searchParams.set('src', 'etsy');
  return u.toString();
}

export function receiptAnswers(receipt) {
  const answers = [];
  for (const t of receipt.transactions || []) {
    for (const key of ['personalizations', 'personalization']) {
      const list = t[key];
      if (!Array.isArray(list)) continue;
      for (const p of list) {
        answers.push({
          question: p.question ?? p.personalization_question ?? '',
          value: p.value ?? p.answer ?? p.personalization_value ?? '',
        });
      }
    }
  }
  return answers.filter((a) => String(a.value).trim());
}

export function shouldProcess(receipt, listingIds = []) {
  if (!(receipt.is_paid ?? receipt.was_paid ?? false)) return false;
  if (receipt.is_canceled ?? false) return false;
  if (listingIds.length === 0) return true;
  return (receipt.transactions || []).some((t) => listingIds.includes(Number(t.listing_id)));
}

export const buyerEmail = (r) => (r.buyer_email || r.email || '').trim();

/* ================= Upstash Redis（REST） ================= */

const redisUrl = () => (process.env.UPSTASH_REDIS_REST_URL || '').replace(/\/$/, '');

export async function redisGet(key) {
  const r = await fetch(`${redisUrl()}/get/${encodeURIComponent(key)}`, {
    headers: { Authorization: `Bearer ${process.env.UPSTASH_REDIS_REST_TOKEN}` },
  });
  const j = await r.json();
  return j.result ?? null;
}

export async function redisSet(key, value, ttlSec) {
  const url = `${redisUrl()}/set/${encodeURIComponent(key)}/${encodeURIComponent(value)}` + (ttlSec ? `?EX=${ttlSec}` : '');
  await fetch(url, { headers: { Authorization: `Bearer ${process.env.UPSTASH_REDIS_REST_TOKEN}` } });
}

/* ================= Etsy ================= */

export async function getAccessToken() {
  const raw = await redisGet('etsy:token');
  if (!raw) return null;
  const t = typeof raw === 'string' ? JSON.parse(raw) : raw;
  if (Date.now() < t.expires_at - 120000) return t.access;

  const body = new URLSearchParams({
    grant_type: 'refresh_token',
    client_id: process.env.ETSY_KEYSTRING,
    refresh_token: t.refresh,
  });
  const res = await fetch(ETSY_TOKEN, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body });
  const tok = await res.json();
  if (!tok.access_token) return null;

  await redisSet('etsy:token', JSON.stringify({
    access: tok.access_token,
    refresh: tok.refresh_token || t.refresh,
    expires_at: Date.now() + (tok.expires_in || 3600) * 1000,
  }));
  return tok.access_token;
}

/* ================= 寄信 ================= */

export async function sendMail(receipt, fields, link) {
  const to = buyerEmail(receipt);
  if (!to) return { ok: false, error: 'no buyer email' };

  const subject = process.env.MAIL_SUBJECT || 'Your Christmas snow globe card is ready ❄';
  const html = `
  <div style="font-family:Georgia,serif;background:#0b1728;color:#fff4dc;padding:28px;border-radius:14px;max-width:520px;margin:auto">
    <p style="letter-spacing:.2em;font-size:11px;color:#e6c77f;margin:0 0 14px">HYGGEPAWNOOK</p>
    <h2 style="font-weight:500;margin:0 0 12px">Merry Christmas${fields.to ? ', ' + escapeHtml(fields.to) : ''}</h2>
    <p style="font-size:14px;line-height:1.6;color:#c9d6e6">Your personalized card is ready. Tap the button below — snow falls inside the glass globe, and you can play the music box.</p>
    <p style="text-align:center;margin:26px 0">
      <a href="${link}" style="background:#e5c77d;color:#231606;text-decoration:none;padding:13px 24px;border-radius:99px;font-weight:bold;font-family:Arial,sans-serif;font-size:14px">Open my card</a>
    </p>
    ${fields.msg ? `<p style="font-size:13px;color:#9fb0c6;border-top:1px solid #2b3b52;padding-top:14px">“${escapeHtml(fields.msg)}”${fields.from ? ' — ' + escapeHtml(fields.from) : ''}</p>` : ''}
    <p style="font-size:11px;color:#7d8da3;margin-top:18px">Keep this link — it is unique to your order #${receipt.receipt_id}.</p>
  </div>`;

  const res = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + process.env.RESEND_KEY, 'Content-Type': 'application/json' },
    body: JSON.stringify({ from: process.env.MAIL_FROM, to: [to], subject, html }),
  });
  if (!res.ok) return { ok: false, error: await res.text() };
  return { ok: true };
}

/* ================= 主流程 ================= */

export async function runOnce({ force = false } = {}) {
  const token = await getAccessToken();
  if (!token) return { ok: false, error: '尚未授權：請先開 /api/oauth/start' };

  const listingIds = String(process.env.LISTING_IDS || '').split(',').map((s) => Number(s.trim())).filter(Boolean);
  const maxAgeMin = Number(process.env.MAX_AGE_MIN || 120);
  const cardBase = process.env.CARD_BASE || `https://${process.env.VERCEL_PROJECT_PRODUCTION_URL || process.env.VERCEL_URL}/`;

  const r = await fetch(`${ETSY_API}/shops/${process.env.SHOP_ID}/receipts?limit=50&was_paid=true`, {
    headers: { 'x-api-key': process.env.ETSY_KEYSTRING, Authorization: 'Bearer ' + token },
  });
  if (!r.ok) return { ok: false, error: 'Etsy ' + r.status, detail: await r.text() };

  const data = await r.json();
  const results = [];

  for (const receipt of data.results || []) {
    const id = String(receipt.receipt_id);
    if (!shouldProcess(receipt, listingIds)) continue;
    if (!force && (await redisGet('done:' + id))) continue;

    const ageMin = (Date.now() / 1000 - (receipt.created_timestamp || 0)) / 60;
    if (!force && ageMin > maxAgeMin) {
      await redisSet('done:' + id, 'skipped-old', 60 * 60 * 24 * 30);
      continue;
    }

    const fields = pickFields(receiptAnswers(receipt));
    const link = buildCardLink(cardBase, fields);

    if (process.env.DRY_RUN === 'true') {
      results.push({ receipt: id, link, dryRun: true });
      await redisSet('done:' + id, 'dry-run', 60 * 60 * 24);
      continue;
    }

    const mail = await sendMail(receipt, fields, link);
    results.push({ receipt: id, email: buyerEmail(receipt), link, sent: mail.ok, error: mail.error });
    if (mail.ok) await redisSet('done:' + id, 'sent', 60 * 60 * 24 * 30);
  }

  return { ok: true, processed: results.length, results };
}

/* ================= 工具 ================= */

export function escapeHtml(s = '') {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

export function randomString(len) {
  const bytes = new Uint8Array(len);
  crypto.getRandomValues(bytes);
  return [...bytes].map((b) => ('0' + b.toString(16)).slice(-2)).join('');
}

export async function s256(v) {
  const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(v));
  return btoa(String.fromCharCode(...new Uint8Array(d))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

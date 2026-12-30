// lib/etsy.js —— 共用邏輯：解析訂單、組連結、Upstash 讀寫、Etsy API、寄信
// 只用 fetch，不裝任何套件，Vercel 與本機 node 都能跑。

import {
  createUploadToken as createBirthdayUploadToken,
  uploadLink as birthdayUploadLink,
} from './birthday.js';
import {
  createUploadToken as createTreeUploadToken,
  uploadLink as treeUploadLink,
} from './tree.js';
import {
  createUploadToken as createNewYearUploadToken,
  uploadLink as newYearUploadLink,
} from './newyear.js';
import {
  createUploadToken as createValentineUploadToken,
  uploadLink as valentineUploadLink,
} from './valentine.js';

const ETSY_API = 'https://openapi.etsy.com/v3/application';
const ETSY_TOKEN = 'https://api.etsy.com/v3/public/oauth/token';

/* ================= 客製欄位解析 ================= */

// 問題標題比對：順序有意義。先認 message / from，避免
// "Message to recipient" 被 'to' 誤判成收件人、"From (your name)" 被誤判。
const FIELD_PATTERNS = [
  ['msg', /\b(message|msg|greeting|wish|card text)\b|祝福|訊息|信息|留言/],
  ['from', /\b(from|sender|sign(?:ature)?|your name)\b|署名|送禮者|寄件人|你的名字/],
  ['to', /^\s*to\b|\b(recipient|receiver)\b|收件人|收禮人/],
];

function fieldForQuestion(question) {
  const q = String(question || '').toLowerCase();
  for (const [key, re] of FIELD_PATTERNS) if (re.test(q)) return key;
  return null;
}

export function pickFields(answers = []) {
  const out = { to: '', from: '', msg: '' };
  if (!Array.isArray(answers) || answers.length === 0) return out;

  const matched = { to: '', from: '', msg: '' };
  const unmatched = [];
  for (const a of answers) {
    const v = String(a.value ?? a.answer ?? '').trim();
    if (!v) continue;
    const key = fieldForQuestion(a.question || a.name || '');
    if (key && !matched[key]) matched[key] = v;
    else unmatched.push(v);
  }
  const matchedCount = Object.values(matched).filter(Boolean).length;
  if (matchedCount > 0) {
    // 標題認不出的答案，依 listing 欄位順序（To → Message → From）補空缺，不丟棄。
    for (const key of ['to', 'msg', 'from']) {
      if (!matched[key] && unmatched.length) matched[key] = unmatched.shift();
    }
    return matched;
  }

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

// Etsy Open API v3 官方規格（查核 2026-12-16）：
// 個人化答案在 receipt.transactions[].variations[]，不是 personalizations[]。
// 每筆 variation：formatted_name=賣家自訂問題標題、formatted_value=買家答案、
// question_id=個人化問題 ID（非個人化 variation 為 null）、
// property_id=54 為個人化（可能多筆）、mime_type 非 null 代表檔案上傳（formatted_value 是 URL）。
// 來源：https://www.etsy.com/openapi/generated/oas/3.0.0.json
//       https://developer.etsy.com/documentation/tutorials/personalization-migration/
export function receiptAnswers(receipt, { listingIds = [] } = {}) {
  const answers = [];
  const seen = new Set();
  const push = (a) => {
    const value = String(a.value ?? '').trim();
    if (!value) return;
    const key = `${a.question_id ?? ''}|${a.question}|${value}`;
    if (seen.has(key)) return;
    seen.add(key);
    answers.push({ ...a, value });
  };

  for (const t of receipt.transactions || []) {
    if (listingIds.length && !listingIds.includes(Number(t.listing_id))) continue;

    // 1) 正式位置：variations[] 裡的個人化答案。
    //    一般 variation（如 Size/Color）question_id 為 null 且 property_id 不是 54，必須排除。
    for (const v of t.variations || []) {
      const isPersonalization = v.question_id != null || Number(v.property_id) === 54;
      if (!isPersonalization) continue;
      if (v.mime_type) continue; // 檔案上傳，formatted_value 是檔案 URL，不是文字答案
      push({
        question: v.formatted_name ?? '',
        value: v.formatted_value ?? '',
        question_id: v.question_id ?? null,
        property_id: v.property_id ?? null,
      });
    }

    // 2) 相容 fallback：舊格式 personalizations[] / personalization[]（官方規格已無此欄位）。
    for (const key of ['personalizations', 'personalization']) {
      const list = t[key];
      if (!Array.isArray(list)) continue;
      for (const p of list) {
        push({
          question: p.question ?? p.personalization_question ?? p.formatted_name ?? '',
          value: p.value ?? p.answer ?? p.personalization_value ?? p.formatted_value ?? '',
          question_id: p.question_id ?? null,
        });
      }
    }
  }

  // 3) 最後 fallback：買家沒填個人化欄位、但用了 Etsy gift message 時，至少帶入祝福與署名。
  if (answers.length === 0) {
    if (receipt.gift_message) push({ question: 'Your message', value: receipt.gift_message });
    if (receipt.gift_sender) push({ question: 'From', value: receipt.gift_sender });
  }
  return answers;
}

export function shouldProcess(receipt, listingIds = []) {
  if (!(receipt.is_paid ?? receipt.was_paid ?? false)) return false;
  if (receipt.is_canceled ?? false) return false;
  // 官方 ShopReceipt.status：paid / completed / open / payment processing / canceled /
  // fully refunded / partially refunded（無 is_canceled 欄位）。
  if (['canceled', 'fully refunded'].includes(String(receipt.status || '').toLowerCase())) return false;
  if (listingIds.length === 0) return true;
  return (receipt.transactions || []).some((t) => listingIds.includes(Number(t.listing_id)));
}

// 官方規格：buyer_email 未經 Etsy 逐案核准存取權時為 null。
// transactions_r scope 本身不保證拿得到；email_r 是讀「授權使用者自己的 profile」，
// 不是買家 email，不要為了買家 email 加 email_r。
export const buyerEmail = (r) => String(r.buyer_email || '').trim();

/* ================= listing 分流（雪花球 / 生日 / 聖誕樹 / 新年） ================= */

const parseIds = (v) => String(v || '').split(',').map((x) => Number(x.trim())).filter(Boolean);

function parseStyles(value, allowed) {
  const styles = {};
  for (const part of String(value || '').split(',')) {
    const [id, style] = part.split(':').map((x) => (x || '').trim());
    if (Number(id) && allowed.includes(style)) styles[Number(id)] = style;
  }
  return styles;
}

// LISTING_IDS = 聖誕雪花球（既有，行為不變）；
// BIRTHDAY_LISTING_IDS = 生日蛋糕卡；CHRISTMAS_TREE_LISTING_IDS = 聖誕粒子樹卡；
// NEWYEAR_LISTING_IDS = 新年卡（4650009900，2026-12-28 上架）；
// VALENTINE_LISTING_IDS = 情人節卡（上架後才有 ID，未設定時該路分流不觸發）。
export function listingConfig(env = process.env) {
  const christmasIds = parseIds(env.LISTING_IDS);
  const birthdayIds = parseIds(env.BIRTHDAY_LISTING_IDS);
  const treeIds = parseIds(env.CHRISTMAS_TREE_LISTING_IDS);
  const newYearIds = parseIds(env.NEWYEAR_LISTING_IDS);
  const valentineIds = parseIds(env.VALENTINE_LISTING_IDS);
  // 可選：BIRTHDAY_LISTING_STYLES="111:pink,222:navy"、
  // CHRISTMAS_TREE_LISTING_STYLES="333:classic,444:snow"、
  // VALENTINE_LISTING_STYLES="555:rose,666:blush"，依買的款式預選色系，
  // 買家在上傳頁仍可改。
  const birthdayStyles = parseStyles(env.BIRTHDAY_LISTING_STYLES, ['pink', 'navy']);
  const treeStyles = parseStyles(env.CHRISTMAS_TREE_LISTING_STYLES, ['classic', 'pink', 'navy', 'snow']);
  const valentineStyles = parseStyles(env.VALENTINE_LISTING_STYLES, ['rose', 'blush']);
  return {
    christmasIds,
    birthdayIds,
    treeIds,
    newYearIds,
    valentineIds,
    birthdayStyles,
    treeStyles,
    valentineStyles,
    styles: birthdayStyles, // 相容舊欄位名（生日款式）
    allIds: [...new Set([...christmasIds, ...birthdayIds, ...treeIds, ...newYearIds, ...valentineIds])],
  };
}

// 一張 receipt 可能同時買雪花球、生日卡、聖誕樹卡、新年卡與情人節卡，全部都要交付。
export function receiptKinds(receipt, { christmasIds = [], birthdayIds = [], treeIds = [], newYearIds = [], valentineIds = [] } = {}) {
  const bought = (receipt.transactions || []).map((t) => Number(t.listing_id));
  const kinds = [];
  if (christmasIds.length === 0 && birthdayIds.length === 0 && treeIds.length === 0 && newYearIds.length === 0 && valentineIds.length === 0) return ['christmas'];
  if (bought.some((id) => christmasIds.includes(id))) kinds.push('christmas');
  if (bought.some((id) => birthdayIds.includes(id))) kinds.push('birthday');
  if (bought.some((id) => treeIds.includes(id))) kinds.push('christmas-tree');
  if (bought.some((id) => newYearIds.includes(id))) kinds.push('new-year');
  if (bought.some((id) => valentineIds.includes(id))) kinds.push('valentine');
  return kinds;
}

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

export async function redisDel(key) {
  await fetch(`${redisUrl()}/del/${encodeURIComponent(key)}`, {
    headers: { Authorization: `Bearer ${process.env.UPSTASH_REDIS_REST_TOKEN}` },
  });
}

// 列出待手動交付的訂單（無 buyer_email 時存的專屬連結），供 /api/pending 讀取。
export async function listPending() {
  const r = await fetch(`${redisUrl()}/scan/0/match/${encodeURIComponent('pending:*')}/count/100`, {
    headers: { Authorization: `Bearer ${process.env.UPSTASH_REDIS_REST_TOKEN}` },
  });
  const j = await r.json();
  const keys = Array.isArray(j.result) ? (j.result[1] || []) : [];
  const out = [];
  for (const key of keys) {
    const raw = await redisGet(key);
    if (!raw) continue;
    try { out.push(typeof raw === 'string' ? JSON.parse(raw) : raw); } catch { /* 略過損壞紀錄 */ }
  }
  return out.sort((a, b) => String(a.created_at).localeCompare(String(b.created_at)));
}

// 買家完成生日/聖誕樹卡上傳後，把收禮人連結合併進 pending:{receipt_id}：
// 保留同一張單其他卡種的交付紀錄（雪花球連結、另一張卡的上傳/完成連結），
// 只取代同 kind 的舊紀錄。link 欄位指向最新完成的卡。
export async function recordReadyDelivery({ receiptId, kind, link, fields = {}, ttlSec }) {
  const key = 'pending:' + receiptId;
  let existing = null;
  try {
    const raw = await redisGet(key);
    existing = raw ? (typeof raw === 'string' ? JSON.parse(raw) : raw) : null;
  } catch { existing = null; }
  const deliveries = (existing?.deliveries || []).filter((d) => d.kind !== kind);
  deliveries.push({ kind, link });
  await redisSet(key, JSON.stringify({
    receipt: String(receiptId),
    link,
    deliveries,
    fields: { ...(existing?.fields || {}), ...fields },
    reason: kind,
    created_at: existing?.created_at || new Date().toISOString(),
    updated_at: new Date().toISOString(),
  }), ttlSec);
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

export const mailConfigured = () => !!(process.env.RESEND_KEY && process.env.MAIL_FROM);

async function resend({ to, subject, html, text }) {
  const res = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + process.env.RESEND_KEY, 'Content-Type': 'application/json' },
    body: JSON.stringify({ from: process.env.MAIL_FROM, to: [to], subject, html, text }),
  });
  if (!res.ok) return { ok: false, error: await res.text() };
  return { ok: true };
}

// 只有 Etsy 已核准 buyer_email 存取、且 receipt 真的有值時才會寄給買家。
export async function sendMail(receipt, fields, link, deliveries = null) {
  const to = buyerEmail(receipt);
  if (!to) return { ok: false, error: 'no buyer email' };
  if (!mailConfigured()) return { ok: false, error: 'mail not configured' };

  const list = deliveries || [{ kind: 'christmas', link }];
  if (list.some((d) => d.kind !== 'christmas')) {
    const lines = ['Thank you for your order from HyggePawNook!', ''];
    for (const d of list) {
      if (d.kind === 'birthday') {
        lines.push('Your personalised birthday cake card: open this private link to add your photos and voice blessing, and we will create the finished card link for you:', d.link, '(This upload link works once and expires in 7 days.)', '');
      } else if (d.kind === 'christmas-tree') {
        lines.push('Your personalised Christmas tree card: open this private link to add your photos and voice blessings, and we will create the finished card link for you:', d.link, '(This upload link works once and expires in 7 days.)', '');
      } else if (d.kind === 'new-year') {
        lines.push('Your personalised New Year card: open this private link to fill in the names and your message, and we will create the finished card link for you:', d.link, '(This upload link works once and expires in 7 days.)', '');
      } else if (d.kind === 'valentine') {
        lines.push('Your personalised Valentine\'s card: open this private link to add your photos and a voice message, and we will create the finished card link for you:', d.link, '(This upload link works once and expires in 7 days.)', '');
      } else {
        lines.push('Your personalised Christmas snow globe card is ready:', d.link, '');
      }
    }
    lines.push(`Order #${receipt.receipt_id}`);
    const hasBirthday = list.some((d) => d.kind === 'birthday');
    const hasTree = list.some((d) => d.kind === 'christmas-tree');
    const hasNewYear = list.some((d) => d.kind === 'new-year');
    const hasValentine = list.some((d) => d.kind === 'valentine');
    const subject = `Your HyggePawNook card order ${hasTree ? '🎄' : ''}${hasBirthday ? '🎂' : ''}${hasNewYear ? '🎆' : ''}${hasValentine ? '💌' : ''}`;
    return resend({ to, subject, text: lines.join('\n') });
  }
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
  return resend({ to, subject, html });
}

// 替代交付（預設路徑）：拿不到 buyer_email 時，把專屬連結寄給賣家自己，
// 賣家再貼進 Etsy Messages 給買家。Open API v3 沒有傳送 Etsy Messages 的 endpoint，
// 所以這一步無法全自動；連結同時存進 Redis pending:{receipt_id}，可用 /api/pending 查。
export async function sendSellerNotice(receipt, fields, link, deliveries = null) {
  const to = String(process.env.SELLER_NOTIFY_EMAIL || '').trim();
  if (!to) return { ok: false, error: 'no seller notify email' };
  if (!mailConfigured()) return { ok: false, error: 'mail not configured' };
  const list = deliveries || [{ kind: 'christmas', link }];
  const paste = ['Thank you for your order!'];
  for (const d of list) {
    if (d.kind === 'birthday') {
      paste.push('', 'Your personalised birthday cake card is ready to make: open this private link to add up to 12 photos and a voice blessing, then you will get the finished card link to send:', d.link, '(The link works once and expires in 7 days.)');
    } else if (d.kind === 'christmas-tree') {
      paste.push('', 'Your personalised Christmas tree card is ready to make: open this private link to add up to 20 photos and voice blessings, then you will get the finished card link to send:', d.link, '(The link works once and expires in 7 days.)');
    } else if (d.kind === 'new-year') {
      paste.push('', 'Your personalised New Year card is ready to make: open this private link to fill in the names and your New Year message, then you will get the finished card link to send:', d.link, '(The link works once and expires in 7 days.)');
    } else if (d.kind === 'valentine') {
      paste.push('', 'Your personalised Valentine\'s card is ready to make: open this private link to add up to 12 photos and a voice message, then you will get the finished card link to send:', d.link, '(The link works once and expires in 7 days.)');
    } else {
      paste.push('', 'Your personalized Christmas snow globe card is ready:', d.link, 'Tap the cover to open it, and tap the snow globe to shake the snow. Merry Christmas!');
    }
  }
  const text = [
    `Etsy 訂單 #${receipt.receipt_id} 的專屬賀卡連結已產生（API 未提供 buyer_email）。`,
    '',
    '請把下面這段貼到 Etsy Messages 傳給買家：',
    '',
    ...paste,
    '',
    `To: ${fields.to || '(未填)'} / From: ${fields.from || '(未填)'} / Message: ${fields.msg || '(未填)'}`,
  ].join('\n');
  return resend({ to, subject: `[HyggePawNook] 訂單 #${receipt.receipt_id} 待交付：請貼連結到 Etsy Messages`, text });
}

// 買家完成生日卡上傳後通知賣家：附收禮人連結與可直接貼給買家的英文訊息。
export async function sendBirthdayReadyNotice({ receiptId, fields, link }) {
  const to = String(process.env.SELLER_NOTIFY_EMAIL || '').trim();
  if (!to) return { ok: false, error: 'no seller notify email' };
  if (!mailConfigured()) return { ok: false, error: 'mail not configured' };
  const text = [
    `生日卡已完成（訂單 #${receiptId || '手動單'}），收禮人連結：`,
    link,
    '',
    '買家在上傳完成頁也會看到這個連結；如需再傳一次，可貼下面這段：',
    '',
    'Your personalised birthday cake card is ready to send:',
    link,
    'They can blow out the candles, tap the photo bubbles and play your voice blessing. Happy birthday!',
    '',
    `To: ${fields.to || '(未填)'} / From: ${fields.from || '(未填)'} / Message: ${fields.msg || '(未填)'} / Style: ${fields.style || ''}`,
  ].join('\n');
  return resend({ to, subject: `[HyggePawNook] 生日卡完成：訂單 #${receiptId || '手動單'}`, text });
}

// 買家完成聖誕樹卡上傳後通知賣家：附收禮人連結與可直接貼給買家的英文訊息。
export async function sendChristmasTreeReadyNotice({ receiptId, fields, link }) {
  const to = String(process.env.SELLER_NOTIFY_EMAIL || '').trim();
  if (!to) return { ok: false, error: 'no seller notify email' };
  if (!mailConfigured()) return { ok: false, error: 'mail not configured' };
  const text = [
    `聖誕樹卡已完成（訂單 #${receiptId || '手動單'}），收禮人連結：`,
    link,
    '',
    '買家在上傳完成頁也會看到這個連結；如需再傳一次，可貼下面這段：',
    '',
    'Your personalised Christmas tree card is ready to send:',
    link,
    'They can light the tree, tap the photo ornaments and play your voice blessings. Merry Christmas!',
    '',
    `To: ${fields.to || '(未填)'} / From: ${fields.from || '(未填)'} / Message: ${fields.msg || '(未填)'} / Style: ${fields.style || ''} / Child: ${fields.childName || '(未填)'}`,
  ].join('\n');
  return resend({ to, subject: `[HyggePawNook] 聖誕樹卡完成：訂單 #${receiptId || '手動單'}`, text });
}

// 買家完成新年卡填寫後通知賣家：附收禮人連結與可直接貼給買家的英文訊息。
export async function sendNewYearReadyNotice({ receiptId, fields, link }) {
  const to = String(process.env.SELLER_NOTIFY_EMAIL || '').trim();
  if (!to) return { ok: false, error: 'no seller notify email' };
  if (!mailConfigured()) return { ok: false, error: 'mail not configured' };
  const text = [
    `新年卡已完成（訂單 #${receiptId || '手動單'}），收禮人連結：`,
    link,
    '',
    '買家在完成頁也會看到這個連結；如需再傳一次，可貼下面這段：',
    '',
    'Your personalised New Year card is ready to send:',
    link,
    'They tap the cover to open your message, with fireworks and a countdown to 2027. Happy New Year!',
    '',
    `To: ${fields.to || '(未填)'} / From: ${fields.from || '(未填)'} / Message: ${fields.msg || '(未填)'}`,
  ].join('\n');
  return resend({ to, subject: `[HyggePawNook] 新年卡完成：訂單 #${receiptId || '手動單'}`, text });
}

// 買家完成情人節卡上傳後通知賣家：附收禮人連結與可直接貼給買家的英文訊息。
export async function sendValentineReadyNotice({ receiptId, fields, link }) {
  const to = String(process.env.SELLER_NOTIFY_EMAIL || '').trim();
  if (!to) return { ok: false, error: 'no seller notify email' };
  if (!mailConfigured()) return { ok: false, error: 'mail not configured' };
  const text = [
    `情人節卡已完成（訂單 #${receiptId || '手動單'}），收禮人連結：`,
    link,
    '',
    '買家在上傳完成頁也會看到這個連結；如需再傳一次，可貼下面這段：',
    '',
    'Your personalised Valentine\'s card is ready to send:',
    link,
    'They tap the cover to open your love letter, tap the photo hearts and play your voice message. Happy Valentine\'s Day!',
    '',
    `To: ${fields.to || '(未填)'} / From: ${fields.from || '(未填)'} / Message: ${fields.msg || '(未填)'} / Style: ${fields.style || ''}`,
  ].join('\n');
  return resend({ to, subject: `[HyggePawNook] 情人節卡完成：訂單 #${receiptId || '手動單'}`, text });
}

/* ================= 主流程 ================= */

export async function runOnce({ force = false } = {}) {
  const token = await getAccessToken();
  if (!token) return { ok: false, error: '尚未授權：請先開 /api/oauth/start' };

  const { christmasIds, birthdayIds, treeIds, newYearIds, valentineIds, birthdayStyles, treeStyles, valentineStyles, allIds: listingIds } = listingConfig();
  const maxAgeMin = Number(process.env.MAX_AGE_MIN || 120);
  const cardBase = process.env.CARD_BASE || `https://${process.env.VERCEL_PROJECT_PRODUCTION_URL || process.env.VERCEL_URL}/`;

  // 官方要求 x-api-key 格式為 "keystring:shared_secret"（OAuth 的 client_id 只用 keystring）。
  const apiKey = process.env.ETSY_SHARED_SECRET
    ? `${process.env.ETSY_KEYSTRING}:${process.env.ETSY_SHARED_SECRET}`
    : process.env.ETSY_KEYSTRING;
  const r = await fetch(`${ETSY_API}/shops/${process.env.SHOP_ID}/receipts?limit=50&was_paid=true&was_canceled=false`, {
    headers: { 'x-api-key': apiKey, Authorization: 'Bearer ' + token },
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

    const fields = pickFields(receiptAnswers(receipt, { listingIds }));
    const kinds = receiptKinds(receipt, { christmasIds, birthdayIds, treeIds, newYearIds, valentineIds });

    if (process.env.DRY_RUN === 'true') {
      // dry-run 只回報分流結果，不產生上傳 token、不寄信。
      const link = kinds.includes('christmas') ? buildCardLink(cardBase, fields) : null;
      results.push({ receipt: id, link, kinds, dryRun: true, hasBuyerEmail: !!buyerEmail(receipt) });
      await redisSet('done:' + id, 'dry-run', 60 * 60 * 24);
      continue;
    }

    // 依 listing 分流組交付連結：雪花球=專屬連結（不變）；生日/聖誕樹/新年/情人節=一次性上傳連結。
    // 通知寄失敗重跑時沿用 pending 裡已產生的上傳連結，不重複發 token 讓舊連結失效。
    // 上傳連結快取 key：生日 upload-link:{id}、聖誕樹 tree:upload-link:{id}、
    // 新年 newyear:upload-link:{id}、情人節 valentine:upload-link:{id}
    // （與各 lib completeUpload 清除的 key 一致），互不衝突。
    const deliveries = [];
    for (const kind of kinds) {
      if (kind === 'christmas') {
        deliveries.push({ kind, link: buildCardLink(cardBase, fields) });
        continue;
      }
      if (kind === 'new-year') {
        // 新年卡沒有款式，createUploadToken 只吃 receiptId + fields（To/From/Message 預填）。
        const linkKey = 'newyear:upload-link:' + id;
        const existingRaw = await redisGet('pending:' + id);
        const existing = existingRaw ? JSON.parse(existingRaw) : null;
        const existingUpload = (await redisGet(linkKey))
          || (existing?.deliveries || []).find((d) => d.kind === kind)?.link;
        if (existingUpload) {
          deliveries.push({ kind, link: existingUpload });
          continue;
        }
        const { token } = await createNewYearUploadToken({ receiptId: id, fields });
        const link2 = newYearUploadLink(cardBase, token);
        await redisSet(linkKey, link2, 7 * 24 * 3600);
        deliveries.push({ kind, link: link2 });
        continue;
      }
      if (kind === 'valentine') {
        // 情人節卡比照生日/樹卡：一次性上傳連結，可依 listing 預選色系（rose/blush）。
        const linkKey = 'valentine:upload-link:' + id;
        const existingRaw = await redisGet('pending:' + id);
        const existing = existingRaw ? JSON.parse(existingRaw) : null;
        const existingUpload = (await redisGet(linkKey))
          || (existing?.deliveries || []).find((d) => d.kind === kind)?.link;
        if (existingUpload) {
          deliveries.push({ kind, link: existingUpload });
          continue;
        }
        const bought = (receipt.transactions || []).map((t) => Number(t.listing_id))
          .find((x) => valentineIds.includes(x));
        const { token } = await createValentineUploadToken({
          receiptId: id, fields, style: valentineStyles[bought] || 'rose',
        });
        const link2 = valentineUploadLink(cardBase, token);
        await redisSet(linkKey, link2, 7 * 24 * 3600);
        deliveries.push({ kind, link: link2 });
        continue;
      }
      const isTree = kind === 'christmas-tree';
      const linkKey = (isTree ? 'tree:upload-link:' : 'upload-link:') + id;
      const existingRaw = await redisGet('pending:' + id);
      const existing = existingRaw ? JSON.parse(existingRaw) : null;
      const existingUpload = (await redisGet(linkKey))
        || (existing?.deliveries || []).find((d) => d.kind === kind)?.link;
      if (existingUpload) {
        deliveries.push({ kind, link: existingUpload });
        continue;
      }
      const bought = (receipt.transactions || []).map((t) => Number(t.listing_id))
        .find((x) => (isTree ? treeIds : birthdayIds).includes(x));
      const createToken = isTree ? createTreeUploadToken : createBirthdayUploadToken;
      const makeUploadLink = isTree ? treeUploadLink : birthdayUploadLink;
      const style = isTree ? (treeStyles[bought] || 'classic') : (birthdayStyles[bought] || 'pink');
      const { token } = await createToken({ receiptId: id, fields, style });
      const link2 = makeUploadLink(cardBase, token);
      await redisSet(linkKey, link2, 7 * 24 * 3600);
      deliveries.push({ kind, link: link2 });
    }
    const link = deliveries[0]?.link;

    // 路徑 A：Etsy 已核准 buyer_email 且寄信設定齊全 → 直接寄買家。
    if (buyerEmail(receipt) && mailConfigured()) {
      const mail = await sendMail(receipt, fields, link, deliveries);
      results.push({ receipt: id, delivery: 'buyer-email', sent: mail.ok, error: mail.error });
      if (mail.ok) await redisSet('done:' + id, 'sent', 60 * 60 * 24 * 30);
      continue;
    }

    // 路徑 B（預設）：無 buyer_email 或寄信未設定 → 存 pending + 通知賣家手動貼 Etsy Messages。
    // 不標記 sent，避免假裝已交付；賣家交付後可用 /api/pending?done=<receipt_id> 清掉。
    await redisSet('pending:' + id, JSON.stringify({
      receipt: id, link, deliveries, fields, reason: buyerEmail(receipt) ? 'mail-not-configured' : 'no-buyer-email',
      created_at: new Date().toISOString(),
    }), 60 * 60 * 24 * 90);
    const notice = await sendSellerNotice(receipt, fields, link, deliveries);
    results.push({
      receipt: id,
      delivery: notice.ok ? 'seller-notice' : 'manual-pending',
      sent: false,
      error: notice.ok ? undefined : notice.error,
    });
    // 通知成功或根本沒設通知信箱時標記完成，避免每 5 分鐘重複通知；
    // 通知設定了卻寄失敗（暫時性錯誤）則不標記，下一輪重試。
    if (notice.ok || !process.env.SELLER_NOTIFY_EMAIL || !mailConfigured()) {
      await redisSet('done:' + id, 'manual-delivery', 60 * 60 * 24 * 30);
    }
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

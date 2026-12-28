// 本機驗證（新年卡正式版，合併部署版：/api/newyear-* + newyear: key 前綴）：純假資料，不碰真 API、不寄真信。
// fetch 完全替換；未預期 URL 直接 throw。新年卡只有文字（To/From/Message），無照片/錄音/檔案上傳。
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

process.env.UPSTASH_REDIS_REST_URL = 'https://redis.test';
process.env.UPSTASH_REDIS_REST_TOKEN = 'tok';
process.env.CARD_BASE = 'https://card.example.com/';
process.env.RESEND_KEY = 'resend-test';
process.env.MAIL_FROM = 'HyggePawNook <hello@example.com>';
process.env.SELLER_NOTIFY_EMAIL = 'seller@example.com';
process.env.CRON_SECRET = 's3cret';

const store = new Map();   // key -> string
const calls = [];

function redisCommand(args) {
  const [cmd, ...rest] = args.map(String);
  switch (cmd.toUpperCase()) {
    case 'GET': return store.get(rest[0]) ?? null;
    case 'SET': {
      const [key, value, ...opts] = rest;
      if (opts.includes('NX') && store.has(key)) return null;
      store.set(key, value);
      return 'OK';
    }
    case 'DEL': {
      let n = 0;
      for (const k of rest) { if (store.delete(k)) n++; }
      return n;
    }
    default: throw new Error('mock redis: unhandled ' + cmd);
  }
}

globalThis.fetch = async (url, init = {}) => {
  const u = String(url);
  calls.push({ url: u, method: init.method || 'GET', headers: init.headers || {}, body: init.body });
  if (u.startsWith('https://redis.test')) {
    if ((init.method || 'GET') === 'POST') {
      return new Response(JSON.stringify({ result: redisCommand(JSON.parse(init.body)) }));
    }
    const m = new URL(u).pathname.split('/').filter(Boolean).map(decodeURIComponent);
    if (m[0] === 'get') return new Response(JSON.stringify({ result: store.get(m[1]) ?? null }));
    if (m[0] === 'set') { store.set(m[1], m[2]); return new Response('{"result":"OK"}'); }
    if (m[0] === 'del') { store.delete(m[1]); return new Response('{"result":1}'); }
  }
  if (u.includes('resend.com')) return new Response('{"id":"m"}', { status: 200 });
  throw new Error('unexpected external call in local test: ' + u);
};

const newyear = await import('./lib/newyear.js');
const reset = () => { store.clear(); calls.length = 0; };
const resendCalls = () => calls.filter((c) => c.url.includes('resend.com'));
const mkRes = () => {
  const o = { code: 200, body: null, headers: {} };
  o.status = (c) => { o.code = c; return o; };
  o.json = (b) => { o.body = b; return o; };
  o.setHeader = (k, v) => { o.headers[k] = v; };
  return o;
};

// --- 1. token 建立 / 驗證 / 預填 / 過期 / 命名空間隔離 ---
{
  reset();
  const { token } = await newyear.createUploadToken({
    receiptId: '9101', fields: { to: 'Emma', from: 'Amy', msg: 'Happy New Year!' },
  });
  assert.match(token, /^[a-f0-9]{48}$/);
  // Redis 裡只有雜湊，沒有 token 明文
  assert.equal([...store.keys()].some((k) => k.includes(token)), false);
  const v = await newyear.validateUploadToken(token);
  assert.deepEqual(v.prefill, { to: 'Emma', from: 'Amy', msg: 'Happy New Year!' });
  assert.deepEqual(v.limits, { maxTo: 36, maxFrom: 36, maxMsg: 180 });
  await assert.rejects(() => newyear.validateUploadToken('deadbeef'), /invalid-link/);
  await assert.rejects(() => newyear.validateUploadToken(''), /invalid-link/);
  // 新年卡 key 全部在 newyear: 命名空間，不佔生日/樹卡的命名空間
  assert.equal([...store.keys()].some((k) => k.startsWith('card:')), false);
  assert.equal([...store.keys()].some((k) => k.startsWith('upload:')), false);
  assert.equal([...store.keys()].some((k) => k.startsWith('tree:')), false);
  assert.equal([...store.keys()].some((k) => k.startsWith('newyear:upload:')), true);
  // 模擬過期
  const key = [...store.keys()].find((k) => k.startsWith('newyear:upload:'));
  const rec = JSON.parse(store.get(key));
  rec.expires_at = Date.now() - 1000;
  store.set(key, JSON.stringify(rec));
  await assert.rejects(() => newyear.validateUploadToken(token), /invalid-link/);
  console.log('ok 1 token 建立/驗證/過期/命名空間');
}

// --- 2. 輸入驗證：必填、截斷、控制字元 ---
{
  assert.throws(() => newyear.validateCardInput({ to: '  ' }), /missing-to/);
  assert.throws(() => newyear.validateCardInput({}), /missing-to/);
  const c = newyear.validateCardInput({ to: 'A'.repeat(50), from: 'B'.repeat(50), msg: 'C'.repeat(300) });
  assert.equal(c.to.length, 36);
  assert.equal(c.from.length, 36);
  assert.equal(c.msg.length, 180);
  const c2 = newyear.validateCardInput({ to: 'Em\x00ma', from: '', msg: '' });
  assert.equal(c2.to, 'Em ma');
  console.log('ok 2 輸入驗證');
}

// --- 3. 完整流程（走 API handler）：發 token → 驗證預填 → 完成 → 讀卡 → token 重用被擋 ---
{
  reset();
  const { default: uploadToken } = await import('./lib/handlers/newyear-upload-token.js');
  const { default: uploadCheck } = await import('./lib/handlers/newyear-upload.js');
  const { default: uploadComplete } = await import('./lib/handlers/newyear-upload-complete.js');
  const { default: cardHandler } = await import('./lib/handlers/newyear-card.js');

  // 無密鑰 → 401
  let res = mkRes();
  await uploadToken({ method: 'POST', headers: {}, body: { receipt_id: '9103' } }, res);
  assert.equal(res.code, 401);

  // 有密鑰 → 一次性填寫連結
  res = mkRes();
  await uploadToken({
    method: 'POST', headers: { 'x-cron-secret': 's3cret' },
    body: { receipt_id: '9103', to: 'Emma', from: 'Amy', msg: 'Hi' },
  }, res);
  assert.equal(res.code, 200);
  assert.match(res.body.uploadUrl, /^https:\/\/card\.example\.com\/new-year\/upload\?token=[a-f0-9]{48}$/);
  const token = new URL(res.body.uploadUrl).searchParams.get('token');

  // 上傳頁開啟驗證 → 預填
  res = mkRes();
  await uploadCheck({ method: 'GET', query: { token }, headers: {} }, res);
  assert.equal(res.code, 200);
  assert.deepEqual(res.body.prefill, { to: 'Emma', from: 'Amy', msg: 'Hi' });

  // 亂填 token 完成 → 410
  res = mkRes();
  await uploadComplete({ method: 'POST', headers: {}, body: { token: 'f'.repeat(48), to: 'Emma' } }, res);
  assert.equal(res.code, 410);

  // 缺 To → 400 missing-to
  res = mkRes();
  await uploadComplete({ method: 'POST', headers: {}, body: { token, to: ' ', from: 'Amy', msg: 'x' } }, res);
  assert.equal(res.code, 400);
  assert.equal(res.body.error, 'missing-to');

  // 正常完成
  res = mkRes();
  await uploadComplete({
    method: 'POST', headers: {},
    body: { token, to: 'Emma', from: 'Amy', msg: 'May 2027 bring you joy. Happy New Year!' },
  }, res);
  assert.equal(res.code, 200);
  assert.match(res.body.cardUrl, /^https:\/\/card\.example\.com\/new-year\/\?id=[a-f0-9]{32}$/);
  assert.equal(res.body.sellerNotified, true);
  const id = new URL(res.body.cardUrl).searchParams.get('id');

  // 卡片存 newyear: 命名空間；pending 合併紀錄 + 賣家通知含收禮人連結
  assert.equal([...store.keys()].some((k) => k.startsWith('newyear:card:')), true);
  const pending = JSON.parse(store.get('pending:9103'));
  assert.equal(pending.link, res.body.cardUrl);
  assert.deepEqual(pending.deliveries, [{ kind: 'new-year-card-ready', link: res.body.cardUrl }]);
  const notice = JSON.parse(resendCalls().at(-1).body);
  assert.match(notice.text, /new-year\/\?id=/);
  assert.match(notice.subject, /新年卡完成/);

  // 收禮人讀卡：只回公開欄位，不洩漏 receipt_id
  res = mkRes();
  await cardHandler({ method: 'GET', query: { id }, headers: {} }, res);
  assert.equal(res.code, 200);
  assert.equal(res.body.card.to, 'Emma');
  assert.equal(res.body.card.from, 'Amy');
  assert.equal(res.body.card.msg, 'May 2027 bring you joy. Happy New Year!');
  assert.equal('receipt_id' in res.body.card, false);
  assert.deepEqual(Object.keys(res.body.card).sort(), ['created_at', 'expires_at', 'from', 'msg', 'to']);

  // 不存在 / 亂填 id → 404 通用錯誤
  res = mkRes();
  await cardHandler({ method: 'GET', query: { id: 'f'.repeat(32) }, headers: {} }, res);
  assert.equal(res.code, 404);
  res = mkRes();
  await cardHandler({ method: 'GET', query: { id: '../etc' }, headers: {} }, res);
  assert.equal(res.code, 404);

  // token 用後失效：再完成一次被擋
  res = mkRes();
  await uploadComplete({ method: 'POST', headers: {}, body: { token, to: 'Emma', from: 'Amy', msg: 'again' } }, res);
  assert.equal(res.code, 410);
  console.log('ok 3 發token→預填→完成→讀卡→token 一次性');
}

// --- 4. 靜態頁面與 vercel.json：收禮人無編輯欄、上傳頁接 token、路由齊全 ---
{
  const recipient = readFileSync(new URL('./new-year/index.html', import.meta.url), 'utf8');
  assert.equal(recipient.includes('<form'), false);
  assert.equal(recipient.includes('<input'), false);
  assert.equal(recipient.includes('<textarea'), false);
  assert.match(recipient, /\/api\/newyear-card\?id=/);
  assert.match(recipient, /cover\.webp/);
  assert.match(recipient, /Countdown to 2027/);
  assert.equal(recipient.includes('/api/tree-card'), false);
  assert.equal(recipient.includes('/api/card?'), false);

  const upload = readFileSync(new URL('./new-year/upload/index.html', import.meta.url), 'utf8');
  assert.match(upload, /\/api\/newyear-upload\?token=/);
  assert.match(upload, /\/api\/newyear-upload-complete/);
  assert.match(upload, /maxlength="180"/);
  assert.equal(upload.includes('type="file"'), false);

  const vercel = JSON.parse(readFileSync(new URL('./vercel.json', import.meta.url), 'utf8'));
  const rewriteMap = Object.fromEntries(vercel.rewrites.map((r) => [r.source, r.destination]));
  assert.equal(rewriteMap['/api/newyear-card'], '/api/newyear-api?action=card');
  assert.equal(rewriteMap['/api/newyear-upload'], '/api/newyear-api?action=upload');
  assert.equal(rewriteMap['/api/newyear-upload-complete'], '/api/newyear-api?action=upload-complete');
  assert.equal(rewriteMap['/api/newyear-upload-token'], '/api/newyear-api?action=upload-token');
  // 既有路由不能被弄壞
  assert.equal(rewriteMap['/api/card'], '/api/birthday-api?action=card');
  assert.equal(rewriteMap['/api/tree-card'], '/api/tree-api?action=card');
  const headerSources = vercel.headers.map((h) => h.source);
  for (const s of ['/new-year', '/new-year/upload', '/new-year/(.*)']) assert.ok(headerSources.includes(s), s);
  console.log('ok 4 靜態頁面與路由檢查');
}

console.log('\n新年卡本地測試全部通過（假資料，未連真實帳號、未寄真信）');

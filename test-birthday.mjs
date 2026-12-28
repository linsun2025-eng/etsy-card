// 本機驗證（生日卡正式版）：純假資料，不碰真 API、不寄真信、不上傳真檔案。
// fetch 完全替換；未預期 URL 直接 throw。
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

process.env.UPSTASH_REDIS_REST_URL = 'https://redis.test';
process.env.UPSTASH_REDIS_REST_TOKEN = 'tok';
process.env.ETSY_KEYSTRING = 'KEY';
process.env.ETSY_SHARED_SECRET = 'SECRET';
process.env.SHOP_ID = '555';
process.env.LISTING_IDS = '1234';                 // 聖誕雪花球
process.env.BIRTHDAY_LISTING_IDS = '5678,5679';   // 生日粉金 / 深藍金（假 ID）
process.env.BIRTHDAY_LISTING_STYLES = '5678:pink,5679:navy';
delete process.env.CHRISTMAS_TREE_LISTING_IDS;
delete process.env.CHRISTMAS_TREE_LISTING_STYLES;
process.env.CARD_BASE = 'https://card.example.com/';
process.env.MAX_AGE_MIN = '120';
process.env.DRY_RUN = 'false';
process.env.RESEND_KEY = 'resend-test';
process.env.MAIL_FROM = 'HyggePawNook <hello@example.com>';
process.env.SELLER_NOTIFY_EMAIL = 'seller@example.com';
process.env.BLOB_READ_WRITE_TOKEN = 'blob-test-token';
process.env.CRON_SECRET = 's3cret';

const store = new Map();   // key -> string
const sets = new Map();    // key -> Set<string>
const calls = [];
let receiptsFixture = [];
const now = () => Math.floor(Date.now() / 1000);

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
      for (const k of rest) { if (store.delete(k)) n++; if (sets.delete(k)) n++; }
      return n;
    }
    case 'SADD': {
      if (!sets.has(rest[0])) sets.set(rest[0], new Set());
      const before = sets.get(rest[0]).size;
      sets.get(rest[0]).add(rest[1]);
      return sets.get(rest[0]).size - before;
    }
    case 'SMEMBERS': return [...(sets.get(rest[0]) || [])];
    case 'EXPIRE': return 1;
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
    if (m[0] === 'del') { store.delete(m[1]); sets.delete(m[1]); return new Response('{"result":1}'); }
    if (m[0] === 'scan') {
      const prefix = m[3].replace('*', '');
      return new Response(JSON.stringify({ result: ['0', [...store.keys()].filter((k) => k.startsWith(prefix))] }));
    }
  }
  if (u.startsWith('https://blob.vercel-storage.com/')) {
    const pathname = u.slice('https://blob.vercel-storage.com/'.length);
    return new Response(JSON.stringify({ url: 'https://blob.test/' + pathname }), { status: 200 });
  }
  if (u.includes('/receipts')) return new Response(JSON.stringify({ results: receiptsFixture }), { status: 200 });
  if (u.includes('resend.com')) return new Response('{"id":"m"}', { status: 200 });
  throw new Error('unexpected external call in local test: ' + u);
};

const birthday = await import('./lib/birthday.js');
const { runOnce, receiptKinds, listingConfig } = await import('./lib/etsy.js');
const reset = () => {
  store.clear(); sets.clear(); calls.length = 0;
  store.set('etsy:token', JSON.stringify({ access: 'AT', refresh: 'RT', expires_at: Date.now() + 3600_000 }));
};
const resendCalls = () => calls.filter((c) => c.url.includes('resend.com'));
const jpeg = (n = 64) => Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(n)]);
const webm = (n = 64) => Buffer.concat([Buffer.from([0x1a, 0x45, 0xdf, 0xa3]), Buffer.alloc(n)]);
const mkRes = () => {
  const o = { code: 200, body: null, headers: {} };
  o.status = (c) => { o.code = c; return o; };
  o.json = (b) => { o.body = b; return o; };
  o.setHeader = (k, v) => { o.headers[k] = v; };
  return o;
};
const fakeStore = async (pathname) => 'https://blob.test/' + pathname;

// --- 1. token 建立 / 驗證 / 預填 / 過期 / 亂填 ---
{
  reset();
  const { token } = await birthday.createUploadToken({
    receiptId: '9001', fields: { to: 'Emma', from: 'Amy', msg: 'Happy birthday!' }, style: 'navy',
  });
  assert.match(token, /^[a-f0-9]{48}$/);
  // Redis 裡只有雜湊，沒有 token 明文
  assert.equal([...store.keys()].some((k) => k.includes(token)), false);
  const v = await birthday.validateUploadToken(token);
  assert.deepEqual(v.prefill, { to: 'Emma', from: 'Amy', msg: 'Happy birthday!', style: 'navy' });
  await assert.rejects(() => birthday.validateUploadToken('deadbeef'), /invalid-link/);
  await assert.rejects(() => birthday.validateUploadToken(''), /invalid-link/);
  // 模擬過期
  const key = [...store.keys()].find((k) => k.startsWith('upload:'));
  const rec = JSON.parse(store.get(key));
  rec.expires_at = Date.now() - 1000;
  store.set(key, JSON.stringify(rec));
  await assert.rejects(() => birthday.validateUploadToken(token), /invalid-link/);
  console.log('ok 1 token 建立/驗證/過期');
}

// --- 2. 檔案驗證：類型、magic bytes、大小、張數 ---
{
  reset();
  const { token } = await birthday.createUploadToken({ receiptId: '9002', fields: {} });
  const up = (kind, contentType, buffer) =>
    birthday.acceptUploadedFile(token, { kind, contentType, buffer }, { storeFile: fakeStore });
  await assert.rejects(() => up('photo', 'image/gif', jpeg()), /bad-file-type/);
  await assert.rejects(() => up('photo', 'image/jpeg', Buffer.from('not an image at all......')), /bad-file-content/);
  await assert.rejects(() => up('photo', 'image/jpeg', jpeg(birthday.LIMITS.maxPhotoBytes)), /file-too-large/);
  await assert.rejects(() => up('voice', 'audio/webm', jpeg()), /bad-file-content/);
  await assert.rejects(() => up('photo', 'image/jpeg', Buffer.alloc(0)), /empty-file/);
  for (let i = 0; i < 12; i++) await up('photo', 'image/jpeg', jpeg(32 + i));
  await assert.rejects(() => up('photo', 'image/jpeg', jpeg()), /too-many-photos/);
  await up('voice', 'audio/webm', webm());
  await assert.rejects(() => up('voice', 'audio/webm', webm()), /too-many-voice/);
  console.log('ok 2 檔案驗證與上限');
}

// --- 3. 完整流程（走 API handler）：上傳 → 完成 → 讀卡 → token 重用被擋 ---
{
  reset();
  const { default: uploadFile } = await import('./lib/handlers/upload-file.js');
  const { default: uploadComplete } = await import('./lib/handlers/upload-complete.js');
  const { default: cardHandler } = await import('./lib/handlers/card.js');
  const { token } = await birthday.createUploadToken({
    receiptId: '9003', fields: { to: 'Emma', from: 'Amy', msg: 'Hi' }, style: 'pink',
  });

  let res = mkRes();
  await uploadFile({ method: 'POST', query: { token, kind: 'photo' }, headers: { 'content-type': 'image/jpeg' }, body: jpeg() }, res);
  assert.equal(res.code, 200);
  const photoUrl = res.body.file.url;
  assert.match(photoUrl, /^https:\/\/blob\.test\/birthday\//);

  res = mkRes();
  await uploadFile({ method: 'POST', query: { token, kind: 'voice' }, headers: { 'content-type': 'audio/webm;codecs=opus' }, body: webm() }, res);
  assert.equal(res.code, 200);
  const voiceUrl = res.body.file.url;

  // 塞外部網址要被擋
  res = mkRes();
  await uploadComplete({
    method: 'POST', headers: {},
    body: { token, to: 'Emma', from: 'Amy', msg: 'Hi', style: 'pink', photos: ['https://evil.example/x.jpg'], voiceUrl },
  }, res);
  assert.equal(res.code, 400);
  assert.equal(res.body.error, 'unknown-photo');

  res = mkRes();
  await uploadComplete({
    method: 'POST', headers: {},
    body: { token, to: 'Emma', from: 'Amy', msg: 'Happy birthday!', style: 'navy', photos: [photoUrl], voiceUrl },
  }, res);
  assert.equal(res.code, 200);
  assert.match(res.body.cardUrl, /^https:\/\/card\.example\.com\/birthday\/\?id=[a-f0-9]{32}$/);
  assert.equal(res.body.sellerNotified, true);
  const id = new URL(res.body.cardUrl).searchParams.get('id');

  // pending 沿用聖誕卡流程 + 賣家通知含收禮人連結
  const pending = JSON.parse(store.get('pending:9003'));
  assert.equal(pending.link, res.body.cardUrl);
  assert.match(JSON.parse(resendCalls().at(-1).body).text, /birthday\/\?id=/);

  // 收禮人讀卡：只讀欄位，不洩漏 receipt_id
  res = mkRes();
  await cardHandler({ method: 'GET', query: { id }, headers: {} }, res);
  assert.equal(res.code, 200);
  assert.equal(res.body.card.to, 'Emma');
  assert.equal(res.body.card.style, 'navy');
  assert.equal(res.body.card.photos.length, 1);
  assert.equal(res.body.card.voiceUrl, voiceUrl);
  assert.equal('receipt_id' in res.body.card, false);

  // 不存在 / 亂填 id → 404 通用錯誤
  res = mkRes();
  await cardHandler({ method: 'GET', query: { id: 'f'.repeat(32) }, headers: {} }, res);
  assert.equal(res.code, 404);
  res = mkRes();
  await cardHandler({ method: 'GET', query: { id: '../etc' }, headers: {} }, res);
  assert.equal(res.code, 404);

  // token 用後失效：再完成一次被擋
  res = mkRes();
  await uploadComplete({
    method: 'POST', headers: {},
    body: { token, to: 'Emma', from: 'Amy', msg: 'again', style: 'pink', photos: [], voiceUrl: null },
  }, res);
  assert.equal(res.code, 410);
  console.log('ok 3 上傳→完成→讀卡→token 一次性');
}

// --- 4. listing 分流 ---
{
  const cfg = listingConfig();
  assert.deepEqual(cfg.allIds.sort(), [1234, 5678, 5679]);
  assert.deepEqual(receiptKinds({ transactions: [{ listing_id: 1234 }] }, cfg), ['christmas']);
  assert.deepEqual(receiptKinds({ transactions: [{ listing_id: 5679 }] }, cfg), ['birthday']);
  assert.deepEqual(
    receiptKinds({ transactions: [{ listing_id: 5678 }, { listing_id: 1234 }] }, cfg),
    ['christmas', 'birthday'],
  );
  assert.deepEqual(receiptKinds({ transactions: [{ listing_id: 777 }] }, cfg), []);

  const tx = (listing_id) => ({
    listing_id,
    variations: [
      { property_id: 54, formatted_name: "To (recipient's name)", formatted_value: 'Emma', question_id: 101, mime_type: null },
      { property_id: 54, formatted_name: 'Your message', formatted_value: 'Happy birthday!', question_id: 102, mime_type: null },
      { property_id: 54, formatted_name: 'From (your name)', formatted_value: 'Amy', question_id: 103, mime_type: null },
    ],
  });
  reset();
  receiptsFixture = [
    { receipt_id: 20, is_paid: true, status: 'paid', buyer_email: null, created_timestamp: now() - 60, transactions: [tx(1234)] },
    { receipt_id: 21, is_paid: true, status: 'paid', buyer_email: null, created_timestamp: now() - 60, transactions: [tx(5679)] },
    { receipt_id: 22, is_paid: true, status: 'paid', buyer_email: null, created_timestamp: now() - 60, transactions: [tx(1234), tx(5678)] },
    { receipt_id: 23, is_paid: true, status: 'paid', buyer_email: null, created_timestamp: now() - 60, transactions: [tx(777)] },
  ];
  const out = await runOnce();
  assert.equal(out.processed, 3);

  const p20 = JSON.parse(store.get('pending:20'));
  assert.match(p20.link, /to=Emma/);                       // 聖誕：雪花球連結不變
  assert.equal(p20.deliveries[0].kind, 'christmas');

  const p21 = JSON.parse(store.get('pending:21'));
  assert.match(p21.link, /\/birthday\/upload\?token=[a-f0-9]{48}$/); // 生日：上傳連結
  const token21 = new URL(p21.link).searchParams.get('token');
  const v21 = await birthday.validateUploadToken(token21);
  assert.equal(v21.prefill.style, 'navy');                 // 依 listing 預選深藍金
  assert.equal(v21.prefill.to, 'Emma');

  const p22 = JSON.parse(store.get('pending:22'));
  assert.deepEqual(p22.deliveries.map((d) => d.kind), ['christmas', 'birthday']);
  const notice22 = JSON.parse(resendCalls().at(-1).body).text;
  assert.match(notice22, /snow globe/);
  assert.match(notice22, /birthday\/upload\?token=/);

  // 重跑去重，不重複發 token / 通知
  const mails = resendCalls().length;
  assert.equal((await runOnce()).processed, 0);
  assert.equal(resendCalls().length, mails);
  console.log('ok 4 listing 分流（聖誕/生日/混合）');
}

// --- 5. 手動發 token endpoint 需密鑰 ---
{
  reset();
  const { default: uploadToken } = await import('./lib/handlers/upload-token.js');
  let res = mkRes();
  await uploadToken({ method: 'POST', headers: {}, body: { receipt_id: 'manual-1' } }, res);
  assert.equal(res.code, 401);
  res = mkRes();
  await uploadToken({
    method: 'POST', headers: { 'x-cron-secret': 's3cret' },
    body: { receipt_id: 'manual-1', to: 'Emma', style: 'pink' },
  }, res);
  assert.equal(res.code, 200);
  assert.match(res.body.uploadUrl, /\/birthday\/upload\?token=[a-f0-9]{48}$/);
  console.log('ok 5 手動 token endpoint 保護');
}

// --- 6. 靜態頁面：收禮人無編輯欄、上傳頁接 token ---
{
  const recipient = readFileSync(new URL('./birthday/index.html', import.meta.url), 'utf8');
  assert.equal(recipient.includes('id="editor"'), false);
  assert.equal(recipient.includes('edTo'), false);
  assert.equal(recipient.includes('id="photoBtn"'), false);
  assert.equal(recipient.includes('id="voiceBtn"'), false);
  assert.match(recipient, /\/api\/card\?id=/);
  assert.match(recipient, /loadCard/);
  const upload = readFileSync(new URL('./birthday/upload/index.html', import.meta.url), 'utf8');
  assert.match(upload, /\/api\/upload\?token=/);
  assert.match(upload, /\/api\/upload-file/);
  assert.match(upload, /\/api\/upload-complete/);
  assert.match(upload, /MAX_PHOTOS = 12/);
  console.log('ok 6 靜態頁面檢查');
}

console.log('\n生日卡本地測試全部通過（假資料，未連真實帳號、未寄真信、未上傳真檔案）');

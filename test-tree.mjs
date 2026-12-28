// 本機驗證（聖誕樹卡正式版，合併部署版：/api/tree-* + tree: key 前綴）：純假資料，不碰真 API、不寄真信、不上傳真檔案。
// fetch 完全替換；未預期 URL 直接 throw。
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

process.env.UPSTASH_REDIS_REST_URL = 'https://redis.test';
process.env.UPSTASH_REDIS_REST_TOKEN = 'tok';
process.env.ETSY_KEYSTRING = 'KEY';
process.env.ETSY_SHARED_SECRET = 'SECRET';
process.env.SHOP_ID = '555';
process.env.LISTING_IDS = '1234';                 // 聖誕雪花球
process.env.CHRISTMAS_TREE_LISTING_IDS = '5678,5679';   // 聖誕樹款式（假 ID）
delete process.env.BIRTHDAY_LISTING_IDS;
delete process.env.BIRTHDAY_LISTING_STYLES;
process.env.CHRISTMAS_TREE_LISTING_STYLES = '5678:pink,5679:navy';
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

const tree = await import('./lib/tree.js');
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
  const { token } = await tree.createUploadToken({
    receiptId: '9001', fields: { to: 'Emma', from: 'Amy', msg: 'Happy birthday!' }, style: 'navy',
  });
  assert.match(token, /^[a-f0-9]{48}$/);
  // Redis 裡只有雜湊，沒有 token 明文
  assert.equal([...store.keys()].some((k) => k.includes(token)), false);
  const v = await tree.validateUploadToken(token);
  assert.deepEqual(v.prefill, { to: 'Emma', from: 'Amy', msg: 'Happy birthday!', childNames: [], childName: '', style: 'navy' });
  assert.deepEqual(tree.normalizeChildNames('Mia, Leo，Emma; Noah；Ava, Zoe'), ['Mia','Leo','Emma','Noah','Ava']);
  assert.deepEqual(tree.normalizeChildNames([' Mia ', '', 'Leo, Emma']), ['Mia','Leo','Emma']);
  assert.deepEqual(tree.validateCardInput({to:'Emma',style:'classic',childName:'Mia, Leo'}).childNames, ['Mia','Leo']);
  await assert.rejects(() => tree.validateUploadToken('deadbeef'), /invalid-link/);
  await assert.rejects(() => tree.validateUploadToken(''), /invalid-link/);
  // 模擬過期
  assert.equal([...store.keys()].some((k) => k.startsWith('upload:')), false); // 樹卡 key 不佔生日命名空間
  const key = [...store.keys()].find((k) => k.startsWith('tree:upload:'));
  const rec = JSON.parse(store.get(key));
  rec.expires_at = Date.now() - 1000;
  store.set(key, JSON.stringify(rec));
  await assert.rejects(() => tree.validateUploadToken(token), /invalid-link/);
  console.log('ok 1 token 建立/驗證/過期');
}

// --- 2. 檔案驗證：類型、magic bytes、大小、張數 ---
{
  reset();
  const { token } = await tree.createUploadToken({ receiptId: '9002', fields: {} });
  const up = (kind, contentType, buffer) =>
    tree.acceptUploadedFile(token, { kind, contentType, buffer }, { storeFile: fakeStore });
  await assert.rejects(() => up('photo', 'image/gif', jpeg()), /bad-file-type/);
  await assert.rejects(() => up('photo', 'image/jpeg', Buffer.from('not an image at all......')), /bad-file-content/);
  await assert.rejects(() => up('photo', 'image/jpeg', jpeg(tree.LIMITS.maxPhotoBytes)), /file-too-large/);
  await assert.rejects(() => up('voice', 'audio/webm', jpeg()), /bad-file-content/);
  await assert.rejects(() => up('photo', 'image/jpeg', Buffer.alloc(0)), /empty-file/);
  for (let i = 0; i < 12; i++) await up('photo', 'image/jpeg', jpeg(32 + i));
  await assert.rejects(() => up('photo', 'image/jpeg', jpeg()), /too-many-photos/);
  for (let i = 0; i < 13; i++) await up('voice', 'audio/webm', webm());
  await assert.rejects(() => up('voice', 'audio/webm', webm()), /too-many-voice/);
  console.log('ok 2 檔案驗證與上限');
}

// --- 3. 完整流程（走 API handler）：上傳 → 完成 → 讀卡 → token 重用被擋 ---
{
  reset();
  const { default: uploadFile } = await import('./lib/handlers/tree-upload-file.js');
  const { default: uploadComplete } = await import('./lib/handlers/tree-upload-complete.js');
  const { default: cardHandler } = await import('./lib/handlers/tree-card.js');
  const { token } = await tree.createUploadToken({
    receiptId: '9003', fields: { to: 'Emma', from: 'Amy', msg: 'Hi' }, style: 'pink',
  });

  let res = mkRes();
  await uploadFile({ method: 'POST', query: { token, kind: 'photo' }, headers: { 'content-type': 'image/jpeg' }, body: jpeg() }, res);
  assert.equal(res.code, 200);
  const photoUrl = res.body.file.url;
  assert.match(photoUrl, /^https:\/\/blob\.test\/christmas-tree\//);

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
    body: { token, to: 'Emma', from: 'Amy', msg: 'Happy birthday!', style: 'navy', childNames: ['Mia','Leo','Emma','Noah','Ava'], photos: [photoUrl], voiceUrl },
  }, res);
  assert.equal(res.code, 200);
  assert.match(res.body.cardUrl, /^https:\/\/card\.example\.com\/christmas-tree\/\?id=[a-f0-9]{32}$/);
  assert.equal(res.body.sellerNotified, true);
  const id = new URL(res.body.cardUrl).searchParams.get('id');

  // pending 沿用聖誕卡流程 + 賣家通知含收禮人連結
  assert.equal([...store.keys()].some((k) => k.startsWith('tree:card:')), true);
  assert.equal([...store.keys()].some((k) => k.startsWith('card:')), false);
  const pending = JSON.parse(store.get('pending:9003'));
  assert.equal(pending.link, res.body.cardUrl);
  assert.match(JSON.parse(resendCalls().at(-1).body).text, /christmas-tree\/\?id=/);

  // 收禮人讀卡：只讀欄位，不洩漏 receipt_id
  res = mkRes();
  await cardHandler({ method: 'GET', query: { id }, headers: {} }, res);
  assert.equal(res.code, 200);
  assert.equal(res.body.card.to, 'Emma');
  assert.equal(res.body.card.style, 'navy');
  assert.equal(res.body.card.photos.length, 1);
  assert.equal(res.body.card.voiceUrl, voiceUrl);
  assert.deepEqual(res.body.card.childNames, ['Mia','Leo','Emma','Noah','Ava']);
  assert.equal(res.body.card.childName, 'Mia, Leo, Emma, Noah, Ava');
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
  assert.deepEqual(receiptKinds({ transactions: [{ listing_id: 5679 }] }, cfg), ['christmas-tree']);
  assert.deepEqual(
    receiptKinds({ transactions: [{ listing_id: 5678 }, { listing_id: 1234 }] }, cfg),
    ['christmas', 'christmas-tree'],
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
  assert.match(p21.link, /\/christmas-tree\/upload\?token=[a-f0-9]{48}$/); // 生日：上傳連結
  const token21 = new URL(p21.link).searchParams.get('token');
  const v21 = await tree.validateUploadToken(token21);
  assert.equal(v21.prefill.style, 'navy');                 // 依 listing 預選深藍金
  assert.equal(v21.prefill.to, 'Emma');

  const p22 = JSON.parse(store.get('pending:22'));
  assert.deepEqual(p22.deliveries.map((d) => d.kind), ['christmas', 'christmas-tree']);
  const notice22 = JSON.parse(resendCalls().at(-1).body).text;
  assert.match(notice22, /snow globe/);
  assert.match(notice22, /christmas-tree\/upload\?token=/);

  // 重跑去重，不重複發 token / 通知
  const mails = resendCalls().length;
  assert.equal((await runOnce()).processed, 0);
  assert.equal(resendCalls().length, mails);

  // 三路混合單：雪花球 + 生日 + 聖誕樹同一張單，三條都交付、Redis key 不衝突，
  // 兩張上傳卡依序完成後 pending 保留全部交付紀錄。
  process.env.BIRTHDAY_LISTING_IDS = '9012';
  reset();
  receiptsFixture = [
    { receipt_id: 24, is_paid: true, status: 'paid', buyer_email: null, created_timestamp: now() - 60, transactions: [tx(1234), tx(9012), tx(5678)] },
  ];
  const out24 = await runOnce();
  assert.equal(out24.processed, 1);
  const p24 = JSON.parse(store.get('pending:24'));
  assert.deepEqual(p24.deliveries.map((d) => d.kind), ['christmas', 'birthday', 'christmas-tree']);
  assert.match(p24.deliveries[0].link, /to=Emma/);
  assert.match(p24.deliveries[1].link, /\/birthday\/upload\?token=[a-f0-9]{48}$/);
  assert.match(p24.deliveries[2].link, /\/christmas-tree\/upload\?token=[a-f0-9]{48}$/);
  const notice24 = JSON.parse(resendCalls().at(-1).body).text;
  assert.match(notice24, /snow globe/);
  assert.match(notice24, /birthday\/upload\?token=/);
  assert.match(notice24, /christmas-tree\/upload\?token=/);
  const bToken = new URL(p24.deliveries[1].link).searchParams.get('token');
  const tToken = new URL(p24.deliveries[2].link).searchParams.get('token');
  assert.equal((await birthday.validateUploadToken(bToken)).prefill.to, 'Emma');
  assert.equal((await tree.validateUploadToken(tToken)).prefill.style, 'pink');
  assert.equal(store.has('upload-link:24'), true);
  assert.equal(store.has('tree:upload-link:24'), true);
  assert.equal([...store.keys()].some((k) => k.startsWith('upload:')), true);
  assert.equal([...store.keys()].some((k) => k.startsWith('tree:upload:')), true);
  // 依序完成樹卡、生日卡：pending 合併、不蓋掉其他交付
  const { default: treeComplete } = await import('./lib/handlers/tree-upload-complete.js');
  let res24 = mkRes();
  await treeComplete({ method: 'POST', headers: {}, body: { token: tToken, to: 'Emma', from: 'Amy', msg: 'Merry Christmas!', style: 'classic', photos: [], voiceUrl: null } }, res24);
  assert.equal(res24.code, 200);
  assert.match(res24.body.cardUrl, /\/christmas-tree\/\?id=[a-f0-9]{32}$/);
  const { default: birthdayComplete } = await import('./lib/handlers/upload-complete.js');
  res24 = mkRes();
  await birthdayComplete({ method: 'POST', headers: {}, body: { token: bToken, to: 'Emma', from: 'Amy', msg: 'Happy birthday!', style: 'pink', photos: [], voiceUrl: null } }, res24);
  assert.equal(res24.code, 200);
  assert.match(res24.body.cardUrl, /\/birthday\/\?id=[a-f0-9]{32}$/);
  const p24b = JSON.parse(store.get('pending:24'));
  assert.deepEqual(p24b.deliveries.map((d) => d.kind),
    ['christmas', 'birthday', 'christmas-tree', 'christmas-tree-card-ready', 'birthday-card-ready']);
  assert.equal([...store.keys()].some((k) => k.startsWith('card:')), true);
  assert.equal([...store.keys()].some((k) => k.startsWith('tree:card:')), true);
  delete process.env.BIRTHDAY_LISTING_IDS;
  console.log('ok 4 listing 分流（雪花球/聖誕樹/混合/三路混合）');
}

// --- 5. 手動發 token endpoint 需密鑰 ---
{
  reset();
  const { default: uploadToken } = await import('./lib/handlers/tree-upload-token.js');
  let res = mkRes();
  await uploadToken({ method: 'POST', headers: {}, body: { receipt_id: 'manual-1' } }, res);
  assert.equal(res.code, 401);
  res = mkRes();
  await uploadToken({
    method: 'POST', headers: { 'x-cron-secret': 's3cret' },
    body: { receipt_id: 'manual-1', to: 'Emma', style: 'pink' },
  }, res);
  assert.equal(res.code, 200);
  assert.match(res.body.uploadUrl, /\/christmas-tree\/upload\?token=[a-f0-9]{48}$/);
  // health：三路 listing 欄位 + blob 只回布林
  const { default: health } = await import('./api/health.js');
  res = mkRes(); await health({ headers: {}, query: {} }, res);
  assert.equal(res.code, 200);
  assert.equal(res.body.listingIds, '1234');
  assert.equal(res.body.christmasTreeListingIds, '5678,5679');
  assert.equal('birthdayListingIds' in res.body, true);
  assert.equal(res.body.configured.blob, true);
  console.log('ok 5 手動 token endpoint 保護');
}

// --- 6. 靜態頁面：收禮人無編輯欄、上傳頁接 token ---
{
  const recipient = readFileSync(new URL('./christmas-tree/index.html', import.meta.url), 'utf8');
  assert.equal(recipient.includes('id="editor"'), false);
  assert.equal(recipient.includes('edTo'), false);
  assert.equal(recipient.includes('id="photoBtn"'), false);
  assert.match(recipient, /speechSynthesis/); assert.match(recipient, /requestFullscreen/);
  assert.match(recipient, /\/api\/tree-card\?id=/);
  assert.equal(recipient.includes('/api/card?'), false);
  assert.match(recipient, /christmas|Merry Christmas/);
  assert.match(recipient, /Try names:/);
  assert.match(recipient, /slice\(0,5\)/);
  assert.match(recipient, /names\.map\(name=>'Merry Christmas, '\+name\+'!'\)/);
  assert.match(recipient, /santaNameRow'\).classList\.toggle\('hidden',!demo\)/);
  const upload = readFileSync(new URL('./christmas-tree/upload/index.html', import.meta.url), 'utf8');
  assert.match(upload, /\/api\/tree-upload\?token=/);
  assert.equal(upload.includes('/api/upload?'), false);
  assert.match(upload, /\/api\/tree-upload-file/);
  assert.match(upload, /\/api\/tree-upload-complete/);
  assert.match(upload, /MAX_PHOTOS = 12/);
  assert.equal((upload.match(/id="childName"/g) || []).length, 1);
  assert.match(upload, /up to 5 names, separated by commas/);
  assert.match(upload, /childNames\.length > 5/);
  console.log('ok 6 靜態頁面檢查');
}

console.log('\n聖誕樹卡本地測試全部通過（假資料，未連真實帳號、未寄真信、未上傳真檔案）');

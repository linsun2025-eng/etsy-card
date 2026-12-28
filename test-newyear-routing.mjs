// 本機驗證（新年卡 Etsy 訂單分流）：runOnce 依 NEWYEAR_LISTING_IDS 辨認新年卡、
// 發 newyear: 一次性填寫連結、買家完成後 pending 合併。純假資料，不碰真 API、不寄真信。
// fetch 完全替換；未預期 URL 直接 throw。
import assert from 'node:assert/strict';

process.env.UPSTASH_REDIS_REST_URL = 'https://redis.test';
process.env.UPSTASH_REDIS_REST_TOKEN = 'tok';
process.env.ETSY_KEYSTRING = 'KEY';
process.env.ETSY_SHARED_SECRET = 'SECRET';
process.env.SHOP_ID = '555';
process.env.LISTING_IDS = '1234';                        // 聖誕雪花球
process.env.BIRTHDAY_LISTING_IDS = '5678';               // 生日卡（假 ID）
process.env.CHRISTMAS_TREE_LISTING_IDS = '6789';         // 聖誕樹卡（假 ID）
process.env.NEWYEAR_LISTING_IDS = '9010,9011';           // 新年卡（假 ID；正式為 4650009900）
process.env.CARD_BASE = 'https://card.example.com/';
process.env.MAX_AGE_MIN = '120';
process.env.DRY_RUN = 'false';
process.env.RESEND_KEY = 'resend-test';
process.env.MAIL_FROM = 'HyggePawNook <hello@example.com>';
process.env.SELLER_NOTIFY_EMAIL = 'seller@example.com';
process.env.CRON_SECRET = 's3cret';

const store = new Map();   // key -> string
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
    if (m[0] === 'scan') {
      const prefix = m[3].replace('*', '');
      return new Response(JSON.stringify({ result: ['0', [...store.keys()].filter((k) => k.startsWith(prefix))] }));
    }
  }
  if (u.includes('/receipts')) return new Response(JSON.stringify({ results: receiptsFixture }), { status: 200 });
  if (u.includes('resend.com')) return new Response('{"id":"m"}', { status: 200 });
  throw new Error('unexpected external call in local test: ' + u);
};

const newyear = await import('./lib/newyear.js');
const { runOnce, receiptKinds, listingConfig } = await import('./lib/etsy.js');
const reset = () => {
  store.clear(); calls.length = 0;
  store.set('etsy:token', JSON.stringify({ access: 'AT', refresh: 'RT', expires_at: Date.now() + 3600_000 }));
};
const resendCalls = () => calls.filter((c) => c.url.includes('resend.com'));
const mkRes = () => {
  const o = { code: 200, body: null, headers: {} };
  o.status = (c) => { o.code = c; return o; };
  o.json = (b) => { o.body = b; return o; };
  o.setHeader = (k, v) => { o.headers[k] = v; };
  return o;
};
const tx = (listing_id, msg = 'Happy New Year!') => ({
  listing_id,
  variations: [
    { property_id: 54, formatted_name: "To (recipient's name)", formatted_value: 'Emma', question_id: 101, mime_type: null },
    { property_id: 54, formatted_name: 'Your message', formatted_value: msg, question_id: 102, mime_type: null },
    { property_id: 54, formatted_name: 'From (your name)', formatted_value: 'Amy', question_id: 103, mime_type: null },
  ],
});

// --- 1. listingConfig / receiptKinds：新年分流辨認 ---
{
  const cfg = listingConfig();
  assert.deepEqual(cfg.newYearIds, [9010, 9011]);
  assert.deepEqual(cfg.allIds.sort((a, b) => a - b), [1234, 5678, 6789, 9010, 9011]);
  assert.deepEqual(receiptKinds({ transactions: [{ listing_id: 9010 }] }, cfg), ['new-year']);
  assert.deepEqual(receiptKinds({ transactions: [{ listing_id: 1234 }] }, cfg), ['christmas']);
  assert.deepEqual(
    receiptKinds({ transactions: [{ listing_id: 1234 }, { listing_id: 9011 }] }, cfg),
    ['christmas', 'new-year'],
  );
  assert.deepEqual(
    receiptKinds({ transactions: [{ listing_id: 1234 }, { listing_id: 5678 }, { listing_id: 6789 }, { listing_id: 9010 }] }, cfg),
    ['christmas', 'birthday', 'christmas-tree', 'new-year'],
  );
  assert.deepEqual(receiptKinds({ transactions: [{ listing_id: 777 }] }, cfg), []);
  console.log('ok 1 listing 分流辨認（新年/混合/四路）');
}

// --- 2. runOnce：新年單（無 buyer_email → pending + 賣家通知）→ 買家完成 → pending 合併 ---
{
  reset();
  receiptsFixture = [
    { receipt_id: 30, is_paid: true, status: 'paid', buyer_email: null, created_timestamp: now() - 60, transactions: [tx(9010)] },
    { receipt_id: 31, is_paid: true, status: 'paid', buyer_email: null, created_timestamp: now() - 60, transactions: [tx(777)] },
  ];
  const out = await runOnce();
  assert.equal(out.processed, 1); // 未知 listing 不處理

  const p30 = JSON.parse(store.get('pending:30'));
  assert.equal(p30.deliveries.length, 1);
  assert.equal(p30.deliveries[0].kind, 'new-year');
  assert.match(p30.deliveries[0].link, /^https:\/\/card\.example\.com\/new-year\/upload\?token=[a-f0-9]{48}$/);
  assert.equal(p30.link, p30.deliveries[0].link);
  // 上傳連結快取 key 在 newyear: 命名空間，不佔生日/樹卡的
  assert.equal(store.get('newyear:upload-link:30'), p30.deliveries[0].link);
  assert.equal(store.has('upload-link:30'), false);
  assert.equal(store.has('tree:upload-link:30'), false);

  // token 可用、預填帶入 Etsy 個人化欄位
  const token = new URL(p30.deliveries[0].link).searchParams.get('token');
  const v = await newyear.validateUploadToken(token);
  assert.deepEqual(v.prefill, { to: 'Emma', from: 'Amy', msg: 'Happy New Year!' });

  // 賣家通知含可貼給買家的新年文案與連結
  const notice = JSON.parse(resendCalls().at(-1).body);
  assert.match(notice.text, /New Year card is ready to make/);
  assert.match(notice.text, /new-year\/upload\?token=[a-f0-9]{48}/);

  // 重跑去重：不重複發 token / 通知
  const mails = resendCalls().length;
  assert.equal((await runOnce()).processed, 0);
  assert.equal(resendCalls().length, mails);

  // 買家走完填寫流程 → 收禮人連結產生、pending 合併（不蓋掉原交付紀錄）
  const { default: uploadComplete } = await import('./lib/handlers/newyear-upload-complete.js');
  let res = mkRes();
  await uploadComplete({
    method: 'POST', headers: {},
    body: { token, to: 'Emma', from: 'Amy', msg: 'May 2027 bring you joy. Happy New Year!' },
  }, res);
  assert.equal(res.code, 200);
  assert.match(res.body.cardUrl, /^https:\/\/card\.example\.com\/new-year\/\?id=[a-f0-9]{32}$/);
  const p30b = JSON.parse(store.get('pending:30'));
  assert.deepEqual(p30b.deliveries, [
    { kind: 'new-year', link: p30.deliveries[0].link },
    { kind: 'new-year-card-ready', link: res.body.cardUrl },
  ]);
  // 完成後 upload-link 快取已清除（completeUpload 行為）
  assert.equal(store.has('newyear:upload-link:30'), false);

  // 收禮人讀卡：只回公開欄位
  const { default: cardHandler } = await import('./lib/handlers/newyear-card.js');
  const id = new URL(res.body.cardUrl).searchParams.get('id');
  res = mkRes();
  await cardHandler({ method: 'GET', query: { id }, headers: {} }, res);
  assert.equal(res.code, 200);
  assert.equal(res.body.card.to, 'Emma');
  assert.equal('receipt_id' in res.body.card, false);
  console.log('ok 2 runOnce 新年單交付→買家完成→pending 合併→讀卡');
}

// --- 3. runOnce：買家 email 路徑與混合單（雪花球+新年、四路） ---
{
  reset();
  receiptsFixture = [
    { receipt_id: 32, is_paid: true, status: 'paid', buyer_email: 'buyer@example.com', created_timestamp: now() - 60, transactions: [tx(1234), tx(9011)] },
    { receipt_id: 33, is_paid: true, status: 'paid', buyer_email: 'buyer@example.com', created_timestamp: now() - 60, transactions: [tx(1234), tx(5678), tx(6789), tx(9010)] },
  ];
  const out = await runOnce();
  assert.equal(out.processed, 2);
  assert.deepEqual(out.results.map((r) => r.delivery), ['buyer-email', 'buyer-email']);

  const mail32 = JSON.parse(resendCalls()[0].body);
  assert.equal(mail32.to[0], 'buyer@example.com');
  assert.equal(mail32.subject, 'Your HyggePawNook card order 🎆');
  assert.match(mail32.text, /snow globe card is ready/);
  assert.match(mail32.text, /personalised New Year card: open this private link/);
  assert.match(mail32.text, /new-year\/upload\?token=[a-f0-9]{48}/);

  const mail33 = JSON.parse(resendCalls()[1].body);
  assert.equal(mail33.subject, 'Your HyggePawNook card order 🎄🎂🎆');
  assert.match(mail33.text, /birthday cake card/);
  assert.match(mail33.text, /Christmas tree card/);
  assert.match(mail33.text, /New Year card/);

  // DRY_RUN：只回報分流，不產生 token
  process.env.DRY_RUN = 'true';
  reset();
  receiptsFixture = [
    { receipt_id: 34, is_paid: true, status: 'paid', buyer_email: null, created_timestamp: now() - 60, transactions: [tx(9010)] },
  ];
  const dry = await runOnce();
  assert.equal(dry.processed, 1);
  assert.deepEqual(dry.results[0].kinds, ['new-year']);
  assert.equal([...store.keys()].some((k) => k.startsWith('newyear:upload:')), false);
  process.env.DRY_RUN = 'false';

  // health：新年 listing 欄位有回報
  const { default: health } = await import('./api/health.js');
  const res = mkRes();
  await health({ headers: {}, query: {} }, res);
  assert.equal(res.code, 200);
  assert.equal(res.body.newYearListingIds, '9010,9011');
  console.log('ok 3 買家 email 路徑/混合單主旨/DRY_RUN/health');
}

console.log('\n新年卡分流本地測試全部通過（假資料，未連真實帳號、未寄真信）');

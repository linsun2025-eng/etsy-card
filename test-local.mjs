// 本機驗證：純假資料，不碰真 API。
// fetch 被完全替換；任何未預期的 URL 直接 throw，保證不會連到真實帳號或寄真信。
import assert from 'node:assert/strict';

process.env.UPSTASH_REDIS_REST_URL = 'https://redis.test';
process.env.UPSTASH_REDIS_REST_TOKEN = 'tok';
process.env.ETSY_KEYSTRING = 'KEY';
process.env.ETSY_SHARED_SECRET = 'SECRET';
process.env.SHOP_ID = '555';
process.env.LISTING_IDS = '1234';
process.env.CARD_BASE = 'https://card.example.com/';
process.env.MAX_AGE_MIN = '120';
process.env.DRY_RUN = 'true';
process.env.RESEND_KEY = 'resend-test';
process.env.MAIL_FROM = 'HyggePawNook <hello@example.com>';
process.env.SELLER_NOTIFY_EMAIL = 'seller@example.com';
delete process.env.CRON_SECRET;

const store = new Map();
const calls = [];
let receiptsFixture = [];

const now = () => Math.floor(Date.now() / 1000);
// 官方形狀：答案在 transactions[].variations[]（question_id / property_id 54 / formatted_*）
const officialTx = (listing_id = 1234) => ({
  listing_id,
  variations: [
    { property_id: 200, value_id: 1, formatted_name: 'Size', formatted_value: '5x7', question_id: null, mime_type: null },
    { property_id: 54, value_id: null, formatted_name: "To (recipient's name)", formatted_value: 'Emily', question_id: 101, mime_type: null },
    { property_id: 54, value_id: null, formatted_name: 'Your message', formatted_value: 'Merry Christmas!', question_id: 102, mime_type: null },
    { property_id: 54, value_id: null, formatted_name: 'From (your name)', formatted_value: 'Amy', question_id: 103, mime_type: null },
    { property_id: 54, value_id: null, formatted_name: 'Upload a photo', formatted_value: 'https://example.com/p.jpg', question_id: 104, mime_type: 'image/jpeg' },
  ],
});

globalThis.fetch = async (url, init = {}) => {
  const u = String(url);
  calls.push({ url: u, headers: init.headers || {}, body: init.body });
  if (u.startsWith('https://redis.test')) {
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

const { runOnce, pickFields, receiptAnswers, buyerEmail } = await import('./lib/etsy.js');
const reset = () => {
  store.clear(); calls.length = 0;
  store.set('etsy:token', JSON.stringify({ access: 'AT', refresh: 'RT', expires_at: Date.now() + 3600_000 }));
};
const resendCalls = () => calls.filter((c) => c.url.includes('resend.com'));

// --- 1. 官方 variations 解析：排除 Size 與檔案上傳 ---
{
  const receipt = { receipt_id: 1, transactions: [officialTx()] };
  const answers = receiptAnswers(receipt, { listingIds: [1234] });
  assert.equal(answers.length, 3);
  assert.deepEqual(pickFields(answers), { to: 'Emily', from: 'Amy', msg: 'Merry Christmas!' });
  // 其他 listing 的答案不混入
  assert.equal(receiptAnswers({ transactions: [officialTx(777)] }, { listingIds: [1234] }).length, 0);
  console.log('ok 1 官方 variations 解析');
}

// --- 2. legacy personalizations fallback + 單欄多行 + gift fallback ---
{
  const legacy = { transactions: [{ listing_id: 1234, personalizations: [{ value: 'Dear Emily\nWishing you a cozy holiday\nLove, Amy' }] }] };
  const f = pickFields(receiptAnswers(legacy));
  assert.equal(f.msg, 'Wishing you a cozy holiday');
  assert.match(f.from, /Amy/);
  const gift = { transactions: [{ listing_id: 1234, variations: [] }], gift_message: 'Warm wishes', gift_sender: 'Ben' };
  assert.deepEqual(pickFields(receiptAnswers(gift)), { to: '', from: 'Ben', msg: 'Warm wishes' });
  // 標題防誤判
  assert.deepEqual(
    pickFields([
      { question: 'Message to recipient', value: 'Hi there' },
      { question: "Recipient's name", value: 'Emily' },
      { question: 'From (your name)', value: 'Amy' },
    ]),
    { to: 'Emily', from: 'Amy', msg: 'Hi there' },
  );
  console.log('ok 2 legacy / gift fallback 與標題比對');
}

// --- 3. buyer_email 未核准為 null ---
assert.equal(buyerEmail({ buyer_email: null }), '');
assert.equal(buyerEmail({ email: 'seller@example.com' }), ''); // 不拿其他欄位冒充買家 email
console.log('ok 3 buyer_email null 處理');

// --- 4. DRY_RUN：只處理新單、對的 listing；去重；舊單/未付款/取消跳過；x-api-key 格式 ---
{
  reset();
  process.env.DRY_RUN = 'true';
  receiptsFixture = [
    { receipt_id: 1, is_paid: true, status: 'paid', buyer_email: null, created_timestamp: now() - 60, transactions: [officialTx()] },
    { receipt_id: 2, is_paid: true, status: 'paid', buyer_email: null, created_timestamp: now() - 60, transactions: [officialTx(777)] },
    { receipt_id: 3, is_paid: false, status: 'open', transactions: [officialTx()] },
    { receipt_id: 4, is_paid: true, status: 'paid', created_timestamp: now() - 60 * 60 * 5, transactions: [officialTx()] },
    { receipt_id: 5, is_paid: true, status: 'canceled', created_timestamp: now() - 60, transactions: [officialTx()] },
  ];
  const out = await runOnce();
  assert.equal(out.processed, 1);
  assert.match(out.results[0].link, /to=Emily/);
  assert.match(out.results[0].link, /from=Amy/);
  assert.equal(out.results[0].hasBuyerEmail, false);
  const etsyCall = calls.find((c) => c.url.includes('/receipts'));
  assert.equal(etsyCall.headers['x-api-key'], 'KEY:SECRET');
  assert.match(etsyCall.url, /was_canceled=false/);
  assert.equal((await runOnce()).processed, 0); // 去重 + 舊單已標記
  assert.equal(resendCalls().length, 0); // dry-run 不寄信
  console.log('ok 4 dry-run 篩選/去重/header');
}

// --- 5. 正式跑、無 buyer_email：通知賣家 + 存 pending，不寄買家、不重複通知 ---
{
  reset();
  process.env.DRY_RUN = 'false';
  receiptsFixture = [
    { receipt_id: 10, is_paid: true, status: 'paid', buyer_email: null, created_timestamp: now() - 60, transactions: [officialTx()] },
  ];
  const out = await runOnce();
  assert.equal(out.results[0].delivery, 'seller-notice');
  assert.equal(out.results[0].sent, false);
  assert.equal(out.results[0].link, undefined); // 正式跑不把連結寫進 log
  const mail = resendCalls();
  assert.equal(mail.length, 1);
  assert.deepEqual(JSON.parse(mail[0].body).to, ['seller@example.com']);
  assert.match(JSON.parse(mail[0].body).text, /to=Emily/);
  const pending = JSON.parse(store.get('pending:10'));
  assert.match(pending.link, /from=Amy/);
  assert.equal(pending.reason, 'no-buyer-email');
  assert.equal((await runOnce()).processed, 0);
  assert.equal(resendCalls().length, 1); // 不重複通知
  console.log('ok 5 無 buyer_email → 賣家通知 + pending');
}

// --- 6. 正式跑、有 buyer_email（已核准情境）：直接寄買家 ---
{
  reset();
  process.env.DRY_RUN = 'false';
  receiptsFixture = [
    { receipt_id: 11, is_paid: true, status: 'paid', buyer_email: 'buyer@example.com', created_timestamp: now() - 60, transactions: [officialTx()] },
  ];
  const out = await runOnce();
  assert.equal(out.results[0].delivery, 'buyer-email');
  assert.equal(out.results[0].sent, true);
  assert.deepEqual(JSON.parse(resendCalls()[0].body).to, ['buyer@example.com']);
  assert.equal(store.has('pending:11'), false);
  console.log('ok 6 有 buyer_email → 寄買家');
}

// --- 7. 無 token ---
{
  reset(); store.delete('etsy:token');
  assert.equal((await runOnce()).ok, false);
  console.log('ok 7 未授權');
}

// --- 8. handler 保護：CRON_SECRET 未設定 fail-closed；錯誤 header 401；pending 清單 ---
{
  const { default: run } = await import('./api/run.js');
  const { default: pending } = await import('./api/pending.js');
  const mkRes = () => { const o = { code: 200, body: null }; o.status = (c) => { o.code = c; return o; }; o.json = (b) => { o.body = b; return o; }; return o; };

  delete process.env.CRON_SECRET;
  let res = mkRes(); await run({ headers: {}, query: {} }, res);
  assert.equal(res.code, 401);

  process.env.CRON_SECRET = 's3cret';
  res = mkRes(); await run({ headers: {}, query: {} }, res);
  assert.equal(res.code, 401);

  reset();
  store.set('pending:10', JSON.stringify({ receipt: '10', link: 'https://card.example.com/?to=Emily', fields: {}, created_at: '2026-12-16T00:00:00Z' }));
  res = mkRes(); await pending({ headers: {}, query: {} }, res);
  assert.equal(res.code, 401);
  res = mkRes(); await pending({ headers: { 'x-cron-secret': 's3cret' }, query: {} }, res);
  assert.equal(res.code, 200);
  assert.equal(res.body.count, 1);
  res = mkRes(); await pending({ headers: { 'x-cron-secret': 's3cret' }, query: { done: '10' } }, res);
  assert.equal(res.body.count, 0);
  console.log('ok 8 handler 401 / pending');
}

console.log('\n全部本地測試通過（假資料，未連真實帳號、未寄真信）');

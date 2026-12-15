// 本機驗證：不碰真 API，全部用假的 Upstash / Etsy / Resend
process.env.UPSTASH_REDIS_REST_URL = 'https://redis.test';
process.env.UPSTASH_REDIS_REST_TOKEN = 'tok';
process.env.ETSY_KEYSTRING = 'KEY';
process.env.SHOP_ID = '555';
process.env.LISTING_IDS = '1234';
process.env.CARD_BASE = 'https://card.example.com/';
process.env.MAX_AGE_MIN = '120';
process.env.DRY_RUN = 'true';

const store = new Map();
const calls = [];

globalThis.fetch = async (url, init = {}) => {
  const u = String(url); calls.push(u);
  if (u.startsWith('https://redis.test')) {
    const m = new URL(u).pathname.split('/').filter(Boolean);
    if (m[0] === 'get') return new Response(JSON.stringify({ result: store.get(decodeURIComponent(m[1])) ?? null }));
    if (m[0] === 'set') { store.set(decodeURIComponent(m[1]), decodeURIComponent(m[2])); return new Response('{"result":"OK"}'); }
  }
  if (u.includes('/receipts')) {
    const now = Math.floor(Date.now() / 1000);
    return new Response(JSON.stringify({ results: [
      { receipt_id: 1, is_paid: true, buyer_email: 'a@x.com', created_timestamp: now - 60, transactions: [{ listing_id: 1234, personalizations: [{ value: 'Dear Emily\nWishing you a cozy holiday\nLove, Amy' }] }] },
      { receipt_id: 2, is_paid: true, buyer_email: 'b@x.com', created_timestamp: now - 60, transactions: [{ listing_id: 777, personalizations: [{ value: 'other listing' }] }] },
      { receipt_id: 3, is_paid: false, buyer_email: 'c@x.com', transactions: [{ listing_id: 1234 }] },
      { receipt_id: 4, is_paid: true, buyer_email: 'd@x.com', created_timestamp: now - 60 * 60 * 5, transactions: [{ listing_id: 1234, personalizations: [{ value: 'old order' }] }] }
    ] }), { status: 200 });
  }
  if (u.includes('resend.com')) return new Response('{"id":"m"}', { status: 200 });
  return new Response('{}', { status: 200 });
};

const { runOnce, pickFields, buildCardLink } = await import('./lib/etsy.js');
store.set('etsy:token', JSON.stringify({ access: 'AT', refresh: 'RT', expires_at: Date.now() + 3600_000 }));

console.log('--- 1. 只有新單、對的 listing 會被處理 ---');
console.log(JSON.stringify(await runOnce(), null, 2));

console.log('--- 2. 再跑一次（去重 + 已標記舊單）---');
console.log(JSON.stringify(await runOnce()));

console.log('--- 3. 沒有 token ---');
store.delete('etsy:token');
console.log(JSON.stringify(await runOnce()));

console.log('--- 4. handler 401 保護 ---');
process.env.CRON_SECRET = 's3cret';
const { default: run } = await import('./api/run.js');
const mkRes = () => { const o = { code: 200, body: null }; o.status = (c) => { o.code = c; return o; }; o.json = (b) => { o.body = b; return o; }; return o; };
let res = mkRes(); await run({ headers: {}, query: {} }, res);
console.log('無 header →', res.code, JSON.stringify(res.body));

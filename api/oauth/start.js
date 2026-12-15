import { randomString, s256, redisSet } from '../../lib/etsy.js';

export default async function handler(req, res) {
  const state = randomString(16);
  const verifier = randomString(64);
  await redisSet('pkce:' + state, verifier, 900);

  const url = new URL('https://www.etsy.com/oauth/connect');
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('client_id', process.env.ETSY_KEYSTRING);
  url.searchParams.set('redirect_uri', process.env.REDIRECT_URI);
  url.searchParams.set('scope', 'transactions_r');
  url.searchParams.set('state', state);
  url.searchParams.set('code_challenge', await s256(verifier));
  url.searchParams.set('code_challenge_method', 'S256');
  res.redirect(302, url.toString());
}

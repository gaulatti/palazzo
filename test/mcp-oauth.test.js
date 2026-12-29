const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const test = require('node:test');
const { McpOAuthService, isAcceptedCallback, PUBLIC_ORIGIN, STORE_MAX } = require('../dist/mcp/mcp-oauth');
const { McpMetrics } = require('../dist/mcp/mcp-metrics');

const VERIFIER = 'verifier-verifier-verifier-verifier-1234';
const CHALLENGE = crypto.createHash('sha256').update(VERIFIER).digest('base64url');
const LOOP = 'http://127.0.0.1:5555/cb';

function make() {
  const clock = { t: 1_000_000 };
  const exchanged = [];
  const service = new McpOAuthService(new McpMetrics(), async (code, uri) => { exchanged.push([code, uri]); if (code === 'bad') throw new Error('x'); return 'a.b.c'; }, () => clock.t, { domain: 'auth.example.test', clientId: 'abc123' });
  return { service, clock, exchanged };
}
const query = (redirect_uri, extra = {}) => ({ response_type: 'code', code_challenge: CHALLENGE, code_challenge_method: 'S256', state: 's1', redirect_uri, ...extra });
const cookieOf = (res) => (res.headers['Set-Cookie'] ?? '').split(';')[0];

async function signIn(service) {
  const res = service.authorize(query(LOOP));
  const state = new URL(res.headers.Location).searchParams.get('state');
  return { res, state, cookie: cookieOf(res) };
}

test('discovery documents point at the public origin', () => {
  const { service } = make();
  assert.equal(service.protectedResource().body.resource, PUBLIC_ORIGIN + '/mcp');
  assert.equal(service.authorizationServer().body.token_endpoint, PUBLIC_ORIGIN + '/oauth/token');
});

test('callback allowlist', () => {
  for (const ok of [LOOP, 'http://localhost:1/x', 'https://claude.ai/api/mcp/auth_callback', 'https://chatgpt.com/a', 'https://claude.com/a', 'https://www.cursor.com/a']) assert.equal(isAcceptedCallback(ok), true, ok);
  for (const no of ['https://evil.example/cb', 'http://evil.example/cb', 'https://claude.ai.evil.example/', 'https://u:p@claude.ai/a', 'https://claude.ai/a#x', 'ftp://claude.ai/', 'not a url', 7]) assert.equal(isAcceptedCallback(no), false, String(no));
});

test('register accepts listed callbacks and rejects others', () => {
  const { service } = make();
  assert.equal(service.register({ redirect_uris: [LOOP] }).status, 201);
  assert.equal(service.register({ redirect_uris: [LOOP, 'https://evil.example/'] }).status, 400);
  assert.equal(service.register({}).status, 400);
});

test('unlisted callback host is 400 and a bad request is 400', () => {
  const { service } = make();
  assert.equal(service.authorize(query('https://evil.example/cb')).status, 400);
  assert.equal(service.authorize(query(LOOP, { code_challenge_method: 'plain' })).status, 400);
  assert.equal(service.authorize({ ...query(LOOP), code_challenge: undefined }).status, 400);
});

test('loopback authorize is 303 to Cognito with the service callback', async () => {
  const { service } = make();
  const { res } = await signIn(service);
  assert.equal(res.status, 303);
  const url = new URL(res.headers.Location);
  assert.equal(url.host, 'auth.example.test');
  assert.equal(url.searchParams.get('redirect_uri'), PUBLIC_ORIGIN + '/oauth/callback');
  assert.match(res.headers['Set-Cookie'], /SameSite=Lax/);
});

test('full flow: callback redirects with a code that exchanges once with PKCE', async () => {
  const { service, exchanged } = make();
  const { state, cookie } = await signIn(service);
  const cb = await service.callback({ state, code: 'up1' }, cookie);
  assert.equal(cb.status, 303);
  const target = new URL(cb.headers.Location);
  assert.equal(target.searchParams.get('state'), 's1');
  const code = target.searchParams.get('code');
  const ok = await service.token({ grant_type: 'authorization_code', code, code_verifier: VERIFIER, redirect_uri: LOOP });
  assert.deepEqual([ok.status, ok.body.access_token], [200, 'a.b.c']);
  assert.deepEqual(exchanged, [['up1', PUBLIC_ORIGIN + '/oauth/callback']]);
  const replay = await service.token({ grant_type: 'authorization_code', code, code_verifier: VERIFIER, redirect_uri: LOOP });
  assert.equal(replay.status, 400);
});

test('unbound callback is 400', async () => {
  const { service } = make();
  const { state } = await signIn(service);
  assert.equal((await service.callback({ state, code: 'c' }, undefined)).status, 400);
  const second = await signIn(service);
  assert.equal((await service.callback({ state: second.state, code: 'c' }, 'palazzo_oauth_bind=wrong')).status, 400);
  assert.equal((await service.callback({ state: 'nope', code: 'c' }, second.cookie)).status, 400);
});

test('a denied upstream sign-in returns the error to the client', async () => {
  const { service } = make();
  const { state, cookie } = await signIn(service);
  const cb = await service.callback({ state }, cookie);
  assert.equal(new URL(cb.headers.Location).searchParams.get('error'), 'access_denied');
});

test('expired code (60 s) and expired pending (10 min) are rejected', async () => {
  const { service, clock } = make();
  const a = await signIn(service);
  const cb = await service.callback({ state: a.state, code: 'up' }, a.cookie);
  const code = new URL(cb.headers.Location).searchParams.get('code');
  clock.t += 60_000;
  assert.equal((await service.token({ grant_type: 'authorization_code', code, code_verifier: VERIFIER, redirect_uri: LOOP })).status, 400);
  const b = await signIn(service);
  clock.t += 10 * 60_000;
  assert.equal((await service.callback({ state: b.state, code: 'up' }, b.cookie)).status, 400);
});

test('token rejects a wrong verifier, wrong redirect, wrong grant and a failed exchange', async () => {
  const { service } = make();
  const redeem = async (upstream, body) => {
    const { state, cookie } = await signIn(service);
    const cb = await service.callback({ state, code: upstream }, cookie);
    return service.token({ grant_type: 'authorization_code', code: new URL(cb.headers.Location).searchParams.get('code'), code_verifier: VERIFIER, redirect_uri: LOOP, ...body });
  };
  assert.equal((await redeem('u', { code_verifier: 'other' })).status, 400);
  assert.equal((await redeem('u', { code_verifier: undefined })).status, 400);
  assert.equal((await redeem('u', { redirect_uri: 'http://127.0.0.1:1/x' })).status, 400);
  assert.equal((await redeem('u', { grant_type: 'password' })).status, 400);
  assert.equal((await redeem('bad', {})).status, 400);
  assert.equal((await service.token(undefined)).status, 400);
});

test('https callbacks get pinned consent and same-origin continuation then go to Cognito', async () => {
  const { service } = make();
  const res = service.authorize(query('https://claude.ai/cb'));
  assert.equal(res.status, 200);
  assert.match(res.headers['Set-Cookie'], /SameSite=Strict/);
  assert.equal(res.headers['Cache-Control'], 'no-store');
  assert.match(res.html, /<main data-kind="consent">/);
  assert.match(res.html, /<strong>claude\.ai<\/strong> is asking to use Palazzo as you\./);
  assert.doesNotMatch(res.html, /<script|<form|<input/i);
  assert.doesNotMatch(res.html, /(?:src|href)=["']https?:/i);
  const continuation = /href="\/oauth\/consent\?continue=([A-Za-z0-9_-]+)"/.exec(res.html)[1];
  const cookie = cookieOf(res);
  const body = service.continuations.get(continuation).body;
  assert.equal(service.consent({ ...body, mac: 'x'.repeat(43) }, cookie).status, 400);
  assert.equal(service.consent(body, undefined).status, 400);
  assert.equal(service.consent({ ...body, bind: 'other' }, cookie).status, 400);
  assert.equal(service.consent({ ...body, pending: undefined }, cookie).status, 400);
  const go = service.continueConsent(continuation, cookie);
  assert.equal(go.status, 303);
  assert.equal(service.continueConsent(continuation, cookie).status, 400);
  const state = new URL(go.headers.Location).searchParams.get('state');
  const cb = await service.callback({ state, code: 'c' }, cookieOf(go));
  assert.equal(new URL(cb.headers.Location).origin, 'https://claude.ai');
});

test('the stores are bounded', async () => {
  const { service } = make();
  for (let i = 0; i < STORE_MAX + 5; i++) service.authorize(query(LOOP));
  assert.equal(service.pending.size, STORE_MAX);
});

test('consent continuations are bounded and expire with the pending sign-ins', () => {
  const { service, clock } = make();
  for (let i = 0; i < STORE_MAX + 5; i++) service.authorize(query('https://claude.ai/cb'));
  assert.equal(service.continuations.size, STORE_MAX);
  clock.t += 10 * 60_000;
  service.authorize(query('https://claude.ai/cb'));
  assert.equal(service.continuations.size, 1);
});

test('the default Cognito exchange posts the code and reads the access token', async (t) => {
  const { cognitoExchange } = require('../dist/mcp/mcp-oauth');
  const seen = [];
  const answers = [{ ok: true, json: async () => ({ access_token: 'a.b.c' }) }, { ok: false, json: async () => ({}) }];
  t.mock.method(globalThis, 'fetch', async (url, init) => { seen.push([String(url), String(init.body)]); return answers.shift(); });
  const exchange = cognitoExchange({ domain: 'auth.example.test', clientId: 'abc' });
  assert.equal(await exchange('c1', 'https://x/cb'), 'a.b.c');
  assert.match(seen[0][0], /^https:\/\/auth\.example\.test\/oauth2\/token$/);
  assert.match(seen[0][1], /code=c1/);
  await assert.rejects(exchange('c2', 'https://x/cb'), /upstream exchange failed/);
});

test('expired pending entries are purged on the next insert and state is optional', () => {
  const { service, clock } = make();
  service.authorize(query(LOOP));
  clock.t += 11 * 60 * 1000;
  const res = service.authorize(query(LOOP, { state: undefined }));
  assert.equal(res.status, 303);
  assert.equal(service.pending.size, 1);
});

test('without owner-supplied Cognito settings authorize fails closed with 503', () => {
  const service = new McpOAuthService(new McpMetrics(), undefined, Date.now, undefined);
  const res = service.authorize(query(LOOP));
  assert.equal(res.status, 503);
  assert.equal(res.headers.Location, undefined);
});

test('cognitoFromEnv requires a well-formed domain and client id', () => {
  const { cognitoFromEnv } = require('../dist/mcp/mcp-oauth');
  assert.equal(cognitoFromEnv({}), undefined);
  assert.equal(cognitoFromEnv({ COGNITO_DOMAIN: 'evil/x', COGNITO_CLIENT_ID: 'abc' }), undefined);
  assert.deepEqual(cognitoFromEnv({ COGNITO_DOMAIN: 'https://a.example.test/', COGNITO_CLIENT_ID: 'abc' }), { domain: 'a.example.test', clientId: 'abc' });
});

test('https consent response sends Referrer-Policy no-referrer', () => {
  const { service } = make();
  const res = service.authorize(query('https://claude.ai/cb'));
  assert.equal(res.status, 200);
  assert.equal(res.headers['Referrer-Policy'], 'no-referrer');
});

test('default upstream exchange posts to Cognito (fetch mocked) and fails closed on error', async () => {
  const cognito = { domain: 'auth.example.test', clientId: 'abc123' };
  const original = globalThis.fetch;
  const calls = [];
  try {
    globalThis.fetch = async (url, init) => { calls.push([url, init]); return { ok: true, json: async () => ({ access_token: 'tok' }) }; };
    const service = new McpOAuthService(new McpMetrics(), undefined, Date.now, cognito);
    assert.equal(await service.exchange('code', 'https://x.test/oauth/callback'), 'tok');
    assert.equal(calls[0][0], 'https://auth.example.test/oauth2/token');
    globalThis.fetch = async () => ({ ok: false, json: async () => ({}) });
    await assert.rejects(service.exchange('code', 'https://x.test/oauth/callback'), /upstream exchange failed/);
    const bare = new McpOAuthService(new McpMetrics(), undefined, Date.now, undefined);
    await assert.rejects(bare.exchange('c', 'r'), /not configured/);
  } finally {
    globalThis.fetch = original;
  }
});

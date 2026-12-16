// Real-socket check of the OAuth sign-in proxy routes through Fastify. Recorded only: no workflow runs *.http.spec.js.
// Cognito's token exchange is mocked; the clock is the real one because these checks do not wait on TTLs.
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const test = require('node:test');
const { Module } = require('@nestjs/common');
const { NestFactory } = require('@nestjs/core');
const { FastifyAdapter } = require('@nestjs/platform-fastify');
const { McpController } = require('../dist/mcp/mcp.controller');
const { McpAuthService } = require('../dist/mcp/mcp-auth');
const { McpMetrics } = require('../dist/mcp/mcp-metrics');
const { McpOAuthService, PUBLIC_ORIGIN } = require('../dist/mcp/mcp-oauth');

const VERIFIER = 'verifier-verifier-verifier-verifier-1234';
const CHALLENGE = crypto.createHash('sha256').update(VERIFIER).digest('base64url');
const LOOP = 'http://127.0.0.1:5555/cb';

async function boot() {
  const metrics = new McpMetrics();
  const exchanged = [];
  class Testing {}
  Module({
    controllers: [McpController],
    providers: [
      { provide: McpMetrics, useValue: metrics },
      { provide: McpAuthService, useValue: new McpAuthService({ authorize: async () => ({ decision: 'deny' }) }, metrics) },
      { provide: McpOAuthService, useValue: new McpOAuthService(metrics, async (code, uri) => { exchanged.push([code, uri]); return 'a.b.c'; }, Date.now, { domain: 'auth.example.test', clientId: 'abc123' }) },
      { provide: 'MCP_PLAYBACK', useValue: { programId: () => 'p1', state: () => ({}), queueSong: async () => ({}), queueJingle: async () => ({}) } },
      { provide: 'MCP_LOGGER', useValue: { log() {} } },
    ],
  })(Testing);
  const app = await NestFactory.create(Testing, new FastifyAdapter(), { logger: false });
  await app.listen(0, '127.0.0.1');
  const { port } = app.getHttpServer().address();
  return { base: `http://127.0.0.1:${port}`, exchanged, close: () => app.close() };
}

const cookieOf = (res) => res.headers.getSetCookie().find((c) => c.startsWith('palazzo_oauth_bind=')).split(';')[0];
const authorizeUrl = (base, redirect_uri, extra = '') =>
  `${base}/oauth/authorize?response_type=code&code_challenge_method=S256&code_challenge=${CHALLENGE}&state=s1&redirect_uri=${encodeURIComponent(redirect_uri)}${extra}`;

test('real socket: discovery documents point at the public origin', async () => {
  const { base, close } = await boot();
  try {
    const pr = await (await fetch(`${base}/.well-known/oauth-protected-resource`)).json();
    assert.equal(pr.resource, `${PUBLIC_ORIGIN}/mcp`);
    const as = await (await fetch(`${base}/.well-known/oauth-authorization-server`)).json();
    assert.equal(as.token_endpoint, `${PUBLIC_ORIGIN}/oauth/token`);
  } finally {
    await close();
  }
});

test('real socket: register accepts a loopback callback and an unlisted host is 400 at register and authorize', async () => {
  const { base, close } = await boot();
  try {
    const ok = await fetch(`${base}/register`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ redirect_uris: [LOOP] }) });
    assert.equal(ok.status, 201);
    const bad = await fetch(`${base}/register`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ redirect_uris: ['https://evil.example/cb'] }) });
    assert.equal(bad.status, 400);
    const unlisted = await fetch(authorizeUrl(base, 'https://evil.example/cb'), { redirect: 'manual' });
    assert.equal(unlisted.status, 400);
  } finally {
    await close();
  }
});

test('real socket: loopback authorize is a 303 to Cognito with the service callback; an unbound callback is 400', async () => {
  const { base, close } = await boot();
  try {
    const started = await fetch(authorizeUrl(base, LOOP), { redirect: 'manual' });
    assert.equal(started.status, 303);
    const cognito = new URL(started.headers.get('location'));
    assert.equal(cognito.host, 'auth.example.test');
    assert.equal(cognito.searchParams.get('redirect_uri'), `${PUBLIC_ORIGIN}/oauth/callback`);
    const unbound = await fetch(`${base}/oauth/callback?state=${cognito.searchParams.get('state')}&code=up`, { redirect: 'manual' });
    assert.equal(unbound.status, 400);
  } finally {
    await close();
  }
});

test('real socket: the full loopback flow exchanges one PKCE-bound code once; a replay fails', async () => {
  const { base, exchanged, close } = await boot();
  try {
    const started = await fetch(authorizeUrl(base, LOOP), { redirect: 'manual' });
    const cookie = cookieOf(started);
    const state = new URL(started.headers.get('location')).searchParams.get('state');
    const cb = await fetch(`${base}/oauth/callback?state=${state}&code=up1`, { redirect: 'manual', headers: { Cookie: cookie } });
    assert.equal(cb.status, 303);
    const target = new URL(cb.headers.get('location'));
    assert.equal(target.origin + target.pathname, LOOP);
    assert.equal(target.searchParams.get('state'), 's1');
    const code = target.searchParams.get('code');
    const form = (fields) => ({ method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(fields) });
    const redeem = { grant_type: 'authorization_code', code, code_verifier: VERIFIER, redirect_uri: LOOP };
    const ok = await fetch(`${base}/oauth/token`, form(redeem));
    assert.equal(ok.status, 200);
    assert.equal((await ok.json()).access_token, 'a.b.c');
    assert.deepEqual(exchanged, [['up1', `${PUBLIC_ORIGIN}/oauth/callback`]]);
    const replay = await fetch(`${base}/oauth/token`, form(redeem));
    assert.equal(replay.status, 400);
  } finally {
    await close();
  }
});

// Real-socket check of POST/GET/DELETE /mcp through Fastify. Recorded only: no workflow runs *.http.spec.js.
// Authorize, playback and the logger are mocked; nothing here reaches a database, cache or network service.
const assert = require('node:assert/strict');
const test = require('node:test');
const { Module } = require('@nestjs/common');
const { NestFactory } = require('@nestjs/core');
const { FastifyAdapter } = require('@nestjs/platform-fastify');
const { McpController } = require('../dist/mcp/mcp.controller');
const { McpAuthService } = require('../dist/mcp/mcp-auth');
const { McpMetrics } = require('../dist/mcp/mcp-metrics');
const { McpOAuthService } = require('../dist/mcp/mcp-oauth');

const JWT = 'aaa.bbb.ccc';
const MALFORMED = 'pmp_pat_short';

async function boot(decision = { decision: 'allow', subject: 'u1' }) {
  const seen = [];
  const metrics = new McpMetrics();
  const state = { programId: 'p1', actualState: 'ready', playback: {} };
  class Testing {}
  Module({
    controllers: [McpController],
    providers: [
      { provide: McpMetrics, useValue: metrics },
      { provide: McpAuthService, useValue: new McpAuthService({ authorize: async (c, k) => { seen.push([c, k]); return decision; } }, metrics) },
      { provide: McpOAuthService, useValue: new McpOAuthService(metrics, async () => 'a.b.c', Date.now, { domain: 'auth.example.test', clientId: 'abc123' }) },
      { provide: 'MCP_PLAYBACK', useValue: { programId: () => 'p1', state: () => state, queueSong: async () => ({}), queueJingle: async () => ({}) } },
      { provide: 'MCP_LOGGER', useValue: { log() {} } },
    ],
  })(Testing);
  const app = await NestFactory.create(Testing, new FastifyAdapter(), { logger: false });
  await app.listen(0, '127.0.0.1');
  const { port } = app.getHttpServer().address();
  return { base: `http://127.0.0.1:${port}`, seen, close: () => app.close() };
}

const MCP_HEADERS = { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' };

test('real socket: no credential and a malformed PAT are 401 and never reach Authorize', async () => {
  const { base, seen, close } = await boot();
  try {
    const none = await fetch(`${base}/mcp`, { method: 'POST', headers: MCP_HEADERS, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) });
    assert.equal(none.status, 401);
    assert.match(none.headers.get('www-authenticate'), /Bearer/);
    const pat = await fetch(`${base}/mcp`, { method: 'POST', headers: { ...MCP_HEADERS, Authorization: `Bearer ${MALFORMED}` }, body: '{}' });
    assert.equal(pat.status, 401);
    assert.equal(seen.length, 0);
  } finally {
    await close();
  }
});

test('real socket: an allowed JWT lists the tools over Streamable HTTP in JSON mode', async () => {
  const { base, seen, close } = await boot();
  try {
    const res = await fetch(`${base}/mcp`, { method: 'POST', headers: { ...MCP_HEADERS, Authorization: `Bearer ${JWT}` }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) });
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type'), /application\/json/);
    const body = await res.json();
    assert.deepEqual(body.result.tools.map((t) => t.name), ['list_programs', 'get_now_playing', 'get_health', 'queue_song', 'queue_jingle']);
    assert.deepEqual(seen, [[JWT, 'palazzo:programs:read']]);
  } finally {
    await close();
  }
});

test('real socket: a deny is 403 naming the key; undecidable is 503 with Retry-After 5', async () => {
  for (const [decision, status] of [[{ decision: 'deny' }, 403], [{ decision: 'undecidable' }, 503]]) {
    const { base, close } = await boot(decision);
    try {
      const res = await fetch(`${base}/mcp`, { method: 'POST', headers: { ...MCP_HEADERS, Authorization: `Bearer ${JWT}` }, body: '{}' });
      assert.equal(res.status, status);
      if (status === 403) assert.match(await res.text(), /palazzo:programs:read/);
      else assert.equal(res.headers.get('retry-after'), '5');
    } finally {
      await close();
    }
  }
});

test('real socket: ten failed sign-ins from one address give 429', async () => {
  const { base, close } = await boot();
  try {
    for (let i = 0; i < 10; i++) {
      const res = await fetch(`${base}/mcp`, { method: 'POST', headers: MCP_HEADERS, body: '{}' });
      assert.equal(res.status, 401);
    }
    const limited = await fetch(`${base}/mcp`, { method: 'POST', headers: MCP_HEADERS, body: '{}' });
    assert.equal(limited.status, 429);
  } finally {
    await close();
  }
});

test('real socket: GET text/html is the no-store connect page; other GET and DELETE are 405', async () => {
  const { base, close } = await boot();
  try {
    const page = await fetch(`${base}/mcp`, { headers: { Accept: 'text/html,application/xhtml+xml' } });
    assert.equal(page.status, 200);
    assert.match(page.headers.get('content-type'), /^text\/html/);
    assert.equal(page.headers.get('cache-control'), 'no-store');
    assert.match(await page.text(), /custom connector/);
    assert.equal((await fetch(`${base}/mcp`, { headers: { Accept: 'application/json' } })).status, 405);
    assert.equal((await fetch(`${base}/mcp`, { method: 'DELETE' })).status, 405);
  } finally {
    await close();
  }
});

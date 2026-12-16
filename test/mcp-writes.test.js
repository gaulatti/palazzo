const assert = require('node:assert/strict');
const test = require('node:test');
const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const { InMemoryTransport } = require('@modelcontextprotocol/sdk/inMemory.js');
const { McpToolsFactory } = require('../dist/mcp/mcp-tools');
const { McpAuthService } = require('../dist/mcp/mcp-auth');
const { McpMetrics } = require('../dist/mcp/mcp-metrics');
const { createPlayback, idempotencyKey } = require('../dist/mcp/mcp.module');

const STATE = { programId: 'p1', actualState: 'ready', playback: {} };

async function setup({ kind = 'jwt', decision = { decision: 'allow', subject: 'u1' } } = {}) {
  const calls = [];
  const logs = [];
  const metrics = new McpMetrics();
  const playback = {
    programId: () => 'p1', state: () => STATE,
    queueSong: async (...a) => { calls.push(['song', ...a]); return { ok: true }; },
    queueJingle: async (...a) => { calls.push(['jingle', ...a]); if (a[1] === 'boom') throw new Error('bad'); return { ok: true }; },
  };
  const auth = new McpAuthService({ authorize: async () => decision }, metrics);
  const factory = new McpToolsFactory(playback, auth, metrics, { log: (r) => logs.push(r) }, 'addr');
  const server = factory.createServer({ credential: 'a.b.c', kind, subject: 'u1' });
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 't', version: '1' });
  await Promise.all([server.connect(a), client.connect(b)]);
  const call = async (name, args) => JSON.parse((await client.callTool({ name, arguments: args })).content[0].text);
  return { client, call, calls, logs, metrics, factory };
}

test('dry_run omitted changes nothing and returns the exact change and confirm text', async () => {
  const { call, calls, logs } = await setup();
  const out = await call('queue_song', { url: 'http://x/a.mp3', playbackId: 'pb1' });
  assert.equal(out.dry_run, true);
  assert.deepEqual(out.change, { tool: 'queue_song', url: 'http://x/a.mp3', playbackId: 'pb1' });
  assert.equal(out.confirm, 'queue_song pb1 http://x/a.mp3 null null');
  assert.deepEqual([calls.length, logs.length], [0, 0]);
  const jingle = await call('queue_jingle', { url: 'u', playbackId: 'p', dry_run: true });
  assert.equal(jingle.dry_run, true);
  assert.equal(jingle.confirm, 'queue_jingle p u');
  assert.deepEqual([calls.length, logs.length], [0, 0]);
});

test('dry_run false with the exact confirm calls the shared method once and audits', async () => {
  const { call, calls, logs, metrics } = await setup();
  const out = await call('queue_song', { url: 'http://x/a.mp3', playbackId: 'pb1', title: 'T', artist: 'A', dry_run: false, confirm: 'queue_song pb1 http://x/a.mp3 "T" "A"' });
  assert.equal(out.applied, true);
  assert.deepEqual(calls, [['song', 'http://x/a.mp3', 'pb1', 'T', 'A']]);
  assert.deepEqual(logs, [{ event: 'audit', via: 'mcp', caller: 'u1', tool: 'queue_song', playbackId: 'pb1' }]);
  const jingle = await call('queue_jingle', { url: 'u', playbackId: 'p', dry_run: false, confirm: 'queue_jingle p u' });
  assert.equal(jingle.applied, true);
  assert.equal(calls.length, 2);
  assert.equal(logs.length, 2);
  assert.match(metrics.render(), /palazzo_mcp_tool_calls_total\{tool="queue_song",result="ok"\} 1/);
});

test('the write reaches the REST code path once: one StreamService song or instant and one audit record', async () => {
  const seen = [];
  const lifecycle = {
    programId: 'p1', getState: () => STATE, assertProgram: () => seen.push('assert'),
    startFromPlaybackCommand: () => seen.push('start'), requireReady: () => seen.push('ready'),
  };
  const stream = {
    engineReady: async () => seen.push('engine'),
    playProgramSong: async (programId, key, data) => { seen.push(['song', programId, key, data.song.url]); return { accepted: true }; },
    playInstant: async (data) => { seen.push(['instant', data.playbackRequestId]); return { accepted: true }; },
  };
  const logs = [];
  const metrics = new McpMetrics();
  const auth = new McpAuthService({ authorize: async () => ({ decision: 'allow', subject: 'u1' }) }, metrics);
  const factory = new McpToolsFactory(createPlayback(lifecycle, stream), auth, metrics, { log: (r) => logs.push(r) }, 'addr');
  const caller = { credential: 'a.b.c', kind: 'jwt', subject: 'u1' };

  const song = await factory.run(caller, 'queue_song', { url: 'https://x/a.mp3', playbackId: 'pb9', dry_run: false, confirm: 'queue_song pb9 https://x/a.mp3 null null' });
  assert.equal(song.result, 'ok');
  assert.deepEqual(seen.filter(Array.isArray), [['song', 'p1', idempotencyKey('pb9'), 'https://x/a.mp3']]);
  assert.equal(logs.length, 1);

  const jingle = await factory.run(caller, 'queue_jingle', { url: 'https://x/j.mp3', playbackId: 'pb10', dry_run: false, confirm: 'queue_jingle pb10 https://x/j.mp3' });
  assert.equal(jingle.result, 'ok');
  assert.deepEqual(seen.filter(Array.isArray).at(-1), ['instant', 'pb10']);
  assert.equal(seen.filter(Array.isArray).length, 2);
  assert.equal(logs.length, 2);
  assert.deepEqual(logs[1], { event: 'audit', via: 'mcp', caller: 'u1', tool: 'queue_jingle', playbackId: 'pb10' });
});

test('any other confirm text is refused_confirmation with no call', async () => {
  const { call, calls, logs } = await setup();
  for (const extra of [{ confirm: 'yes' }, {}, { dry_run: 'false', confirm: 'queue_song pb1 u' }]) {
    const out = await call('queue_song', { url: 'u', playbackId: 'pb1', dry_run: extra.dry_run ?? false, ...(extra.confirm ? { confirm: extra.confirm } : {}) });
    assert.equal(out.error, 'refused_confirmation');
  }
  assert.equal(calls.length, 0);
  assert.equal(logs.length, 0);
});

test('a PAT on a write is refused_token with no call and no Authorize decision', async () => {
  const authorized = [];
  const metrics = new McpMetrics();
  const auth = new McpAuthService({ authorize: async (c, k) => { authorized.push([c, k]); return { decision: 'allow', subject: 'u1' }; } }, metrics);
  const calls = [];
  const factory = new McpToolsFactory({ state: () => STATE, queueSong: async (...a) => calls.push(a), queueJingle: async () => ({}) }, auth, metrics, { log() {} }, 'addr');
  const out = await factory.run({ credential: 'pmp_pat_x', kind: 'pat', subject: 'u1' }, 'queue_song', { url: 'u', playbackId: 'p', dry_run: false, confirm: 'queue_song p u null null' });
  assert.equal(out.result, 'refused_token');
  assert.equal(out.payload.error, 'refused_token');
  assert.equal(calls.length, 0);
  assert.equal(authorized.length, 0);
});

test('a PAT on a dry run is still refused_token and makes no call', async () => {
  const { call, calls } = await setup({ kind: 'pat' });
  const out = await call('queue_jingle', { url: 'u', playbackId: 'p' });
  assert.equal(out.error, 'refused_token');
  assert.equal(calls.length, 0);
});

test('one item per call, required fields, deny and upstream failure', async () => {
  const { call, calls } = await setup();
  assert.equal((await call('queue_song', { items: [{}], url: 'u', playbackId: 'p' })).error, 'one item per call');
  assert.equal((await call('queue_song', { url: ['a', 'b'], playbackId: 'p' })).error, 'one item per call');
  assert.equal((await call('queue_song', { url: '', playbackId: 'p' })).error, 'url and playbackId are required');
  assert.equal((await call('queue_jingle', { url: 'u', playbackId: 'boom', dry_run: false, confirm: 'queue_jingle boom u' })).error, 'failed');
  assert.equal(calls.length, 1);
  const denied = await setup({ decision: { decision: 'deny' } });
  const out = await denied.call('queue_song', { url: 'u', playbackId: 'p' });
  assert.match(out.message, /palazzo:playback:write/);
  assert.equal(denied.calls.length, 0);
});

test('non-string fields and non-Error failures are handled', async () => {
  const { call } = await setup();
  assert.equal((await call('queue_song', { url: 5, playbackId: 7 })).error, 'url and playbackId are required');
  const factory = new McpToolsFactory(
    { state: () => STATE, queueSong: async () => { throw 'plain'; }, queueJingle: async () => ({}) },
    new McpAuthService({ authorize: async () => ({ decision: 'allow', subject: 'u1' }) }, new McpMetrics()),
    new McpMetrics(), { log() {} }, 'a');
  const out = await factory.run({ credential: 'a.b.c', kind: 'jwt', subject: 'u1' }, 'queue_song', { url: 'u', playbackId: 'p', dry_run: false, confirm: 'queue_song p u null null' });
  assert.equal(out.payload.message, 'failed');
});

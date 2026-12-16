const assert = require('node:assert/strict');
const test = require('node:test');
const { McpController, prefersHtml } = require('../dist/mcp/mcp.controller');
const { McpAuthService } = require('../dist/mcp/auth');
const { McpMetrics } = require('../dist/mcp/metrics');
const { McpOAuthService } = require('../dist/mcp/oauth');
const { createPlayback, parseForm } = require('../dist/mcp/mcp.module');

function reply() {
  const r = { status: undefined, headers: {}, body: undefined, hijacked: false, closeHandlers: [] };
  r.code = (s) => { r.status = s; return r; };
  r.header = (n, v) => { r.headers[n] = v; return r; };
  r.send = (b) => { r.body = b; return r; };
  r.hijack = () => { r.hijacked = true; };
  r.raw = { on: (_e, h) => r.closeHandlers.push(h) };
  return r;
}
function controller(decision = { decision: 'allow', subject: 'u' }, transport) {
  const metrics = new McpMetrics();
  const auth = new McpAuthService({ authorize: async () => decision }, metrics);
  const c = new McpController(auth, new McpOAuthService(metrics), {}, metrics, { log() {} });
  if (transport) c.createTransport = () => transport;
  return c;
}

test('GET with Accept text/html is the no-store connect page; other Accept is 405', () => {
  const c = controller();
  const ok = reply();
  c.connect('text/html,application/xhtml+xml', ok);
  assert.equal(ok.status, 200);
  assert.match(ok.headers['Content-Type'], /^text\/html/);
  assert.equal(ok.headers['Cache-Control'], 'no-store');
  for (const accept of [undefined, 'text/event-stream', 'application/json, text/html', 'text/event-stream, text/html']) {
    const r = reply();
    c.connect(accept, r);
    assert.equal(r.status, 405);
  }
  assert.equal(prefersHtml('text/html, application/json'), true);
});

test('DELETE is 405', () => {
  const r = reply();
  controller().remove(r);
  assert.equal(r.status, 405);
});

test('POST without a credential is 401 and a denied one is 403', async () => {
  const r = reply();
  await controller().post({ headers: {}, ip: '1' }, r, {});
  assert.equal(r.status, 401);
  const d = reply();
  await controller({ decision: 'deny' }).post({ headers: { authorization: 'Bearer a.b.c' }, ip: '1' }, d, {});
  assert.equal(d.status, 403);
  const u = reply();
  await controller({ decision: 'undecidable' }).post({ headers: { authorization: 'Bearer a.b.c' }, ip: '1' }, u, {});
  assert.equal(u.status, 503);
  assert.equal(u.headers['Retry-After'], '5');
});

test('an allowed POST hands the request to a fresh transport and cleans up on close', async () => {
  const seen = [];
  const transport = {
    onclose: undefined, start: async () => {}, send: async () => {}, close: async () => { seen.push('closed'); },
    handleRequest: async (req, res, body) => { seen.push(['handled', body]); },
  };
  const r = reply();
  await controller(undefined, transport).post({ headers: { authorization: 'Bearer a.b.c' }, ip: '1', raw: {} }, r, { jsonrpc: '2.0' });
  assert.equal(r.hijacked, true);
  assert.deepEqual(seen[0], ['handled', { jsonrpc: '2.0' }]);
  r.closeHandlers[0]();
  await new Promise((resolve) => setImmediate(resolve));
  assert.ok(seen.includes('closed'));
});

test('the default transport is stateless JSON mode', () => {
  const t = new McpController(null, null, null, null, null).createTransport();
  assert.equal(t._webStandardTransport.sessionIdGenerator, undefined);
  assert.equal(t._webStandardTransport._enableJsonResponse, true);
});

test('OAuth routes delegate and write status, headers and body', async () => {
  const c = controller();
  const routes = [];
  for (const call of [
    (r) => c.protectedResource(r),
    (r) => c.authorizationServer(r),
    (r) => c.register({ redirect_uris: ['http://127.0.0.1:1/cb'] }, r),
    (r) => c.authorize({ redirect_uri: 'https://evil.example/cb' }, r),
    (r) => c.consent({}, undefined, r),
    (r) => c.callback({}, undefined, r),
    (r) => c.token({}, r),
  ]) {
    const r = reply();
    await call(r);
    routes.push(r.status);
  }
  assert.deepEqual(routes, [200, 200, 201, 400, 400, 400, 400]);
});

test('the playback adapter calls the shared REST paths', async () => {
  const calls = [];
  const lifecycle = {
    programId: 'p1', getState: () => ({ s: 1 }), assertProgram: () => calls.push('assert'),
    startFromPlaybackCommand: () => calls.push('start'), requireReady: () => calls.push('ready'),
  };
  const stream = {
    engineReady: async () => calls.push('engine'),
    playProgramSong: async (id, key, data) => { calls.push(['song', id, key, data.song.url]); return 'song'; },
    playInstant: async (data) => { calls.push(['instant', data.playbackRequestId]); return 'instant'; },
  };
  const playback = createPlayback(lifecycle, stream);
  assert.equal(playback.programId(), 'p1');
  assert.deepEqual(playback.state(), { s: 1 });
  assert.equal(await playback.queueSong('u', 'pb', 't', 'a'), 'song');
  assert.equal(await playback.queueJingle('u', 'pb'), 'instant');
  assert.deepEqual(calls.filter(Array.isArray), [['song', 'p1', require('../dist/mcp/mcp.module').idempotencyKey('pb'), 'u'], ['instant', 'pb']]);
});

test('form bodies are parsed for the OAuth routes', () => {
  parseForm(null, 'a=1&b=2', (error, body) => assert.deepEqual([error, body], [null, { a: '1', b: '2' }]));
});

test('the module registers the form parser once and tolerates a missing adapter', () => {
  const { McpModule } = require('../dist/mcp/mcp.module');
  const added = [];
  const fastify = { hasContentTypeParser: () => added.length > 0, addContentTypeParser: (...a) => added.push(a) };
  const module = new McpModule({ httpAdapter: { getInstance: () => fastify } });
  module.onModuleInit();
  module.onModuleInit();
  assert.equal(added.length, 1);
  assert.equal(added[0][0], 'application/x-www-form-urlencoded');
  new McpModule({}).onModuleInit();
});

test('createPlayback queue_song passes the real StreamService validation and a bounded key', async () => {
  const { createPlayback, idempotencyKey } = require('../dist/mcp/mcp.module');
  const { StreamService } = require('../dist/stream/stream.service');
  const lifecycle = { programId: 'prog', assertProgram() {}, startFromPlaybackCommand() {} };
  const seen = [];
  const fake = {
    engineReady: async () => {},
    validateProgramAsset: StreamService.prototype.validateProgramAsset,
    playProgramSong(programId, key, data) {
      const song = this.validateProgramAsset(programId, data.song, 'song');
      seen.push([key, song.programId]);
      return { accepted: true };
    },
  };
  await createPlayback(lifecycle, fake).queueSong('https://x.test/a.mp3', 'p'.repeat(200), 'T', 'A');
  assert.equal(seen[0][1], 'prog');
  assert.ok(seen[0][0].length <= 200);
  assert.equal(idempotencyKey('a'), idempotencyKey('a'));
});

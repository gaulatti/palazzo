// gaulatti/palazzo#108: unit tests for the condell render role. Every dependency is faked: the Authorizer (no
// network), HTTP/2 sessions and servers (no socket), Liquidsoap's command channel, the filesystem and the clock.
const assert = require('node:assert/strict');
const test = require('node:test');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const http2 = require('node:http2');
const { CondellControl, CachedAuthorizer, CondellError } = require('../dist/stream/condell-control');
const { GrpcAuthorizer, UnconfiguredAuthorizer, AUTHORIZE_PATH } = require('../dist/stream/condell-authorizer');
const { LiquidsoapOrderOutputs, liquidsoapTarget } = require('../dist/stream/condell-render');
const { CondellServer, createCondellControl, dispatch, handleStream } = require('../dist/stream/condell-server');
const { StreamIdentity } = require('../dist/stream/condell-identity');
const { buildLiquidsoapScript } = require('../dist/stream/liquidsoap-script');
const { FillerStoreService } = require('../dist/stream/filler-store.service');
const { BroadcastLifecycleService } = require('../dist/stream/broadcast-lifecycle.service');
const { StreamController } = require('../dist/stream/stream.controller');
const { identityRelay } = require('./media-relay-stub');
const { encodeOrder, fakeAuthorizer, fakeRenderer, fakeClock, call, wire } = require('./condell-harness');

const config = (values) => ({ get: (key) => values[key] });
const order = (overrides = {}) => ({ stream_id: 'radio-1', role: 3, generation: 1, lease_seconds: 60, render: { radio_automation: { ref: 'palazzo' } }, outputs: [{ id: 'copa', url: 'rtmp://copa.test/radio', key: 'radio-1?key=SECRET' }], ...overrides });
const quiet = { log() {}, warn() {} };

function control(overrides = {}) {
  const clock = fakeClock();
  const renderer = fakeRenderer();
  const streams = [];
  const c = new CondellControl({ authorizer: fakeAuthorizer(), renderer, onStream: (s) => streams.push(s), logger: quiet, serviceVersion: 'v', outputHosts: [], now: () => clock.now, setTimer: clock.setTimer, clearTimer: clock.clearTimer, ...overrides });
  return { c, clock, renderer, streams };
}

test('#108-1: capabilities serve the render role, radio automation and one stream, with no token', async () => {
  const { c } = control();
  const caps = c.capabilities();
  assert.deepEqual({ contract: caps.contract, roles: caps.roles, maxStreams: caps.maxStreams, schemes: caps.outputSchemes }, { contract: 'condell/v1', roles: [3], maxStreams: 1, schemes: ['rtmp', 'rtmps', 'icecast'] });
  assert.equal((await call(c, 'Capabilities', undefined, Buffer.alloc(0))).code, 0);
});

test('#108-1: an engine failure leaves the order held as FAILED; a renewal pushes the outputs again', async () => {
  const { c, renderer, streams } = control();
  renderer.fail = true;
  const failed = await c.apply('tok-alice', wire.decodeApplyRequest(encodeOrder(order())));
  assert.equal(failed.state, 5);
  assert.equal(failed.outputs[0].lastError, 'engine-unavailable');
  renderer.fail = false;
  const live = await c.apply('tok-alice', wire.decodeApplyRequest(encodeOrder(order())));
  assert.equal(live.state, 3);
  assert.deepEqual(renderer.outputs, ['copa']);
  assert.deepEqual(streams, ['radio-1', 'radio-1']);
  assert.match(c.renderMetrics(), /palazzo_condell_order_active 1\npalazzo_condell_order_outputs 1|palazzo_condell_order_active 1/);
  assert.match(c.renderMetrics(), /palazzo_condell_requests_total\{rpc="apply",result="ok"\} 2/);
});

test('#108-1: a stale lease timer does nothing; a failed removal is logged and lease expiry releases the stream', async () => {
  const warnings = [];
  const renderer = fakeRenderer();
  renderer.clear = async () => { throw new Error('down'); };
  const { c, clock, streams } = control({ renderer, logger: { log() {}, warn: (m) => warnings.push(m) } });
  await c.apply('tok-alice', wire.decodeApplyRequest(encodeOrder(order())));
  const stale = clock.timers[0];
  await c.apply('tok-alice', wire.decodeApplyRequest(encodeOrder(order())));
  await stale.cb();
  assert.equal((await c.list('tok-alice', false)).length, 1);
  await clock.advance(60_000);
  assert.deepEqual(streams.at(-1), null);
  assert.match(warnings.join('\n'), /could not be removed/);
});

test('#108-3: an unexpected failure is INTERNAL, counted and audited without a token', async () => {
  const logs = [];
  const { c } = control({ authorizer: { authorize: async () => ({ authenticated: true, allowed: true, principalId: 'p' }) }, renderer: { sync: async () => {}, clear: async () => {} }, onStream: () => { throw new TypeError('boom'); }, logger: { log: (m) => logs.push(m), warn() {} } });
  await assert.rejects(c.apply('tok-x', wire.decodeApplyRequest(encodeOrder(order()))), (e) => e instanceof CondellError && e.code === 'INTERNAL');
  assert.ok(logs.every((line) => !line.includes('tok-x')));
  await assert.rejects(c.get('tok-x', 'bad id\nforged'), (e) => e.code === 'NOT_FOUND');
  assert.match(logs.at(-1), /stream=- /);
});

test('#108-3: allowed without a principal is refused; the default clock and timers are unref timeouts (mocked)', async (t) => {
  const c = new CondellControl({ authorizer: { authorize: async () => ({ authenticated: true, allowed: true, principalId: '' }) }, renderer: fakeRenderer(), onStream() {}, logger: quiet, serviceVersion: 'v', outputHosts: [] });
  await assert.rejects(c.list('t', false), (e) => e.code === 'PERMISSION_DENIED');
  // The defaults are exercised against mocked Date.now, setTimeout and clearTimeout: no real clock or timer is used.
  const timers = [];
  const cleared = [];
  t.mock.method(Date, 'now', () => 1_000_000);
  t.mock.method(globalThis, 'setTimeout', (callback, delayMs) => { const timer = { callback, delayMs, unrefed: false, unref() { timer.unrefed = true; return timer; } }; timers.push(timer); return timer; });
  t.mock.method(globalThis, 'clearTimeout', (timer) => { cleared.push(timer); });
  const defaults = new CondellControl({ authorizer: { authorize: async () => ({ authenticated: true, allowed: true, principalId: 'p' }) }, renderer: fakeRenderer(), onStream() {}, logger: quiet, serviceVersion: 'v', outputHosts: [] });
  const status = await defaults.apply('t', wire.decodeApplyRequest(encodeOrder(order())));
  assert.equal(status.leaseExpiresAt, new Date(1_000_000 + 60_000).toISOString());
  assert.deepEqual([timers.length, timers[0].delayMs, timers[0].unrefed], [1, 60_000, true]);
  await defaults.stop('t', 'radio-1', 1);
  assert.deepEqual(cleared, [timers[0]]);
});

test('#108-3: the decision cache keeps answers 30 s by token hash and permission, bounded, and never caches failures', async () => {
  let now = 0;
  let calls = 0;
  let fail = false;
  const cache = new CachedAuthorizer({ authorize: async () => { calls += 1; if (fail) throw new Error('x'); return { authenticated: true, allowed: true, principalId: 'p' }; } }, () => now);
  await cache.authorize('a', 'p1');
  await cache.authorize('a', 'p1');
  assert.equal(calls, 1);
  now = 30_000;
  fail = true;
  await assert.rejects(cache.authorize('a', 'p1'));
  fail = false;
  for (let i = 0; i < 1_001; i += 1) await cache.authorize(`t${i}`, 'p');
  assert.equal(calls, 1 + 1 + 1_001);
  assert.ok(new CachedAuthorizer({}) instanceof CachedAuthorizer);
});

function fakeSession({ status = '0', body, trailersOnly = false, error, hang = false } = {}) {
  const session = new EventEmitter();
  session.closed = 0; session.destroyed = 0;
  session.close = () => { session.closed += 1; };
  session.destroy = () => { session.destroyed += 1; };
  session.request = (headers) => {
    const request = new EventEmitter();
    session.headers = headers;
    request.end = (data) => {
      session.sent = data;
      if (hang) return;
      setImmediate(() => {
        if (error) { request.emit('error', error); return; }
        request.emit('response', trailersOnly ? { 'grpc-status': status } : {});
        if (body) request.emit('data', body);
        if (!trailersOnly) request.emit('trailers', { 'grpc-status': status });
        request.emit('end');
      });
    };
    return request;
  };
  return session;
}

test('#108-3: the Authorizer client sends Authorize over gRPC and reads the decision', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const answer = wire.frame(new wire.Writer().int(1, true).int(2, true).string(7, 'alice').finish());
  const session = fakeSession({ body: answer });
  const client = new GrpcAuthorizer('https://authorizer.test', 4, 1000, () => session);
  assert.deepEqual(await client.authorize('tok', 'condell:stream:apply'), { authenticated: true, allowed: true, principalId: 'alice' });
  assert.equal(session.headers[':path'], AUTHORIZE_PATH);
  const request = wire.decodeFields(wire.unframe(session.sent));
  assert.deepEqual([wire.readString(request, 1), wire.readString(request, 2), wire.readInt(request, 3)], ['tok', 'condell:stream:apply', 4]);
  await assert.rejects(new GrpcAuthorizer('u', 0, 1000, () => fakeSession({ status: '7', trailersOnly: true })).authorize('t', 'p'), /error status/);
  await assert.rejects(new GrpcAuthorizer('u', 0, 1000, () => fakeSession({ body: Buffer.from([1]) })).authorize('t', 'p'), /frame/);
  await assert.rejects(new GrpcAuthorizer('u', 0, 1000, () => fakeSession({ error: new Error('reset') })).authorize('t', 'p'), /reset/);
  const hung = fakeSession({ hang: true });
  const timeout = assert.rejects(new GrpcAuthorizer('u', 0, 5, () => hung).authorize('t', 'p'), /in time/);
  t.mock.timers.tick(5);
  await timeout;
  assert.equal(hung.destroyed, 1);
  await assert.rejects(new UnconfiguredAuthorizer().authorize(), /CONDELL_AUTHORIZER_URL/);
  assert.ok(new GrpcAuthorizer('http://127.0.0.1:1', 0));
});

test('#108-1: Liquidsoap targets: rtmp joins the key like OBS, icecast logs in as source; removal retries', async (t) => {
  assert.deepEqual(liquidsoapTarget({ id: 'a', url: 'rtmp://copa/radio/', key: 'radio-1?key=K' }), { id: 'a', kind: 'rtmp', url: 'rtmp://copa/radio/radio-1?key=K', host: '', port: 0, mount: '', password: '' });
  assert.equal(liquidsoapTarget({ id: 'a', url: 'rtmps://copa/radio', key: null }).url, 'rtmps://copa/radio');
  assert.deepEqual(liquidsoapTarget({ id: 'i', url: 'icecast://ice:8010/m%20x', key: 'pw' }), { id: 'i', kind: 'icecast', url: '', host: 'ice', port: 8010, mount: '/m x', password: 'pw' });
  assert.deepEqual([liquidsoapTarget({ id: 'i', url: 'icecast://ice/m', key: null }).port, liquidsoapTarget({ id: 'i', url: 'icecast://ice/m', key: null }).password], [8000, '']);
  const sent = [];
  let answers = ['ok', 'unchanged', 'invalid'];
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const outputs = new LiquidsoapOrderOutputs(async (payload) => { sent.push(JSON.parse(payload)); return `${answers.shift() ?? 'ok'}\n`; }, 10);
  await outputs.sync('tag', [{ id: 'a', url: 'rtmp://copa/radio', key: 'K' }]);
  await outputs.sync('tag', [{ id: 'a', url: 'rtmp://copa/radio', key: 'K' }]);
  await assert.rejects(outputs.clear(), /refused/);
  t.mock.timers.tick(10);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(sent.at(-1), { tag: '', outputs: [] });
  answers = ['invalid'];
  await assert.rejects(outputs.clear());
  await outputs.sync('t2', []);
  t.mock.timers.tick(100);
  assert.equal(sent.length, 6);
  assert.ok(new LiquidsoapOrderOutputs(async () => 'ok'));
});

test('#108-1/#108-4: the script adds order outputs at run time and keeps the embedded Icecast and HLS outputs', () => {
  const script = buildLiquidsoapScript({ telnetPort: 1, icecastPort: 8000, icecastPassword: 'p', mount: '/stream', streamName: 'P', genre: 'G', bitrate: 96, fillerPlaylistPath: '/f', songRequestTimeoutMs: 29000 });
  assert.match(script, /icecast_output = output\.icecast\(/);
  assert.match(script, /output\.file\.hls\(/);
  assert.match(script, /"order_outputs",/);
  assert.match(script, /output\.url\(id="order_#\{target\.id\}", url=target\.url, %ffmpeg\(format="flv", %audio\(codec="aac", channels=2, samplerate=44100/);
  assert.match(script, /%mp3\(bitrate=96\), host=target\.host/);
  assert.match(script, /o\.shutdown\(\)/);
  assert.ok(script.indexOf('output.file.hls(') < script.indexOf('order_outputs_tag'));
  assert.doesNotMatch(script, /log\.[a-z]+\([^)]*target/);
});

test('#108-1: the gRPC transport refuses non-gRPC requests, unknown methods, bad frames and oversized bodies', async () => {
  const { c } = control();
  const stream = new EventEmitter();
  let responded;
  stream.respond = (h) => { responded = h; };
  handleStream(c, stream, { ':method': 'GET', ':path': '/x' });
  assert.equal(responded[':status'], 415);
  assert.equal((await call(c, 'Nope', 'tok-alice', Buffer.alloc(0))).code, 12);
  assert.equal((await call(c, 'Apply', 'tok-alice', Buffer.from([0xff]))).code, 3);
  assert.equal((await call(c, 'List', 'tok-alice', Buffer.alloc(0), { ':path': '/other.Service/List' })).code, 12);
  assert.equal((await call(c, 'List', 'tok-alice', Buffer.alloc(2 << 20))).code, 3);
  await assert.rejects(dispatch(c, 'Nope', '', Buffer.alloc(0)), /unknown method/);
  const internal = { capabilities: () => { throw new Error('x'); } };
  assert.equal((await call(internal, 'Capabilities', undefined, Buffer.alloc(0))).code, 13);
  for (const fail of [false, true]) {
    const gone = new EventEmitter();
    gone.destroyed = true;
    gone.respond = () => assert.fail('a reset stream gets no answer');
    handleStream(fail ? internal : c, gone, { ':method': 'POST', ':path': '/condell.v1.StreamControl/Capabilities', 'content-type': 'application/grpc' });
    gone.emit('error', new Error('reset'));
    gone.emit('data', wire.frame(Buffer.alloc(0)));
    gone.emit('end');
  }
  await new Promise((resolve) => setImmediate(resolve));
});

test('#108-1: the wire codec refuses malformed messages and reads signed int64 and unknown fields', () => {
  for (const bad of [[0x80], Array(11).fill(0x80).concat([0]), [0x00, 0x00], [0x0b], [0x0a, 0x05], [0x09, 1], [0x0d, 1]]) {
    assert.throws(() => wire.decodeFields(Buffer.from(bad)), wire.WireError);
  }
  const f = wire.decodeFields(Buffer.concat([new wire.Writer().int(1, -2).string(2, 'x').finish(), Buffer.from([0x19, 1, 2, 3, 4, 5, 6, 7, 8, 0x25, 1, 2, 3, 4])]));
  assert.equal(wire.readInt(f, 1), -2);
  assert.throws(() => wire.readString(f, 1), /wire type/);
  assert.throws(() => wire.readStrings(f, 1), /wire type/);
  assert.throws(() => wire.readMessages(f, 1), /wire type/);
  assert.equal(wire.readMessage(f, 9), null);
  assert.deepEqual(wire.readStrings(f, 9), []);
  assert.deepEqual(wire.decodeApplyRequest(Buffer.alloc(0)).spec, 'none');
  assert.throws(() => wire.unframe(Buffer.from([1, 0, 0, 0, 0])), /frame/);
});

test('#108-1: CondellServer listens on its port, plain or TLS, logs listener failures and closes', (t) => {
  const made = [];
  const fake = () => { const s = new EventEmitter(); s.listen = (port, host, cb) => { s.bound = [port, host]; cb(); }; s.close = () => { s.closed = true; }; made.push(s); return s; };
  const { c } = control();
  const plain = new CondellServer(config({}), c);
  plain.factories = { plain: fake, secure: (cert, key) => { const s = fake(); s.tls = [String(cert), String(key)]; return s; }, readFile: (p) => Buffer.from(`file:${p}`) };
  plain.onModuleInit();
  assert.deepEqual(made[0].bound, [50051, '0.0.0.0']);
  made[0].emit('error', new Error('EADDRINUSE'));
  const stream = new EventEmitter();
  stream.respond = (h) => { stream.h = h; };
  made[0].emit('stream', stream, { ':method': 'GET' });
  assert.equal(stream.h[':status'], 415);
  plain.onModuleDestroy();
  plain.onModuleDestroy();
  assert.equal(made[0].closed, true);
  const tls = new CondellServer(config({ CONDELL_GRPC_PORT: '7000', CONDELL_GRPC_HOST: '127.0.0.1', CONDELL_TLS_CERT_FILE: 'c', CONDELL_TLS_KEY_FILE: 'k' }), c);
  tls.factories = plain.factories;
  tls.onModuleInit();
  assert.deepEqual([made[1].bound, made[1].tls], [[7000, '127.0.0.1'], ['file:c', 'file:k']]);
  for (const values of [{ CONDELL_GRPC_PORT: 'x' }, { CONDELL_GRPC_PORT: '70000' }, { CONDELL_GRPC_PORT: '-1' }, { CONDELL_TLS_CERT_FILE: 'c' }]) {
    assert.throws(() => new CondellServer(config(values), c).onModuleInit(), /CONDELL_/);
  }
  // The default factories delegate to node:http2 and node:fs, both mocked here: no server is built and no file is read.
  const plainServer = {};
  const secureServer = {};
  const secureOptions = [];
  const readPaths = [];
  t.mock.method(http2, 'createServer', () => plainServer);
  t.mock.method(http2, 'createSecureServer', (options) => { secureOptions.push(options); return secureServer; });
  t.mock.method(fs, 'readFileSync', (path) => { readPaths.push(path); return Buffer.from(`file:${path}`); });
  const defaults = new CondellServer(config({}), c).factories;
  assert.equal(defaults.plain(), plainServer);
  assert.equal(String(defaults.readFile('/etc/condell/cert')), 'file:/etc/condell/cert');
  assert.deepEqual(readPaths, ['/etc/condell/cert']);
  const cert = Buffer.from('x');
  const key = Buffer.from('y');
  assert.equal(defaults.secure(cert, key), secureServer);
  assert.deepEqual(secureOptions, [{ cert, key }]);
});

test('#108-2: the order stream id names the lifecycle and filler store; PROGRAM_ID is the no-order default', async (t) => {
  const made = [];
  t.mock.method(fsp, 'mkdir', async (path) => { made.push(String(path)); });
  t.mock.method(fsp, 'readdir', async () => []);
  for (const values of [{ PROGRAM_ID: 'program-one' }, {}]) {
    const identity = new StreamIdentity(config(values));
    const store = new FillerStoreService(config({ RADIO_FILLER_STORE_DIR: '/store', ...values }), identityRelay, identity);
    const sent = [];
    const control = createCondellControl(config({ CONDELL_OUTPUT_HOSTS: ' A.test ,', CONDELL_AUTHORIZER_URL: 'http://authorizer:50087', CONDELL_TEAM_ID: '1' }), { sendOrderOutputs: async (p) => { sent.push(p); return 'ok'; } }, identity, store);
    assert.equal(control.capabilities().serviceVersion, 'development');
    const lifecycle = new BroadcastLifecycleService(config({ LIFECYCLE_TRANSITION_TIMEOUT_MS: '5', ...values }), {}, {}, {}, identity);
    assert.equal(lifecycle.programId, values.PROGRAM_ID ?? '');
    const options = control.options;
    options.onStream('radio-9');
    options.onStream('radio-9');
    assert.equal(lifecycle.programId, 'radio-9');
    assert.doesNotThrow(() => lifecycle.assertProgram('radio-9'));
    await store.useCurrentStream();
    assert.match(made.at(-1), new RegExp(require('node:crypto').createHash('sha256').update('radio-9').digest('hex')));
    options.onStream(null);
    assert.equal(lifecycle.programId, values.PROGRAM_ID ?? '');
    await options.renderer.sync('t', []);
    assert.match(sent[0], /^\{"tag":"t"/);
    assert.deepEqual(options.outputHosts, ['a.test']);
  }
  const failing = { useCurrentStream: () => Promise.reject(new Error('disk')) };
  const control = createCondellControl(config({ PALAZZO_BUILD_VERSION: 'abc' }), {}, new StreamIdentity(config({})), failing);
  control.options.onStream('x');
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(control.capabilities().serviceVersion, 'abc');
  await assert.rejects(control.list('t', false), (e) => e.code === 'UNAVAILABLE');
  for (const values of [{ CONDELL_AUTHORIZER_URL: 'ftp://x' }, { CONDELL_TEAM_ID: '-1' }, { CONDELL_TEAM_ID: '1.5' }]) {
    assert.throws(() => createCondellControl(config(values), {}, new StreamIdentity(config({})), failing), /CONDELL_/);
  }
});

test('#108-1: the stream service sends order outputs on its command channel; /metrics appends condell families', async () => {
  const { StreamService } = require('../dist/stream/stream.service');
  const sent = [];
  const service = Object.create(StreamService.prototype);
  service.telnet = { send: async (command) => { sent.push(command); return 'ok'; } };
  assert.equal(await service.sendOrderOutputs('{"tag":""}'), 'ok');
  assert.deepEqual(sent, ['palazzo.order_outputs {"tag":""}']);
  const { c } = control();
  const stream = { telemetry: { renderMetrics: async () => '' }, renderMediaMetrics: () => '' };
  const parts = { renderMetrics: () => '' };
  const metrics = await new StreamController(stream, parts, parts, { renderMetrics: async () => '' }, { render: () => '' }, c).getMetrics();
  assert.match(metrics, /palazzo_condell_order_active 0/);
  assert.doesNotMatch(await new StreamController(stream, parts, parts, { renderMetrics: async () => '' }, { render: () => '' }).getMetrics(), /condell/);
});

test('#108-1: an obsolete failed clear cannot install a retry after a newer sync', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const sent = [];
  let rejectClear;
  const renderer = new LiquidsoapOrderOutputs(async (payload) => {
    sent.push(JSON.parse(payload));
    if (sent.length === 1) return new Promise((_resolve, reject) => { rejectClear = reject; });
    return 'ok';
  }, 10);
  const clearing = assert.rejects(renderer.clear(), /offline/);
  await renderer.sync('new', [{ id: 'new', url: 'rtmp://host/app', key: null }]);
  rejectClear(new Error('offline'));
  await clearing;
  t.mock.timers.tick(100);
  await Promise.resolve();
  assert.deepEqual(sent.map((p) => p.outputs.map((o) => o.id)), [[], ['new']]);
});

test('#108-3: adjacent large int64 generations fence across Apply, Stop and status encoding', async () => {
  const { c } = control();
  const high = 9007199254740993n;
  const apply = (generation) => dispatch(c, 'Apply', 'tok-alice', encodeOrder(order({ generation })));
  const status = await apply(high);
  assert.equal(wire.readInt64(wire.decodeFields(status), 2), high);
  await apply(high);
  await assert.rejects(apply(high - 1n), (e) => e.reason === 'stale-generation');
  const stop = (generation) => dispatch(c, 'Stop', 'tok-alice', new wire.Writer().string(1, 'radio-1').int(2, generation).finish());
  await assert.rejects(stop(high - 1n), (e) => e.reason === 'stale-generation');
  assert.equal(wire.readInt64(wire.decodeFields(await stop(high)), 2), high);
  assert.equal(wire.readInt64(new Map(), 3), 0n);
});

test('#108-1: plaintext transport serves capabilities but refuses all control actions before authorization', async () => {
  let called = 0;
  const denied = { apply: () => { called++; } };
  for (const method of ['Apply', 'Get', 'List', 'Stop']) {
    const stream = new EventEmitter();
    let answer;
    stream.respond = (headers) => { answer = headers; };
    handleStream(denied, stream, { ':method': 'POST', ':path': `/condell.v1.StreamControl/${method}`, 'content-type': 'application/grpc', authorization: 'Bearer secret' });
    stream.emit('data', wire.frame(encodeOrder(order())));
    stream.emit('end');
    await Promise.resolve();
    assert.equal(answer['grpc-status'], '7');
    assert.doesNotMatch(JSON.stringify(answer), /secret|SECRET/);
  }
  assert.equal(called, 0);
});

test('#108-2: preparation commits under its submitted stream identity after a switch', async (t) => {
  t.mock.timers.enable({ apis: ['Date'] });
  const identity = new StreamIdentity(config({ PROGRAM_ID: 'A' }));
  const store = new FillerStoreService(config({ RADIO_FILLER_STORE_DIR: '/store' }), identityRelay, identity);
  const renames = [];
  t.mock.method(fsp, 'mkdir', async () => {});
  t.mock.method(fsp, 'writeFile', async () => {});
  t.mock.method(fsp, 'rm', async () => {});
  t.mock.method(fsp, 'readdir', async () => []);
  t.mock.method(fsp, 'readFile', async () => { throw new Error('absent'); });
  t.mock.method(fsp, 'rename', async (a, b) => { renames.push([a, b]); });
  t.mock.method(store, 'readValidManifest', async () => null);
  t.mock.method(store, 'sha256File', async () => 'a'.repeat(64));
  t.mock.method(store, 'transcode', async () => {});
  t.mock.method(store, 'validateAudio', async () => 1);
  let entered, release;
  const began = new Promise((resolve) => { entered = resolve; });
  t.mock.method(store, 'download', async () => { entered(); await new Promise((resolve) => { release = resolve; }); });
  await store.initialize();
  assert.equal((await store.getPublicState('missing')).status, 'unprepared');
  renames.length = 0;
  const preparation = store.prepare('v1', { commandId: 'c', assets: [{ id: 'a', sha256: 'a'.repeat(64), downloadUrl: 'https://media.test/a' }] }, 'c');
  await began;
  identity.setOrderStreamId('B');
  const switched = store.useCurrentStream();
  assert.equal(store.getRuntimeState().preparationStatus, 'idle');
  release();
  await preparation;
  await switched;
  const rootA = require('node:crypto').createHash('sha256').update('A').digest('hex');
  assert.ok(renames.length > 0);
  assert.ok(renames.every(([a, b]) => a.startsWith(`/store/${rootA}/`) && b.startsWith(`/store/${rootA}/`)));
  assert.equal(store.getRuntimeState().preparationStatus, 'idle');
  identity.setOrderStreamId(null);
  assert.equal(store.getRuntimeState().preparationStatus, 'ready');
});

test('#108-2: lifecycle history, sequence, state and pending commands retain stream scope', async (t) => {
  t.mock.timers.enable({ apis: ['Date'] });
  const identity = new StreamIdentity(config({ PROGRAM_ID: 'A' }));
  const filler = { getActiveVersion: () => null, getBoundBy: () => null, deactivate: async () => {} };
  let release, entered;
  const began = new Promise((resolve) => { entered = resolve; });
  const stream = { clearProgramMaterial: async () => { entered(); await new Promise((resolve) => { release = resolve; }); } };
  const telemetry = { getState: () => ({ status: 'idle', levels: { instant: { peak: 0 } }, liquidsoap: { running: true, connected: true }, icecast: { connected: true } }) };
  const lifecycle = new BroadcastLifecycleService(config({}), stream, telemetry, filler, identity);
  const pending = lifecycle.stop('same-key', '100');
  await began;
  identity.setOrderStreamId('B');
  assert.equal(lifecycle.getState().lastSequence, 0);
  assert.equal(lifecycle.getState().requestedState, 'reconciliation-required');
  release();
  assert.equal((await pending).programId, 'A');
  stream.clearProgramMaterial = async () => {};
  const b = await lifecycle.stop('same-key', '1');
  assert.equal(b.programId, 'B');
  assert.equal(b.lastSequence, 1);
  identity.setOrderStreamId(null);
  assert.equal(lifecycle.getState().lastSequence, 100);
  assert.equal((await lifecycle.stop('same-key', '100')).commandResult.duplicate, true);
});

test('#108-1: key_ref resolves only for authorized permitted outputs and never enters status or logs', async () => {
  const logs = [], rendered = [], resolved = [];
  const { c } = control({ outputHosts: ['copa.test'], logger: { log: (s) => logs.push(s), warn: (s) => logs.push(s) },
    resolveKey: async (ref) => { resolved.push(ref); return 'resolved-key'; },
    renderer: { sync: async (_tag, targets) => rendered.push(targets), clear: async () => {} } });
  const request = order({ outputs: [{ id: 'copa', url: 'rtmp://copa.test/radio', key_ref: { provider: 'aws-secretsmanager', secret_id: 'secret-id', field: 'publish' } }] });
  const bytes = encodeOrder(request);
  await assert.rejects(dispatch(c, 'Apply', 'tok-publish-only', bytes));
  assert.equal(resolved.length, 0);
  await assert.rejects(dispatch(c, 'Apply', 'tok-alice', encodeOrder({ ...request, outputs: [{ ...request.outputs[0], url: 'rtmp://forbidden.test/radio' }] })));
  assert.equal(resolved.length, 0);
  const status = await dispatch(c, 'Apply', 'tok-alice', bytes);
  assert.deepEqual(resolved, [{ provider: 'aws-secretsmanager', secretId: 'secret-id', field: 'publish' }]);
  assert.equal(rendered[0][0].key, 'resolved-key');
  assert.doesNotMatch(status.toString() + logs.join(''), /resolved-key|secret-id/);
  c.options.resolveKey = async () => { throw new Error('secret-payload'); };
  await assert.rejects(dispatch(c, 'Apply', 'tok-alice', bytes), (e) => e.code === 'UNAVAILABLE' && !e.message.includes('secret-payload'));
});

test('#108-1: Secrets Manager resolver uses a bounded subprocess and sanitizes provider failures', async (t) => {
  const child = require('node:child_process');
  const { resolveTargetKey, readAwsSecret } = require('../dist/stream/condell-secrets');
  const requests = [];
  let error = null, stdout = JSON.stringify({ SecretString: '{"publish":"private-value"}' });
  t.mock.method(child, 'execFile', (exe, args, options, cb) => { requests.push({ exe, args, options }); cb(error, stdout); });
  const ref = { provider: 'aws-secretsmanager', secretId: 'example-secret', field: 'publish' };
  assert.equal(await resolveTargetKey(ref), 'private-value');
  assert.equal(requests[0].exe, 'aws');
  assert.deepEqual(requests[0].args, ['secretsmanager', 'get-secret-value', '--secret-id', 'example-secret', '--output', 'json']);
  assert.equal(requests[0].options.timeout, 10000);
  stdout = JSON.stringify({ SecretString: 'opaque-pat' });
  assert.equal(await resolveTargetKey({ ...ref, field: '' }), 'opaque-pat');
  for (const value of ['bad-json', '{}', JSON.stringify({ SecretBinary: 'x' })]) {
    stdout = value;
    await assert.rejects(readAwsSecret('s'), /^Error: credential unavailable$/);
  }
  error = new Error('provider-secret-payload');
  await assert.rejects(resolveTargetKey(ref), /^Error: credential unavailable$/);
  for (const bad of [{ ...ref, provider: 'other' }, { ...ref, secretId: '' }]) {
    await assert.rejects(resolveTargetKey(bad, async () => assert.fail('invalid reference cannot query AWS')));
  }
  for (const value of ['', '{}', '{"publish":3}', '{"publish":""}', 'invalid-json']) {
    await assert.rejects(resolveTargetKey(ref, async () => value), /^Error: credential unavailable$/);
  }
});

test('#108-3: unsafe generation numbers and invalid or unavailable references fail closed', async () => {
  const { c } = control();
  const decoded = wire.decodeApplyRequest(encodeOrder(order()));
  for (const generation of [NaN, 1.5, 9007199254740992, 9223372036854775808n]) {
    await assert.rejects(c.apply('tok-alice', { ...decoded, generation }), (e) => e.code === 'INVALID_ARGUMENT');
  }
  const keyRef = { provider: 'aws-secretsmanager', secretId: 's', field: '' };
  for (const target of [
    { ...decoded.outputs[0], hasKeyRef: true },
    { ...decoded.outputs[0], hasKeyRef: true, keyRef },
    { ...decoded.outputs[0], key: null, hasKeyRef: true, keyRef: { ...keyRef, secretId: '' } },
  ]) {
    await assert.rejects(c.apply('tok-alice', { ...decoded, outputs: [target] }), (e) => e.code === 'INVALID_ARGUMENT');
  }
  const request = { ...decoded, outputs: [{ ...decoded.outputs[0], key: null, hasKeyRef: true, keyRef }] };
  await assert.rejects(c.apply('tok-alice', request), (e) => e.code === 'UNAVAILABLE');
  c.options.resolveKey = async () => '';
  await assert.rejects(c.apply('tok-alice', request), (e) => e.code === 'UNAVAILABLE');
  assert.equal((await c.list('tok-alice', false)).length, 0);
});

test('#108-2: pending filler binding records stay with their submitted identity', async (t) => {
  const identity = new StreamIdentity(config({ PROGRAM_ID: 'A' }));
  const store = new FillerStoreService(config({ RADIO_FILLER_STORE_DIR: '/store' }), identityRelay, identity);
  let release, entered;
  const began = new Promise((resolve) => { entered = resolve; });
  const paths = [];
  t.mock.method(store, 'atomicWrite', async (path) => { paths.push(path); entered(); await new Promise((resolve) => { release = resolve; }); });
  const record = store.recordRunning();
  await began;
  identity.setOrderStreamId('B');
  release();
  await record;
  assert.equal(store.runningRecorded, false);
  identity.setOrderStreamId(null);
  assert.equal(store.runningRecorded, true);
  assert.equal(paths[0], `/store/${require('node:crypto').createHash('sha256').update('A').digest('hex')}/.automation-running`);
});

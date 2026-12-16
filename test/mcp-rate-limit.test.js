const assert = require('node:assert/strict');
const test = require('node:test');
const { McpAuthService } = require('../dist/mcp/mcp-auth');
const { McpMetrics } = require('../dist/mcp/mcp-metrics');
const { McpController } = require('../dist/mcp/mcp.controller');
const { McpOAuthService } = require('../dist/mcp/mcp-oauth');

const JWT = 'aaa.bbb.ccc';

function make(decision, clock = { t: 1000 }) {
  const authorize = { authorize: async () => decision };
  return { clock, service: new McpAuthService(authorize, new McpMetrics(), () => clock.t) };
}

function reply() {
  const r = { status: undefined, headers: {} };
  r.code = (s) => { r.status = s; return r; };
  r.header = (n, v) => { r.headers[n] = v; return r; };
  r.send = () => r;
  r.hijack = () => {};
  r.raw = { on() {} };
  return r;
}

test('ten failures in 60 s from one address give 429 and the window expires (mocked clock)', async () => {
  const { service, clock } = make({ decision: 'deny' });
  for (let i = 0; i < 10; i++) assert.equal((await service.gate('Bearer ' + JWT, 'a', 'k')).status, 403);
  const limited = await service.gate('Bearer ' + JWT, 'a', 'k');
  assert.equal(limited.status, 429);
  assert.equal(limited.headers['Retry-After'], '60');
  assert.equal((await service.gate('Bearer ' + JWT, 'b', 'k')).status, 403);
  clock.t += 61_000;
  assert.equal((await service.gate('Bearer ' + JWT, 'a', 'k')).status, 403);
});

test('malformed and unauthenticated failures count toward the limit too', async () => {
  const { service } = make({ decision: 'allow', subject: 's' });
  for (let i = 0; i < 5; i++) assert.equal((await service.gate(undefined, 'a', 'k')).status, 401);
  for (let i = 0; i < 5; i++) assert.equal((await service.gate('Bearer pmp_pat_short', 'a', 'k')).status, 401);
  assert.equal((await service.gate('Bearer ' + JWT, 'a', 'k')).status, 429);
});

test('a limited address is refused before Authorize is called', async () => {
  const calls = [];
  const service = new McpAuthService({ authorize: async (c, k) => { calls.push([c, k]); return { decision: 'deny' }; } }, new McpMetrics());
  for (let i = 0; i < 10; i++) await service.gate('Bearer ' + JWT, 'a', 'k');
  assert.equal(calls.length, 10);
  assert.equal((await service.gate('Bearer ' + JWT, 'a', 'k')).status, 429);
  assert.equal(calls.length, 10);
});

test('the failure map is bounded', async () => {
  const { service } = make({ decision: 'deny' });
  for (let i = 0; i < 1005; i++) await service.gate(undefined, 'addr' + i, 'k');
  assert.ok(service.failures.size <= 1000);
});

test('the controller limits by the socket remote address, not req.ip', async () => {
  const metrics = new McpMetrics();
  const calls = [];
  const auth = new McpAuthService({ authorize: async (c) => { calls.push(c); return { decision: 'allow', subject: 'u' }; } }, metrics);
  const c = new McpController(auth, new McpOAuthService(metrics), {}, metrics, { log() {} });
  // req.ip is shared by every request here; only the socket address differs between clients.
  const req = (socketAddress) => ({ headers: {}, ip: '10.0.0.9', raw: { socket: { remoteAddress: socketAddress } } });
  for (let i = 0; i < 10; i++) {
    const r = reply();
    await c.post(req('198.51.100.7'), r, {});
    assert.equal(r.status, 401);
  }
  const limited = reply();
  await c.post(req('198.51.100.7'), limited, {});
  assert.equal(limited.status, 429);
  const other = reply();
  await c.post(req('198.51.100.8'), other, {});
  assert.equal(other.status, 401);
  assert.deepEqual(calls, []);
});

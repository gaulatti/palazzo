const assert = require('node:assert/strict');
const test = require('node:test');
const { McpAuthService, classifyCredential, pompeiiTarget, UnreachableAuthorize } = require('../dist/mcp/auth');
const { McpMetrics } = require('../dist/mcp/metrics');

const PAT = 'pmp_pat_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const JWT = 'aaa.bbb.ccc';
function make(decision, clock = { t: 1000 }) {
  const calls = [];
  const authorize = { authorize: async (credential, key) => { calls.push([credential, key]); if (decision instanceof Error) throw decision; return decision; } };
  return { calls, service: new McpAuthService(authorize, new McpMetrics(), () => clock.t), clock };
}

test('no credential and malformed credentials are 401 and never reach Authorize', async () => {
  const { service, calls } = make({ decision: 'allow', subject: 's' });
  assert.equal((await service.gate(undefined, 'a', 'k')).status, 401);
  assert.equal((await service.gate('Bearer pmp_pat_short', 'a', 'k')).status, 401);
  assert.equal((await service.gate('Bearer opaque-token', 'a', 'k')).status, 401);
  assert.equal(calls.length, 0);
});

test('allow proceeds for a JWT and a well-formed PAT', async () => {
  const { service, calls } = make({ decision: 'allow', subject: 'user-1' });
  const jwt = await service.gate('Bearer ' + JWT, 'a', 'palazzo:programs:read');
  assert.deepEqual([jwt.ok, jwt.principal.kind, jwt.principal.subject], [true, 'jwt', 'user-1']);
  assert.equal((await service.gate('Bearer ' + PAT, 'a', 'k')).principal.kind, 'pat');
  assert.deepEqual(calls[0], [JWT, 'palazzo:programs:read']);
});

test('deny is 403 naming the key', async () => {
  const { service } = make({ decision: 'deny' });
  const out = await service.gate('Bearer ' + JWT, 'a', 'palazzo:playback:write');
  assert.equal(out.status, 403);
  assert.match(out.body.message, /palazzo:playback:write/);
});

test('undecidable and unreachable are 503 with Retry-After 5', async () => {
  for (const decision of [{ decision: 'undecidable' }, new Error('down')]) {
    const { service } = make(decision);
    const out = await service.gate('Bearer ' + JWT, 'a', 'k');
    assert.equal(out.ok, false);
    assert.equal(out.status, 503);
    assert.equal(out.headers['Retry-After'], '5');
  }
});

test('ten failures in 60 s give 429 and the window expires', async () => {
  const { service, clock } = make({ decision: 'deny' });
  for (let i = 0; i < 10; i++) assert.equal((await service.gate('Bearer ' + JWT, 'a', 'k')).status, 403);
  assert.equal((await service.gate('Bearer ' + JWT, 'a', 'k')).status, 429);
  assert.equal((await service.gate('Bearer ' + JWT, 'b', 'k')).status, 403);
  clock.t += 61_000;
  assert.equal((await service.gate('Bearer ' + JWT, 'a', 'k')).status, 403);
});

test('the failure map is bounded', async () => {
  const { service } = make({ decision: 'deny' });
  for (let i = 0; i < 1005; i++) await service.gate(undefined, 'addr' + i, 'k');
  assert.ok(service.failures.size <= 1000);
});

test('shape routing, target selection and the default unreachable client', async () => {
  assert.equal(classifyCredential(PAT), 'pat');
  assert.equal(classifyCredential('pmp_pat_x'), 'invalid');
  assert.equal(classifyCredential(JWT), 'jwt');
  assert.equal(classifyCredential('nope'), 'invalid');
  assert.deepEqual(pompeiiTarget('production'), { host: 'api.pompeii.gaulatti.com:443', tls: true });
  assert.deepEqual(pompeiiTarget(undefined), { host: 'host.docker.internal:50087', tls: false });
  await assert.rejects(new UnreachableAuthorize().authorize(), /not reachable/);
  const out = await new McpAuthService(new UnreachableAuthorize(), new McpMetrics()).gate('Bearer ' + JWT, 'a', 'k');
  assert.equal(out.status, 503);
});

test('the credential is never rendered in metrics', async () => {
  const metrics = new McpMetrics();
  const service = new McpAuthService({ authorize: async () => ({ decision: 'deny' }) }, metrics);
  await service.gate('Bearer ' + JWT, 'a', 'k');
  assert.ok(!metrics.render().includes(JWT));
});

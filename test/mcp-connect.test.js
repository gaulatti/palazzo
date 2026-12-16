const assert = require('node:assert/strict');
const test = require('node:test');
const { McpController, prefersHtml } = require('../dist/mcp/mcp.controller');
const { McpAuthService } = require('../dist/mcp/mcp-auth');
const { McpMetrics } = require('../dist/mcp/mcp-metrics');
const { McpOAuthService } = require('../dist/mcp/mcp-oauth');
const { CONNECT_PAGE } = require('../dist/mcp/mcp-pages');

function reply() {
  const r = { status: undefined, headers: {}, body: undefined };
  r.code = (s) => { r.status = s; return r; };
  r.header = (n, v) => { r.headers[n] = v; return r; };
  r.send = (b) => { r.body = b; return r; };
  r.hijack = () => {};
  r.raw = { on() {} };
  return r;
}
function controller() {
  const metrics = new McpMetrics();
  return new McpController(new McpAuthService({ authorize: async () => ({ decision: 'allow', subject: 'u' }) }, metrics), new McpOAuthService(metrics), {}, metrics, { log() {} });
}

test('GET with Accept text/html is a 200 text/html connect page with Cache-Control no-store', () => {
  const r = reply();
  controller().connect('text/html,application/xhtml+xml', r);
  assert.equal(r.status, 200);
  assert.match(r.headers['Content-Type'], /^text\/html/);
  assert.equal(r.headers['Cache-Control'], 'no-store');
  assert.equal(r.body, CONNECT_PAGE.html);
  assert.match(r.body, /custom connector/);
});

test('GET with any other Accept is 405', () => {
  for (const accept of [undefined, '', 'text/event-stream', 'application/json', 'application/json, text/html', 'text/event-stream, text/html']) {
    const r = reply();
    controller().connect(accept, r);
    assert.equal(r.status, 405, String(accept));
    assert.deepEqual(r.body, { error: 'method_not_allowed' });
  }
});

test('DELETE is 405', () => {
  const r = reply();
  controller().remove(r);
  assert.equal(r.status, 405);
});

test('prefersHtml picks text/html only when it comes before JSON or SSE', () => {
  assert.equal(prefersHtml('text/html, application/json'), true);
  assert.equal(prefersHtml('TEXT/HTML'), true);
  assert.equal(prefersHtml('application/json, text/html'), false);
  assert.equal(prefersHtml(''), false);
});

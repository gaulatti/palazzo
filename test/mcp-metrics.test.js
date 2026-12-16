const assert = require('node:assert/strict');
const test = require('node:test');
const { McpMetrics } = require('../dist/mcp/mcp-metrics');
const { StreamController } = require('../dist/stream/stream.controller');
const { parseExposition } = require('./prometheus-exposition');

test('the three families render with exactly the declared labels', () => {
  const m = new McpMetrics();
  m.recordToolCall('queue_song', 'ok');
  m.recordToolCall('queue_song', 'ok');
  m.recordAuth('allow');
  m.recordOAuth('token', 'ok');
  const samples = parseExposition(m.render());
  const by = (name) => samples.filter((s) => s.name === name);
  assert.deepEqual(Object.keys(by('palazzo_mcp_tool_calls_total')[0].labels), ['tool', 'result']);
  assert.equal(by('palazzo_mcp_tool_calls_total')[0].value, 2);
  assert.deepEqual(Object.keys(by('palazzo_mcp_auth_total')[0].labels), ['result']);
  assert.deepEqual(Object.keys(by('palazzo_mcp_oauth_total')[0].labels), ['step', 'result']);
});

test('unknown tool, result and step are counted as other', () => {
  const m = new McpMetrics();
  m.recordToolCall('rm_rf', 'weird');
  m.recordAuth('eh');
  m.recordOAuth('x', 'y');
  const samples = parseExposition(m.render());
  assert.deepEqual(samples.find((s) => s.name === 'palazzo_mcp_tool_calls_total').labels, { tool: 'other', result: 'other' });
  assert.deepEqual(samples.find((s) => s.name === 'palazzo_mcp_auth_total').labels, { result: 'other' });
  assert.deepEqual(samples.find((s) => s.name === 'palazzo_mcp_oauth_total').labels, { step: 'other', result: 'other' });
});

test('GET /metrics appends the MCP families', async () => {
  const m = new McpMetrics();
  m.recordAuth('allow');
  const c = new StreamController(
    { telemetry: { renderMetrics: async () => '' }, renderMediaMetrics: () => '' },
    { renderMetrics: () => '' },
    { renderMetrics: () => '' },
    { renderMetrics: async () => '' },
    m,
  );
  const out = await c.getMetrics();
  assert.match(out, /palazzo_mcp_auth_total\{result="allow"\} 1/);
});

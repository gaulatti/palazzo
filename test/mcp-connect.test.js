const assert = require('node:assert/strict');
const test = require('node:test');
const { McpController, prefersHtml } = require('../dist/mcp/mcp.controller');
const { McpAuthService } = require('../dist/mcp/mcp-auth');
const { McpMetrics } = require('../dist/mcp/mcp-metrics');
const { McpOAuthService } = require('../dist/mcp/mcp-oauth');
const { CONNECT_PAGE, consentPage, renderPage } = require('../dist/mcp/mcp-pages');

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
  assertPinnedFrame(r.body);
});

const PINNED_FRAME = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex">
<meta name="color-scheme" content="light dark">
<title>{{TITLE}} · {{PRODUCT}}</title>
<style>
:root{--bg:#f9f6f2;--card:#ffffff;--text:#2d2d2d;--muted:#595959;--line:rgba(230,213,184,.7);--accent:#2c5784;--on-accent:#ffffff;--warn:#a65d57;--shadow:0 2px 5px rgba(26,55,77,.045),0 18px 42px -22px rgba(26,55,77,.24)}
@media (prefers-color-scheme:dark){:root{--bg:#0d1821;--card:#182533;--text:#f0f4f8;--muted:#b8c5d6;--line:rgba(184,197,214,.18);--accent:#5ba3f5;--on-accent:#0d1821;--warn:#d47b75;--shadow:none}}
*{box-sizing:border-box}
body{margin:0;min-height:100vh;display:grid;place-items:center;padding:24px;background:var(--bg);color:var(--text);font:14px/1.55 'Encode Sans',ui-sans-serif,system-ui,sans-serif;-webkit-font-smoothing:antialiased}
main{width:100%;max-width:420px;padding:32px;background:var(--card);border:1px solid var(--line);border-radius:12px;box-shadow:var(--shadow)}
.product{margin:0 0 24px;font-size:11px;font-weight:600;letter-spacing:.1em;text-transform:uppercase;color:var(--muted)}
h1{margin:0 0 12px;font-size:20px;line-height:1.3;font-weight:600;letter-spacing:-.02em}
p{margin:0 0 12px;color:var(--muted)}
p strong,code{color:var(--text)}
code{font:13px ui-monospace,'SF Mono',Menlo,Consolas,monospace;overflow-wrap:anywhere}
.action{display:block;margin:24px 0 0;padding:0 16px;height:40px;line-height:40px;text-align:center;font-weight:600;text-decoration:none;color:var(--on-accent);background:var(--accent);border-radius:7px}
.action:focus-visible{outline:2px solid var(--accent);outline-offset:2px}
.note{margin:24px 0 0;padding-top:16px;border-top:1px solid var(--line);font-size:12px}
main[data-kind="refused"] h1,main[data-kind="unavailable"] h1{color:var(--warn)}
</style>
</head>
<body>
<main data-kind="{{KIND}}">
<p class="product">{{PRODUCT}}</p>
<h1>{{TITLE}}</h1>
{{BODY}}
</main>
</body>
</html>`;

function normalizedFrame(html) {
  return html.replace(/<title>[\s\S]*?<\/title>/, '<title>{{TITLE}} · {{PRODUCT}}</title>')
    .replace(/<main data-kind="[^"]+">/, '<main data-kind="{{KIND}}">')
    .replace(/<p class="product">[\s\S]*?<\/p>/, '<p class="product">{{PRODUCT}}</p>')
    .replace(/<h1>[\s\S]*?<\/h1>/, '<h1>{{TITLE}}</h1>')
    .replace(/(<h1>{{TITLE}}<\/h1>\n)[\s\S]*?(\n<\/main>)/, '$1{{BODY}}$2');
}

function assertPinnedFrame(html) {
  assert.equal(normalizedFrame(html), PINNED_FRAME);
  assert.doesNotMatch(html, /<script/i);
  assert.doesNotMatch(html, /(?:src|href)=["']https?:/i);
}

test('consent page uses the independently pinned frame', () => {
  assertPinnedFrame(consentPage('client.example', '/oauth/consent?continue=opaque'));
});

test('shared page renderer escapes every inserted slot', () => {
  const html = renderPage('consent', 'Connect <client> to Palazzo', '<p><strong>&amp;</strong></p><a class="action" href="/oauth/consent?a=&quot;">Continue</a>', 'Palazzo <x>');
  assert.match(html, /Connect &lt;client&gt; to Palazzo/);
  assert.match(html, /Palazzo &lt;x&gt;/);
  assert.match(html, /href="\/oauth\/consent\?a=&quot;"/);
  assert.doesNotMatch(html, /<script/i);
  assert.doesNotMatch(html, /(?:src|href)=["']https?:/i);
  const consent = consentPage('client<host', '/oauth/consent?continue=opaque');
  assert.match(consent, /<strong>client&lt;host<\/strong>/);
  assert.doesNotMatch(consent, /<strong>client<host/);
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

test('GET oauth/consent with an unknown handle is a 400 JSON answer, never HTML', () => {
  const r = reply();
  controller().continueConsent('unknown-handle', undefined, r);
  assert.equal(r.status, 400);
  assert.equal(r.headers['Content-Type'], undefined);
  assert.deepEqual(r.body, { error: 'invalid_request', error_description: 'consent could not be verified' });
});

test('prefersHtml picks text/html only when it comes before JSON or SSE', () => {
  assert.equal(prefersHtml('text/html, application/json'), true);
  assert.equal(prefersHtml('TEXT/HTML'), true);
  assert.equal(prefersHtml('application/json, text/html'), false);
  assert.equal(prefersHtml(''), false);
});

const DOCUMENT = `<!doctype html>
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

const escapeHtml = (value: string) => value.replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]!);
export type PageKind = 'connect' | 'consent' | 'refused' | 'unavailable' | 'expired';
export const renderPage = (kind: PageKind, title: string, body: string, product = 'Palazzo'): string =>
  DOCUMENT.split('{{TITLE}}').join(escapeHtml(title)).split('{{PRODUCT}}').join(escapeHtml(product)).split('{{KIND}}').join(kind).split('{{BODY}}').join(body);

export const CONNECT_PAGE = {
  status: 200,
  headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' },
  html: renderPage('connect', 'Palazzo MCP server', '<p>This address is the MCP endpoint for Palazzo. It is not a web page to use.</p><p>Add <code>https://palazzo.gaulatti.com/mcp</code> as a custom connector in your MCP client, then sign in when the client asks.</p>'),
};

export const consentPage = (host: string, continuation: string): string => renderPage('consent', `Connect ${host} to Palazzo`,
  `<p><strong>${escapeHtml(host)}</strong> is asking to use Palazzo as you.</p><a class="action" href="${escapeHtml(continuation)}">Continue</a><p class="note">If you did not start this from a client, close this page.</p>`);

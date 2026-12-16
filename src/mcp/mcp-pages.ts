/**
 * Browser pages for the MCP routes. Markup is fixed; the only interpolated values are the
 * allowlisted callback host and base64url form fields, so nothing here needs HTML escaping.
 */
export const CONNECT_PAGE = {
  status: 200,
  headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' },
  html: '<!doctype html><title>Palazzo MCP</title><p>Add this URL as a custom connector in your MCP client.',
};

/** The consent page for an https callback host, posting the hidden fields back to /oauth/authorize. */
export const consentPage = (host: string, fields: Record<string, string>): string =>
  `<!doctype html><meta charset="utf-8"><h1>Connect ${host} to Palazzo?</h1><form method="post" action="/oauth/authorize">` +
  `${Object.entries(fields).map(([name, value]) => `<input type="hidden" name="${name}" value="${value}">`).join('')}<button>Continue</button></form>`;

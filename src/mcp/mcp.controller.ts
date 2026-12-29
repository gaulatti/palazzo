import { Body, Controller, Inject, Delete, Get, Headers, Post, Query, Req, Res } from '@nestjs/common';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { McpAuthService, READ_KEY } from './mcp-auth';
import { McpOAuthService, type OAuthResponse } from './mcp-oauth';
import { McpToolsFactory, type AuditLogger, type McpPlayback } from './mcp-tools';
import { McpMetrics } from './mcp-metrics';
import { CONNECT_PAGE } from './mcp-pages';
export function prefersHtml(accept = ''): boolean {
  const parts = accept.toLowerCase().split(',').map((part) => part.trim());
  const html = parts.findIndex((part) => part.startsWith('text/html'));
  const json = parts.findIndex((part) => part.startsWith('text/event-stream') || part.startsWith('application/json'));
  return html !== -1 && (json === -1 || html < json);
}
type Reply = { code(status: number): Reply; header(name: string, value: string): Reply; send(body?: unknown): unknown; hijack(): unknown; raw: any };
type Q = Record<string, unknown>;
const send = (reply: Reply, out: OAuthResponse) => {
  for (const [name, value] of Object.entries(out.headers)) reply.header(name, value);
  return reply.code(out.status).send(out.html ?? out.body);
};
const NOT_ALLOWED = { status: 405, headers: { Allow: 'POST' }, body: { error: 'method_not_allowed' } };
/** Streamable-HTTP MCP endpoint (stateless JSON) plus the OAuth sign-in proxy routes. */
@Controller()
export class McpController {
  constructor(private readonly auth: McpAuthService, private readonly oauth: McpOAuthService, @Inject('MCP_PLAYBACK') private readonly playback: McpPlayback,
    private readonly metrics: McpMetrics, @Inject('MCP_LOGGER') private readonly logger: AuditLogger) {}
  /** Seam for tests: a fresh SDK transport in stateless, JSON-response mode. */
  protected createTransport = () => new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  @Post('mcp') async post(@Req() req: any, @Res() reply: Reply, @Body() body: unknown): Promise<unknown> {
    const address = String(req.raw?.socket?.remoteAddress ?? req.ip);
    const gate = await this.auth.gate(req.headers.authorization, address, READ_KEY);
    if (!gate.ok) return send(reply, gate);
    const server = new McpToolsFactory(this.playback, this.auth, this.metrics, this.logger, address).createServer(gate.principal);
    const transport = this.createTransport();
    reply.hijack();
    reply.raw.on('close', () => void Promise.all([transport.close(), server.close()]));
    await server.connect(transport);
    return transport.handleRequest(req.raw, reply.raw, body);
  }
  @Get('mcp') connect(@Headers('accept') accept: string | undefined, @Res() reply: Reply) { return send(reply, prefersHtml(accept) ? CONNECT_PAGE : NOT_ALLOWED); }
  @Delete('mcp') remove(@Res() reply: Reply) { return send(reply, NOT_ALLOWED); }
  @Get('.well-known/oauth-protected-resource') protectedResource(@Res() reply: Reply) { return send(reply, this.oauth.protectedResource()); }
  @Get('.well-known/oauth-authorization-server') authorizationServer(@Res() reply: Reply) { return send(reply, this.oauth.authorizationServer()); }
  @Post('register') register(@Body() body: unknown, @Res() reply: Reply) { return send(reply, this.oauth.register(body)); }
  @Get('oauth/authorize') authorize(@Query() query: Q, @Res() reply: Reply) { return send(reply, this.oauth.authorize(query)); }
  @Post('oauth/authorize') consent(@Body() body: unknown, @Headers('cookie') cookie: string, @Res() reply: Reply) { return send(reply, this.oauth.consent(body, cookie)); }
  @Get('oauth/consent') continueConsent(@Query('continue') continuation: string, @Headers('cookie') cookie: string, @Res() reply: Reply) { return send(reply, this.oauth.continueConsent(continuation, cookie)); }
  @Get('oauth/callback') async callback(@Query() query: Q, @Headers('cookie') cookie: string, @Res() reply: Reply) { return send(reply, await this.oauth.callback(query, cookie)); }
  @Post('oauth/token') async token(@Body() body: unknown, @Res() reply: Reply) { return send(reply, await this.oauth.token(body)); }
}

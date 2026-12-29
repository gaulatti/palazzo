import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { McpMetrics } from './mcp-metrics';
import { consentPage } from './mcp-pages';
export const PUBLIC_ORIGIN = 'https://palazzo.gaulatti.com';
export const STORE_MAX = 1000;
const [PENDING_TTL, CODE_TTL, CALLBACK, HOSTS] = [600_000, 60_000, `${PUBLIC_ORIGIN}/oauth/callback`, ['chatgpt.com', 'claude.ai', 'claude.com', 'www.cursor.com']];
export type CognitoConfig = { domain: string; clientId: string };
/** Owner-set COGNITO_DOMAIN and COGNITO_CLIENT_ID; without both, sign-in fails closed. */
export function cognitoFromEnv(env: Record<string, string | undefined> = process.env): CognitoConfig | undefined {
  const [domain, clientId] = [(env.COGNITO_DOMAIN ?? '').trim().replace(/^https:\/\/|\/$/g, ''), (env.COGNITO_CLIENT_ID ?? '').trim()];
  return /^[\w-]+(\.[\w-]+)+$/.test(domain) && /^[A-Za-z0-9]+$/.test(clientId) ? { domain, clientId } : undefined;
}
export type OAuthResponse = { status: number; headers: Record<string, string>; body?: unknown; html?: string };
/** Exchanges the Cognito code for an access token; injected so unit tests never touch the network. */
export const cognitoExchange = (cognito: CognitoConfig) => async (code: string, redirect_uri: string): Promise<string> => {
  const response = await fetch(`https://${cognito.domain}/oauth2/token`, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'authorization_code', client_id: cognito.clientId, code, redirect_uri }) });
  const data = (await response.json()) as { access_token?: string };
  if (!response.ok || !data.access_token) throw new Error('upstream exchange failed');
  return data.access_token;
};
type Entry = { redirectUri: string; challenge: string; createdAt: number; state?: string; bindHash?: string; consent?: string; upstreamCode?: string };
/** Loopback on any port, or https on the listed hosts; nothing else. */
export function isAcceptedCallback(value: unknown): value is string {
  const url = URL.parse(String(value));
  if (typeof value !== 'string' || !url || url.username || url.password || url.hash) return false;
  return url.protocol === 'http:' ? ['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname) : url.protocol === 'https:' && HOSTS.includes(url.hostname);
}
const sha = (value: string) => createHash('sha256').update(value).digest('base64url');
const id = () => randomBytes(24).toString('base64url');
const cookie = (header = '', name: string) => header.split(';').map((part) => part.trim().split('=')).find(([key]) => key === name)?.[1];
const res = (status: number, body?: unknown, headers: Record<string, string> = {}): OAuthResponse => ({ status, headers, body });
const bad = (error_description: string) => res(400, { error: 'invalid_request', error_description });
const redirect = (to: string, params: Record<string, string | undefined>) => {
  const target = new URL(to);
  for (const [name, value] of Object.entries(params)) if (value) target.searchParams.set(name, value);
  return res(303, undefined, { Location: `${target}` });
};
/** OAuth sign-in proxy to Cognito: bounded in-memory stores (pending 10 min, codes 60 s), binding cookie, single-use PKCE-bound codes. */
export class McpOAuthService {
  private readonly pending = new Map<string, Entry>();
  private readonly codes = new Map<string, Entry>();
  private readonly continuations = new Map<string, { body: { pending: string; mac: string; bind: string }; createdAt: number }>();
  private readonly secret = randomBytes(32);
  private readonly exchange: (code: string, redirectUri: string) => Promise<string>;
  constructor(private readonly metrics: McpMetrics, exchange?: McpOAuthService['exchange'], private readonly now = Date.now, private readonly cognito = cognitoFromEnv()) {
    this.exchange = exchange ?? (cognito ? cognitoExchange(cognito) : async () => { throw new Error('sign-in upstream is not configured'); });
  }
  private done(step: string, ok: boolean, response: OAuthResponse): OAuthResponse {
    this.metrics.recordOAuth(step, ok ? 'ok' : 'rejected');
    return response;
  }
  private put(store: Map<string, Entry>, ttl: number, value: Entry): string {
    for (const [key, entry] of store) if (entry.createdAt <= this.now() - ttl || store.size >= STORE_MAX) store.delete(key);
    const key = id();
    store.set(key, value);
    return key;
  }
  private take(store: Map<string, Entry>, ttl: number, key: any): Entry | undefined {
    const value = store.get(key);
    store.delete(key);
    return value && this.now() - value.createdAt < ttl ? value : undefined;
  }
  protectedResource = () => res(200, { resource: `${PUBLIC_ORIGIN}/mcp`, authorization_servers: [PUBLIC_ORIGIN], bearer_methods_supported: ['header'] });
  authorizationServer = () => res(200, { issuer: PUBLIC_ORIGIN, authorization_endpoint: `${PUBLIC_ORIGIN}/oauth/authorize`, token_endpoint: `${PUBLIC_ORIGIN}/oauth/token`,
    registration_endpoint: `${PUBLIC_ORIGIN}/register`, response_types_supported: ['code'], grant_types_supported: ['authorization_code'],
    code_challenge_methods_supported: ['S256'], token_endpoint_auth_methods_supported: ['none'] });
  register(body: any): OAuthResponse {
    const uris: unknown[] = Array.isArray(body?.redirect_uris) ? body.redirect_uris : [];
    if (!uris.length || !uris.every(isAcceptedCallback)) return this.done('register', false, bad('redirect_uris must be loopback or an accepted https host'));
    return this.done('register', true, res(201, { client_id: id(), redirect_uris: uris, token_endpoint_auth_method: 'none', grant_types: ['authorization_code'], response_types: ['code'] }));
  }
  private toUpstream(key: string, bind: string): OAuthResponse {
    const query = new URLSearchParams({ response_type: 'code', client_id: this.cognito!.clientId, redirect_uri: CALLBACK, scope: 'openid email', state: key });
    return res(303, undefined, { Location: `https://${this.cognito!.domain}/oauth2/authorize?${query}`, 'Set-Cookie': `palazzo_oauth_bind=${bind}; HttpOnly; Secure; SameSite=Lax; Path=/oauth; Max-Age=600` });
  }
  authorize(query: Record<string, unknown>): OAuthResponse {
    const { redirect_uri: redirectUri, code_challenge: challenge, state } = query;
    if (!isAcceptedCallback(redirectUri)) return this.done('authorize', false, bad('redirect_uri is not accepted'));
    if (query.response_type !== 'code' || query.code_challenge_method !== 'S256' || typeof challenge !== 'string' || !challenge) {
      return this.done('authorize', false, bad('response_type=code and an S256 code_challenge are required'));
    }
    if (!this.cognito) return this.done('authorize', false, res(503, { error: 'temporarily_unavailable' }, { 'Retry-After': '5' }));
    const [bind, url] = [id(), new URL(redirectUri)];
    const consent = url.protocol === 'https:' ? id() : undefined;
    const key = this.put(this.pending, PENDING_TTL, { redirectUri, challenge, createdAt: this.now(), state: typeof state === 'string' ? state : undefined, bindHash: sha(bind), consent });
    if (!consent) return this.done('authorize', true, this.toUpstream(key, bind));
    for (const [handle, value] of this.continuations) if (value.createdAt <= this.now() - PENDING_TTL || this.continuations.size >= STORE_MAX) this.continuations.delete(handle);
    const continuation = id();
    this.continuations.set(continuation, { body: { pending: key, mac: this.mac(consent, key).toString('base64url'), bind }, createdAt: this.now() });
    const html = consentPage(url.hostname, `/oauth/consent?continue=${continuation}`);
    return this.done('consent', true, { status: 200, html,
      headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer', 'Set-Cookie': `palazzo_oauth_consent=${consent}; HttpOnly; Secure; SameSite=Strict; Path=/oauth; Max-Age=600` } });
  }
  private mac = (nonce: string, key: string) => createHmac('sha256', this.secret).update(`${nonce}.${key}`).digest();
  /** POST /oauth/authorize (consent form): needs the Strict nonce cookie, the matching HMAC and the binding value. */
  consent(body: any, cookieHeader?: string): OAuthResponse {
    const [key, nonce, given] = [String(body?.pending), cookie(cookieHeader, 'palazzo_oauth_consent'), Buffer.from(String(body?.mac), 'base64url')];
    const entry = this.pending.get(key);
    if (!nonce || nonce !== entry?.consent || given.length !== 32 || !timingSafeEqual(given, this.mac(nonce, key)) || sha(String(body.bind)) !== entry.bindHash ||
      this.now() - entry.createdAt >= PENDING_TTL) return this.done('consent', false, bad('consent could not be verified'));
    entry.consent = undefined;
    return this.done('consent', true, this.toUpstream(key, body.bind));
  }
  /** GET continuation for the pinned consent link; its opaque handle resolves to POST fields server-side. */
  continueConsent(handle: unknown, cookieHeader?: string): OAuthResponse {
    const key = String(handle);
    const stored = this.continuations.get(key);
    this.continuations.delete(key);
    if (!stored || this.now() - stored.createdAt >= PENDING_TTL) return this.consent({}, cookieHeader);
    return this.consent(stored.body, cookieHeader);
  }
  async callback(query: Record<string, unknown>, cookieHeader?: string): Promise<OAuthResponse> {
    const [entry, bind] = [this.take(this.pending, PENDING_TTL, query.state), cookie(cookieHeader, 'palazzo_oauth_bind')];
    if (!entry || !bind || sha(bind) !== entry.bindHash) return this.done('callback', false, bad('sign-in is not bound to this browser'));
    if (typeof query.code !== 'string' || !query.code) return this.done('callback', false, redirect(entry.redirectUri, { error: 'access_denied', state: entry.state }));
    const code = this.put(this.codes, CODE_TTL, { redirectUri: entry.redirectUri, challenge: entry.challenge, upstreamCode: query.code, createdAt: this.now() });
    return this.done('callback', true, redirect(entry.redirectUri, { code, state: entry.state }));
  }
  async token(body: any): Promise<OAuthResponse> {
    const [entry, headers] = [this.take(this.codes, CODE_TTL, body?.code), { 'Cache-Control': 'no-store' }];
    try {
      if (body.grant_type !== 'authorization_code' || sha(String(body.code_verifier)) !== entry!.challenge || body.redirect_uri !== entry!.redirectUri) throw new Error();
      return this.done('token', true, res(200, { access_token: await this.exchange(entry!.upstreamCode!, CALLBACK), token_type: 'Bearer' }, headers));
    } catch {
      return this.done('token', false, res(400, { error: 'invalid_grant' }, headers));
    }
  }
}

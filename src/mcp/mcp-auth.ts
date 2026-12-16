import { McpMetrics } from './mcp-metrics';
export const [READ_KEY, WRITE_KEY] = ['palazzo:programs:read', 'palazzo:playback:write'];
export type AuthorizeDecision = { decision: 'allow'; subject: string } | { decision: 'deny' | 'undecidable' };
/** Pompeii Authorize behind an injected interface; a rejection means unreachable. */
export type PompeiiAuthorize = { authorize(credential: string, permissionKey: string): Promise<AuthorizeDecision> };
/** Routes a bearer by shape only; nothing else is ever accepted. */
export const classifyCredential = (credential: string) =>
  credential.startsWith('pmp_pat_') ? (/^pmp_pat_[\w-]{43}$/.test(credential) ? 'pat' : 'invalid') : /^[\w-]+\.[\w-]+\.[\w-]+$/.test(credential) ? 'jwt' : 'invalid';
export const pompeiiTarget = (nodeEnv?: string) => (nodeEnv === 'production' ? { host: 'api.pompeii.gaulatti.com:443', tls: true } : { host: 'host.docker.internal:50087', tls: false });
/** Default client: the gRPC transport is not built yet (no authorization.proto), so every request fails closed with 503. */
export class UnreachableAuthorize implements PompeiiAuthorize {
  constructor(readonly target = pompeiiTarget(process.env.NODE_ENV)) {}
  async authorize(): Promise<AuthorizeDecision> { throw new Error(`Pompeii Authorize at ${this.target.host} is not reachable`); }
}
export type Principal = { credential: string; kind: 'jwt' | 'pat'; subject: string };
export type GateFailure = { ok: false; status: number; headers: Record<string, string>; body: { error: string; message: string } };
const failure = (status: number, error: string, message: string, headers = {}): GateFailure => ({ ok: false, status, headers, body: { error, message } });
/** Authenticates MCP requests; 10 failures per 60 s per remote address (bounded map) give 429. */
export class McpAuthService {
  private readonly failures = new Map<string, number[]>();
  constructor(private readonly authorize: PompeiiAuthorize, private readonly metrics: McpMetrics, private readonly now = Date.now) {}
  private recent(address: string): number[] {
    const kept = (this.failures.get(address) ?? []).filter((at) => at > this.now() - 60_000);
    this.failures.delete(address);
    if (kept.length) this.failures.set(address, kept);
    return kept;
  }
  private reject(address: string, result: string, status: number, message: string): GateFailure {
    const kept = this.recent(address);
    if (this.failures.size >= 1000) this.failures.delete(this.failures.keys().next().value!);
    this.failures.set(address, [...kept, this.now()]);
    this.metrics.recordAuth(result);
    return status === 401 ? failure(401, 'unauthorized', message, { 'WWW-Authenticate': 'Bearer' }) : failure(403, 'forbidden', message);
  }
  async check(credential: string, key: string, address: string): Promise<GateFailure | { ok: true; principal: Principal }> {
    const kind = classifyCredential(credential);
    if (kind === 'invalid') return this.reject(address, 'malformed', 401, 'credential is malformed');
    const outcome = await this.authorize.authorize(credential, key).catch(() => undefined);
    if (outcome?.decision === 'deny') return this.reject(address, 'deny', 403, `permission ${key} is required`);
    this.metrics.recordAuth(outcome?.decision === 'allow' ? 'allow' : 'undecidable');
    if (outcome?.decision !== 'allow') return failure(503, 'unavailable', 'authorization could not be decided', { 'Retry-After': '5' });
    return { ok: true, principal: { credential, kind, subject: outcome.subject } };
  }
  async gate(header: string | undefined, address: string, key: string) {
    if (this.recent(address).length >= 10) {
      this.metrics.recordAuth('rate_limited');
      return failure(429, 'rate_limited', 'too many failed sign-ins', { 'Retry-After': '60' });
    }
    const match = /^Bearer (\S+)$/i.exec(header ?? '');
    return match ? this.check(match[1], key, address) : this.reject(address, 'unauthenticated', 401, 'a bearer credential is required');
  }
}

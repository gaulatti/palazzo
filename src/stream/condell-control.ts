import { createHash } from 'node:crypto';
import {
  ROLE_RENDER,
  STATE,
  type AuthorizeDecision,
  type CapabilitiesMessage,
  type StreamStatusMessage,
  type WireOrder,
  type WireTarget,
  type Generation,
} from './condell-wire';

/**
 * The condell v1 render role for radio (gaulatti/palazzo#108, contract gaulatti/condell#1). Every action is authorized
 * by the Authorizer with one `condell:stream:*` permission (rule 1); holder, lease and generation fencing live here, in
 * memory (rules 2 and 3); output hosts may be restricted by configuration (rule 6); every decision is audited without
 * a token or key (rule 7). Rules 4 and 5 guard publishing, and a render service has no ingest.
 */

export const PERMISSION = {
  apply: 'condell:stream:apply',
  stop: 'condell:stream:stop',
  read: 'condell:stream:read',
  admin: 'condell:stream:admin',
  takeover: 'condell:stream:takeover',
} as const;

/** The gRPC status codes the contract answers with, by name and number. */
export const GRPC_STATUS = {
  OK: 0,
  INVALID_ARGUMENT: 3,
  NOT_FOUND: 5,
  PERMISSION_DENIED: 7,
  RESOURCE_EXHAUSTED: 8,
  FAILED_PRECONDITION: 9,
  UNIMPLEMENTED: 12,
  INTERNAL: 13,
  UNAVAILABLE: 14,
  UNAUTHENTICATED: 16,
} as const;
export type GrpcStatusName = keyof typeof GRPC_STATUS;

/** A refused action: a gRPC code and the contract's stable `ErrorInfo.reason`, if the code has one. */
export class CondellError extends Error {
  constructor(
    readonly code: Exclude<GrpcStatusName, 'OK'>,
    message: string,
    readonly reason = '',
  ) {
    super(message);
  }
}

export interface Authorizer {
  /** Rejects when the Authorizer cannot be reached or answers with an error. */
  authorize(token: string, permission: string): Promise<AuthorizeDecision>;
}

/** Where the render role's outputs go: Liquidsoap in production, a fake in unit tests. */
export interface OrderRenderer {
  /** Makes the order's outputs exactly `targets`; `tag` names that set, so a repeat changes nothing. */
  sync(tag: string, targets: WireTarget[]): Promise<void>;
  /** Removes every order output; the embedded Icecast and HLS outputs are never touched. */
  clear(): Promise<void>;
}

export interface CondellLogger {
  log(message: string): void;
  warn(message: string): void;
}

export interface CondellControlOptions {
  authorizer: Authorizer;
  renderer: OrderRenderer;
  /** Called with the held order's stream id, and with null when the order ends (gaulatti/palazzo#108-2). */
  onStream: (streamId: string | null) => void;
  logger: CondellLogger;
  serviceVersion: string;
  /** Rule 6: allowed output hosts, lower case. Empty means no restriction. */
  outputHosts: string[];
  resolveKey?: (ref: NonNullable<WireTarget["keyRef"]>) => Promise<string>;
  now?: () => number;
  setTimer?: (callback: () => void, delayMs: number) => unknown;
  clearTimer?: (timer: unknown) => void;
}

export const STREAM_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const TARGET_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
export const OUTPUT_SCHEMES = ['rtmp', 'rtmps', 'icecast'];
export const DECISION_CACHE_MS = 30_000;

interface HeldStream {
  streamId: string;
  holder: string;
  generation: Generation;
  digest: string;
  leaseSeconds: number;
  expiresAt: number;
  timer: unknown;
  state: number;
  targets: WireTarget[];
  lastError: string;
}

type Rpc = 'capabilities' | 'apply' | 'get' | 'list' | 'stop';
const RESULTS = ['ok', ...Object.keys(GRPC_STATUS).filter((name) => name !== 'OK').map((name) => name.toLowerCase())];

/**
 * Wraps an Authorizer with the contract's decision cache: at most 30 s, keyed by the token's hash and the permission.
 * Only answers are cached; an unreachable Authorizer is asked again next time.
 */
export class CachedAuthorizer implements Authorizer {
  private readonly decisions = new Map<string, { at: number; decision: AuthorizeDecision }>();

  constructor(
    private readonly inner: Authorizer,
    private readonly now: () => number = Date.now,
    private readonly ttlMs = DECISION_CACHE_MS,
  ) {}

  async authorize(token: string, permission: string): Promise<AuthorizeDecision> {
    const key = `${createHash('sha256').update(token).digest('hex')} ${permission}`;
    const cached = this.decisions.get(key);
    if (cached && this.now() - cached.at < this.ttlMs) return cached.decision;
    this.decisions.delete(key);
    const decision = await this.inner.authorize(token, permission);
    if (this.decisions.size >= 1_000) this.decisions.delete(this.decisions.keys().next().value!);
    this.decisions.set(key, { at: this.now(), decision });
    return decision;
  }
}

export class CondellControl {
  private readonly streams = new Map<string, HeldStream>();
  private readonly counts = new Map<string, number>();
  private readonly now: () => number;
  private readonly setTimer: (callback: () => void, delayMs: number) => unknown;
  private readonly clearTimer: (timer: unknown) => void;

  constructor(private readonly options: CondellControlOptions) {
    this.now = options.now ?? Date.now;
    this.setTimer =
      options.setTimer ??
      ((callback, delayMs) => {
        const timer = setTimeout(callback, delayMs);
        timer.unref();
        return timer;
      });
    this.clearTimer = options.clearTimer ?? ((timer) => clearTimeout(timer as NodeJS.Timeout));
  }

  capabilities(): CapabilitiesMessage {
    this.count('capabilities', 'ok');
    return {
      contract: 'condell/v1',
      roles: [ROLE_RENDER],
      serviceName: 'palazzo',
      serviceVersion: this.options.serviceVersion,
      maxStreams: 1,
      ingestRtmpUrl: '',
      outputSchemes: OUTPUT_SCHEMES,
    };
  }

  apply(token: string, order: WireOrder): Promise<StreamStatusMessage> {
    return this.audited('apply', token, PERMISSION.apply, order.streamId, order.generation, async (principal) => {
      this.validate(order);
      const targets = await Promise.all(order.outputs.map(async (target) => {
        if (!target.keyRef) return target;
        try {
          if (!this.options.resolveKey) throw new Error();
          const key = await this.options.resolveKey(target.keyRef);
          if (!key) throw new Error();
          return { ...target, key };
        } catch {
          throw new CondellError("UNAVAILABLE", "target credential could not be resolved");
        }
      }));
      const digest = createHash('sha256').update(JSON.stringify(order, (_key, value) => typeof value === "bigint" ? value.toString() : value)).digest('hex');
      let held = this.streams.get(order.streamId);
      if (held && held.holder !== principal) {
        await this.requireTakeover(token, held, 'apply', order.generation);
        this.release(held);
        held = undefined;
      }
      if (held) {
        if (order.generation < held.generation) {
          throw new CondellError('FAILED_PRECONDITION', 'generation is older than the held order', 'stale-generation');
        }
        if (BigInt(order.generation) === BigInt(held.generation) && digest !== held.digest) {
          throw new CondellError('FAILED_PRECONDITION', 'generation was already used for another order', 'generation-conflict');
        }
        this.clearTimer(held.timer);
      } else if (this.streams.size >= 1) {
        throw new CondellError('RESOURCE_EXHAUSTED', 'this service renders one stream at a time', 'capacity');
      }
      const next: HeldStream = {
        streamId: order.streamId,
        holder: principal,
        generation: order.generation,
        digest,
        leaseSeconds: order.leaseSeconds,
        expiresAt: this.now() + order.leaseSeconds * 1_000,
        timer: this.setTimer(() => void this.expire(order.streamId, next), order.leaseSeconds * 1_000),
        state: STATE.ACCEPTED,
        targets,
        lastError: '',
      };
      this.streams.set(order.streamId, next);
      this.options.onStream(order.streamId);
      try {
        await this.options.renderer.sync(digest, targets);
        next.state = STATE.LIVE;
        next.lastError = '';
      } catch {
        next.state = STATE.FAILED;
        next.lastError = 'engine-unavailable';
      }
      return this.status(next);
    });
  }

  get(token: string, streamId: string): Promise<StreamStatusMessage> {
    return this.audited('get', token, PERMISSION.read, streamId, 0, async (principal) => {
      const held = this.streams.get(streamId);
      if (!held || (held.holder !== principal && !(await this.allowed(token, PERMISSION.admin)))) {
        throw new CondellError('NOT_FOUND', 'no such stream');
      }
      return this.status(held);
    });
  }

  list(token: string, allHolders: boolean): Promise<StreamStatusMessage[]> {
    return this.audited('list', token, PERMISSION.read, '', 0, async (principal) => {
      if (allHolders && !(await this.allowed(token, PERMISSION.admin))) {
        throw new CondellError('PERMISSION_DENIED', `${PERMISSION.admin} is required for all holders`);
      }
      return [...this.streams.values()]
        .filter((held) => allHolders || held.holder === principal)
        .map((held) => this.status(held));
    });
  }

  stop(token: string, streamId: string, generation: Generation): Promise<StreamStatusMessage> {
    return this.audited('stop', token, PERMISSION.stop, streamId, generation, async (principal) => {
      const held = this.streams.get(streamId);
      if (!held) throw new CondellError('NOT_FOUND', 'no such stream');
      if (held.holder !== principal) {
        await this.requireTakeover(token, held, 'stop', generation);
      } else if (generation < held.generation) {
        throw new CondellError('FAILED_PRECONDITION', 'generation is older than the held order', 'stale-generation');
      }
      this.release(held);
      await this.clearOutputs();
      return { ...this.status(held), state: STATE.STANDBY, leaseExpiresAt: '' };
    });
  }

  /** Bounded Prometheus families: no stream id, principal, URL or key is ever a label. */
  renderMetrics(): string {
    const lines = [
      '# HELP palazzo_condell_requests_total condell StreamControl requests by method and gRPC result.',
      '# TYPE palazzo_condell_requests_total counter',
    ];
    for (const rpc of ['capabilities', 'apply', 'get', 'list', 'stop']) {
      for (const result of RESULTS) {
        lines.push(`palazzo_condell_requests_total{rpc="${rpc}",result="${result}"} ${this.counts.get(`${rpc} ${result}`) ?? 0}`);
      }
    }
    const held = [...this.streams.values()];
    lines.push(
      '# HELP palazzo_condell_order_active Whether a condell order is held.',
      '# TYPE palazzo_condell_order_active gauge',
      `palazzo_condell_order_active ${held.length}`,
      '# HELP palazzo_condell_order_outputs Outputs added by the held condell order.',
      '# TYPE palazzo_condell_order_outputs gauge',
      `palazzo_condell_order_outputs ${held.reduce((sum, stream) => sum + stream.targets.length, 0)}`,
      '',
    );
    return lines.join('\n');
  }

  /** Rule 1 for every authorized method, then the method; rule 7 audits the outcome without a token or key. */
  private async audited<T>(
    rpc: Rpc,
    bearer: string,
    permission: string,
    streamId: string,
    generation: Generation,
    action: (principal: string) => Promise<T>,
  ): Promise<T> {
    let principal = '';
    try {
      principal = await this.authenticate(bearer, permission);
      const result = await action(principal);
      this.count(rpc, 'ok');
      this.audit(principal, permission, streamId, generation, 'accepted');
      return result;
    } catch (error) {
      const refused =
        error instanceof CondellError ? error : new CondellError('INTERNAL', 'internal error');
      this.count(rpc, refused.code.toLowerCase());
      this.audit(principal, permission, streamId, generation, refused.reason || refused.code.toLowerCase());
      throw refused;
    }
  }

  private async authenticate(bearer: string, permission: string): Promise<string> {
    if (!bearer) throw new CondellError('UNAUTHENTICATED', 'a bearer token is required');
    const decision = await this.decide(bearer, permission);
    if (!decision.authenticated) throw new CondellError('UNAUTHENTICATED', 'the token was not accepted');
    if (!decision.allowed || !decision.principalId) {
      throw new CondellError('PERMISSION_DENIED', `${permission} is required`);
    }
    return decision.principalId;
  }

  private async decide(bearer: string, permission: string): Promise<AuthorizeDecision> {
    try {
      return await this.options.authorizer.authorize(bearer, permission);
    } catch {
      throw new CondellError('UNAVAILABLE', 'the Authorizer is unavailable', 'authorizer-unavailable');
    }
  }

  private async allowed(bearer: string, permission: string): Promise<boolean> {
    const decision = await this.decide(bearer, permission);
    return decision.authenticated && decision.allowed;
  }

  /** Rule 2: another principal's stream is refused unless the caller holds `takeover`, which is logged as one. */
  private async requireTakeover(bearer: string, held: HeldStream, rpc: Rpc, generation: Generation): Promise<void> {
    if (!(await this.allowed(bearer, PERMISSION.takeover))) {
      throw new CondellError('FAILED_PRECONDITION', 'the stream is held by another principal', 'stream-claimed');
    }
    this.options.logger.warn(
      `condell takeover rpc=${rpc} stream=${held.streamId} previous_holder=${held.holder} previous_generation=${held.generation} generation=${generation}`,
    );
  }

  private validate(order: WireOrder): void {
    const invalid = (message: string) => new CondellError('INVALID_ARGUMENT', message);
    if (!STREAM_ID.test(order.streamId)) throw invalid('stream_id does not match the contract pattern');
    if (order.role !== ROLE_RENDER) throw invalid('this service has the render role only');
    if (order.spec !== 'render' || !order.radioAutomation) {
      throw invalid('a render order with a radio_automation source is required');
    }
    if ((typeof order.generation === 'number' && !Number.isSafeInteger(order.generation)) || order.generation < 1 || order.generation > 9223372036854775807n) throw invalid('generation must be positive');
    if (order.leaseSeconds < 30 || order.leaseSeconds > 3_600) throw invalid('lease_seconds must be 30..3600');
    if (order.outputs.length < 1 || order.outputs.length > 20) throw invalid('a render order has 1..20 outputs');
    const ids = new Set<string>();
    for (const target of order.outputs) {
      if (!TARGET_ID.test(target.id) || ids.has(target.id)) throw invalid('target ids must be unique and bounded');
      ids.add(target.id);
      if (target.hasKeyRef && (!target.keyRef || target.key !== null || target.keyRef.provider !== 'aws-secretsmanager' || !target.keyRef.secretId)) throw invalid('invalid key_ref');
      let url: URL;
      try {
        url = new URL(target.url);
      } catch {
        throw invalid('target url is invalid');
      }
      const scheme = url.protocol.slice(0, -1);
      if (!OUTPUT_SCHEMES.includes(scheme)) throw invalid('target scheme must be rtmp, rtmps or icecast');
      if (!url.hostname || url.username || url.password || url.search || url.hash) {
        throw invalid('target url must name a host and carry no credential, query or fragment');
      }
      if (scheme === 'icecast' && url.pathname.length < 2) throw invalid('an icecast target names its mount');
      const hosts = this.options.outputHosts;
      if (hosts.length && !hosts.includes(url.hostname.toLowerCase())) {
        throw new CondellError('PERMISSION_DENIED', 'target host is not an allowed output');
      }
    }
  }

  private async expire(streamId: string, held: HeldStream): Promise<void> {
    if (this.streams.get(streamId) !== held) return;
    this.release(held);
    this.audit(held.holder, PERMISSION.apply, streamId, held.generation, 'lease-expired');
    await this.clearOutputs();
  }

  private release(held: HeldStream): void {
    this.clearTimer(held.timer);
    this.streams.delete(held.streamId);
    this.options.onStream(null);
  }

  private async clearOutputs(): Promise<void> {
    try {
      await this.options.renderer.clear();
    } catch {
      this.options.logger.warn('condell order outputs could not be removed now; the renderer retries');
    }
  }

  private status(held: HeldStream): StreamStatusMessage {
    return {
      streamId: held.streamId,
      generation: held.generation,
      state: held.state,
      holderPrincipalId: held.holder,
      leaseExpiresAt: new Date(held.expiresAt).toISOString(),
      outputs: held.targets.map((target) => ({ id: target.id, state: held.state, lastError: held.lastError })),
    };
  }

  private count(rpc: Rpc, result: string): void {
    const key = `${rpc} ${result}`;
    this.counts.set(key, (this.counts.get(key) ?? 0) + 1);
  }

  private audit(principal: string, permission: string, streamId: string, generation: Generation, outcome: string): void {
    this.options.logger.log(
      `condell decision principal=${principal || '-'} permission=${permission} stream=${STREAM_ID.test(streamId) ? streamId : '-'} generation=${generation} outcome=${outcome}`,
    );
  }
}

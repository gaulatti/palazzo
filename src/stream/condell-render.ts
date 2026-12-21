import type { OrderRenderer } from './condell-control';
import type { WireTarget } from './condell-wire';

/** One order output as the Liquidsoap command `palazzo.order_outputs` takes it (see liquidsoap-script.ts). */
export interface LiquidsoapOrderTarget {
  id: string;
  kind: 'rtmp' | 'icecast';
  /** rtmp: the publish URL, key included; never logged by Palazzo or by Liquidsoap at its log level. */
  url: string;
  host: string;
  port: number;
  mount: string;
  password: string;
}

/**
 * An `rtmp`/`rtmps` target publishes to `<url>/<key>`, the way OBS joins a server and a stream key (a Copacabana
 * `radio` app takes the key `<streamId>?key=<PAT>`). An `icecast://host[:port]/mount` target logs in as the source
 * user with the key as its password.
 */
export function liquidsoapTarget(target: WireTarget): LiquidsoapOrderTarget {
  const url = new URL(target.url);
  if (url.protocol === 'icecast:') {
    return {
      id: target.id,
      kind: 'icecast',
      url: '',
      host: url.hostname,
      port: Number(url.port || 8000),
      mount: decodeURIComponent(url.pathname),
      password: target.key ?? '',
    };
  }
  const base = target.url.replace(/\/+$/, '');
  return {
    id: target.id,
    kind: 'rtmp',
    url: target.key ? `${base}/${target.key}` : base,
    host: '',
    port: 0,
    mount: '',
    password: '',
  };
}

/**
 * Adds and removes the order's outputs in the running Liquidsoap through its command server, so no script reload
 * happens and the embedded Icecast and HLS outputs keep their listeners (gaulatti/palazzo#108-1). A removal that
 * cannot reach the engine is retried until it succeeds or a new order replaces it; an engine restart drops the
 * outputs by itself, and the holder's next renewal adds them back.
 */
export class LiquidsoapOrderOutputs implements OrderRenderer {
  private operation = 0;
  private retryTimer: NodeJS.Timeout | null = null;

  constructor(
    private readonly send: (payload: string) => Promise<string>,
    private readonly retryMs = 2_000,
  ) {}

  async sync(tag: string, targets: WireTarget[]): Promise<void> {
    this.operation += 1;
    this.cancelRetry();
    await this.push(tag, targets.map(liquidsoapTarget));
  }

  async clear(): Promise<void> {
    const operation = ++this.operation;
    this.cancelRetry();
    return this.remove(operation);
  }

  private async remove(operation: number): Promise<void> {
    try {
      await this.push('', []);
    } catch (error) {
      if (operation !== this.operation) throw error;
      this.retryTimer = setTimeout(() => {
        this.retryTimer = null;
        if (operation === this.operation) this.remove(operation).catch(() => undefined);
      }, this.retryMs);
      this.retryTimer.unref();
      throw error;
    }
  }

  private cancelRetry(): void {
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.retryTimer = null;
  }

  private async push(tag: string, outputs: LiquidsoapOrderTarget[]): Promise<void> {
    const answer = (await this.send(JSON.stringify({ tag, outputs }))).trim();
    if (answer !== 'ok' && answer !== 'unchanged') throw new Error('Liquidsoap refused the order outputs');
  }
}

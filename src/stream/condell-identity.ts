import { AsyncLocalStorage } from 'node:async_hooks';
import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

/**
 * The stream this instance renders (gaulatti/palazzo#108-2). A live condell order's `stream_id` names the fillers,
 * the lifecycle and the program routes; with no order, `PROGRAM_ID` is the default. `PROGRAM_ID` is optional: without
 * it and without an order there is no stream, and every program route answers 404.
 */
@Injectable()
export class StreamIdentity {
  private readonly scope = new AsyncLocalStorage<{ id: string | null }>();
  readonly defaultStreamId: string | null;
  private orderStreamId: string | null = null;

  constructor(config: ConfigService) {
    this.defaultStreamId = config.get<string>('PROGRAM_ID')?.trim() || null;
  }

  /** The order's stream id while an order is held, else `PROGRAM_ID`, else null. */
  current(): string | null {
    const scope = this.scope.getStore();
    return scope ? scope.id : this.orderStreamId ?? this.defaultStreamId;
  }

  /** Pin asynchronous work to the identity at submission, including nested dependency calls. */
  capture<T>(operation: () => T): () => T {
    const id = this.current();
    return () => this.scope.run({ id }, operation);
  }

  /** Called by the condell control with the held order's stream id, and with null when it ends; true if it changed. */
  setOrderStreamId(streamId: string | null): boolean {
    if (this.orderStreamId === streamId) return false;
    this.orderStreamId = streamId;
    return true;
  }
}

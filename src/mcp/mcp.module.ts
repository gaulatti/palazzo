import { createHash } from 'node:crypto';
import { Logger, Module } from '@nestjs/common';
import { HttpAdapterHost } from '@nestjs/core';
import { StreamModule } from '../stream/stream.module';
import { StreamService, type ProgramInstantPayload } from '../stream/stream.service';
import { BroadcastLifecycleService } from '../stream/broadcast-lifecycle.service';
import { queueProgramInstant, queueProgramSong } from '../stream/stream.controller';
import { McpController } from './mcp.controller';
import { McpAuthService, UnreachableAuthorize } from './mcp-auth';
import { McpMetrics } from './mcp-metrics';
import { McpOAuthService } from './mcp-oauth';
import type { McpPlayback } from './mcp-tools';
/** Fixed-length idempotency key (the service limits keys to 200 characters). */
export const idempotencyKey = (playbackId: string) => `mcp-${createHash('sha256').update(playbackId).digest('hex').slice(0, 48)}`;
/** The tools write through the REST routes' own code path (queueProgramSong, queueProgramInstant). */
/** The program is read on every call: a condell order's stream id replaces PROGRAM_ID while it is held (#108-2). */
export const createPlayback = (lifecycle: BroadcastLifecycleService, stream: StreamService): McpPlayback => {
  const current = () => lifecycle.programId;
  return {
    programId: current, state: () => lifecycle.getState(),
    queueSong: (url, playbackId, title, artist) => { const programId = current(); return queueProgramSong(lifecycle, stream, programId, idempotencyKey(playbackId), { song: { programId, url, playbackId, title, artist } }); },
    queueJingle: (url, playbackId) => { const programId = current(); return queueProgramInstant(lifecycle, stream, programId, { url, playbackId, programId } as ProgramInstantPayload); } };
};
export const parseForm = (_request: unknown, payload: string, done: (error: null, body: unknown) => void) => done(null, Object.fromEntries(new URLSearchParams(payload)));
const FORM = 'application/x-www-form-urlencoded';
@Module({ imports: [StreamModule], controllers: [McpController], providers: [
  { provide: McpAuthService, inject: [McpMetrics], useFactory: (metrics: McpMetrics) => new McpAuthService(new UnreachableAuthorize(), metrics) },
  { provide: McpOAuthService, inject: [McpMetrics], useFactory: (metrics: McpMetrics) => new McpOAuthService(metrics) },
  { provide: 'MCP_PLAYBACK', inject: [BroadcastLifecycleService, StreamService], useFactory: createPlayback },
  { provide: 'MCP_LOGGER', useFactory: () => new Logger('McpAudit') }] })
export class McpModule {
  constructor(private readonly host: HttpAdapterHost) {}
  onModuleInit(fastify = this.host.httpAdapter?.getInstance?.()): void {
    if (fastify && !fastify.hasContentTypeParser(FORM)) fastify.addContentTypeParser(FORM, { parseAs: 'string' }, parseForm);
  }
}

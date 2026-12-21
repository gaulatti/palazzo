import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { readFileSync } from 'node:fs';
import * as http2 from 'node:http2';
import { GrpcAuthorizer, UnconfiguredAuthorizer } from './condell-authorizer';
import { CachedAuthorizer, CondellControl, CondellError, GRPC_STATUS } from './condell-control';
import { resolveTargetKey } from './condell-secrets';
import { StreamIdentity } from './condell-identity';
import { LiquidsoapOrderOutputs } from './condell-render';
import {
  WireError,
  decodeApplyRequest,
  decodeGetRequest,
  decodeListRequest,
  decodeStopRequest,
  encodeCapabilities,
  encodeListResponse,
  encodeStatusDetails,
  encodeStreamStatus,
  frame,
  unframe,
} from './condell-wire';
import { FillerStoreService } from './filler-store.service';
import { StreamService } from './stream.service';

export const SERVICE_PATH = '/condell.v1.StreamControl/';
const MAX_MESSAGE_BYTES = 1 << 20;

/** Runs one unary `condell.v1.StreamControl` method on a decoded request and answers its encoded reply. */
export async function dispatch(control: CondellControl, method: string, token: string, body: Buffer): Promise<Buffer> {
  switch (method) {
    case 'Capabilities':
      return encodeCapabilities(control.capabilities());
    case 'Apply':
      return encodeStreamStatus(await control.apply(token, decodeApplyRequest(body)));
    case 'Get':
      return encodeStreamStatus(await control.get(token, decodeGetRequest(body).streamId));
    case 'List':
      return encodeListResponse(await control.list(token, decodeListRequest(body).allHolders));
    case 'Stop': {
      const request = decodeStopRequest(body);
      return encodeStreamStatus(await control.stop(token, request.streamId, request.generation));
    }
    default:
      throw new CondellError('UNIMPLEMENTED', 'unknown method');
  }
}

export type GrpcServerStream = Pick<http2.ServerHttp2Stream, 'on' | 'once' | 'respond' | 'end' | 'sendTrailers'> & {
  readonly destroyed: boolean;
};

/**
 * Serves one HTTP/2 stream as a unary gRPC call. Errors are trailers-only answers with the gRPC code, and the
 * contract's reason as a `google.rpc.ErrorInfo` in `grpc-status-details-bin`. Nothing here logs a token or a key.
 */
export function handleStream(control: CondellControl, stream: GrpcServerStream, headers: http2.IncomingHttpHeaders, secure = false): void {
  stream.on('error', () => undefined);
  if (headers[':method'] !== 'POST' || !String(headers['content-type']).startsWith('application/grpc')) {
    stream.respond({ ':status': 415 }, { endStream: true });
    return;
  }
  const chunks: Buffer[] = [];
  let size = 0;
  stream.on('data', (chunk: Buffer) => {
    size += chunk.length;
    if (size <= MAX_MESSAGE_BYTES + 5) chunks.push(chunk);
  });
  stream.on('end', () => {
    void answer();
  });
  const path = String(headers[':path']);
  const token = /^Bearer (\S+)$/i.exec(String(headers.authorization))?.[1] ?? '';
  const answer = async () => {
    try {
      if (!secure && path !== `${SERVICE_PATH}Capabilities`) throw new CondellError('PERMISSION_DENIED', 'TLS is required for control actions');
      if (size > MAX_MESSAGE_BYTES + 5) throw new CondellError('INVALID_ARGUMENT', 'message too large');
      if (!path.startsWith(SERVICE_PATH)) throw new CondellError('UNIMPLEMENTED', 'unknown service');
      const reply = await dispatch(control, path.slice(SERVICE_PATH.length), token, unframe(Buffer.concat(chunks)));
      if (stream.destroyed) return;
      stream.respond({ ':status': 200, 'content-type': 'application/grpc' }, { waitForTrailers: true });
      stream.once('wantTrailers', () => stream.sendTrailers({ 'grpc-status': '0' }));
      stream.end(frame(reply));
    } catch (error) {
      if (stream.destroyed) return;
      const failure =
        error instanceof CondellError
          ? error
          : error instanceof WireError
            ? new CondellError('INVALID_ARGUMENT', error.message)
            : new CondellError('INTERNAL', 'internal error');
      const code = GRPC_STATUS[failure.code];
      stream.respond(
        {
          ':status': 200,
          'content-type': 'application/grpc',
          'grpc-status': String(code),
          'grpc-message': encodeURIComponent(failure.message),
          ...(failure.reason
            ? { 'grpc-status-details-bin': encodeStatusDetails(code, failure.message, failure.reason).toString('base64') }
            : {}),
        },
        { endStream: true },
      );
    }
  };
}

/** Builds the control with its production collaborators from configuration (see docs/condell.md). */
export function createCondellControl(
  config: ConfigService,
  stream: StreamService,
  identity: StreamIdentity,
  fillerStore: FillerStoreService,
): CondellControl {
  const logger = new Logger('Condell');
  const url = config.get<string>('CONDELL_AUTHORIZER_URL')?.trim() ?? '';
  if (url && !/^https?:\/\/[^/]+\/?$/.test(url)) {
    throw new Error('CONDELL_AUTHORIZER_URL must be http(s)://host[:port]');
  }
  const teamId = Number(config.get<string>('CONDELL_TEAM_ID') ?? 0);
  if (!Number.isInteger(teamId) || teamId < 0) throw new Error('CONDELL_TEAM_ID must be a non-negative integer');
  return new CondellControl({
    authorizer: new CachedAuthorizer(url ? new GrpcAuthorizer(url, teamId) : new UnconfiguredAuthorizer()),
    renderer: new LiquidsoapOrderOutputs((payload) => stream.sendOrderOutputs(payload)),
    resolveKey: resolveTargetKey,
    onStream: (streamId) => {
      if (!identity.setOrderStreamId(streamId)) return;
      fillerStore.useCurrentStream().catch(() => logger.error('the filler store could not switch to the stream'));
    },
    logger,
    serviceVersion: config.get<string>('PALAZZO_BUILD_VERSION')?.trim() || 'development',
    outputHosts: (config.get<string>('CONDELL_OUTPUT_HOSTS') ?? '')
      .split(',')
      .map((host) => host.trim().toLowerCase())
      .filter(Boolean),
  });
}

type Listener = Pick<http2.Http2Server, 'on' | 'listen' | 'close'>;

/**
 * The `condell.v1.StreamControl` gRPC endpoint (gaulatti/palazzo#108). It listens on `CONDELL_GRPC_PORT` (default
 * 50051) whether or not `PROGRAM_ID` is set, over TLS when `CONDELL_TLS_CERT_FILE` and `CONDELL_TLS_KEY_FILE` are
 * set. A listener failure is logged and never stops the station.
 */
@Injectable()
export class CondellServer implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger('Condell');
  private server: Listener | null = null;
  /** Replaced in unit tests, so no test opens a socket. */
  factories = {
    plain: (): Listener => http2.createServer(),
    secure: (cert: Buffer, key: Buffer): Listener => http2.createSecureServer({ cert, key }),
    readFile: (path: string): Buffer => readFileSync(path),
  };

  constructor(
    private readonly config: ConfigService,
    private readonly control: CondellControl,
  ) {}

  onModuleInit(): void {
    const port = Number(this.config.get<string>('CONDELL_GRPC_PORT') ?? 50051);
    if (!Number.isInteger(port) || port < 0 || port > 65_535) throw new Error('CONDELL_GRPC_PORT must be a port number');
    const host = this.config.get<string>('CONDELL_GRPC_HOST')?.trim() || '0.0.0.0';
    const cert = this.config.get<string>('CONDELL_TLS_CERT_FILE')?.trim();
    const key = this.config.get<string>('CONDELL_TLS_KEY_FILE')?.trim();
    if (!cert !== !key) throw new Error('CONDELL_TLS_CERT_FILE and CONDELL_TLS_KEY_FILE must be set together');
    const server =
      cert && key ? this.factories.secure(this.factories.readFile(cert), this.factories.readFile(key)) : this.factories.plain();
    server.on('stream', (stream: http2.ServerHttp2Stream, headers: http2.IncomingHttpHeaders) =>
      handleStream(this.control, stream, headers, Boolean(cert)),
    );
    server.on('error', (error: Error) => this.logger.error(`condell gRPC listener failed: ${error.message}`));
    server.listen(port, host, () =>
      this.logger.log(`condell StreamControl listening on ${host}:${port}${cert ? ' over TLS' : ''}`),
    );
    this.server = server;
  }

  onModuleDestroy(): void {
    this.server?.close();
    this.server = null;
  }
}

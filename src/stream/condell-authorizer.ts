import * as http2 from 'node:http2';
import type { Authorizer } from './condell-control';
import {
  decodeAuthorizeResponse,
  encodeAuthorizeRequest,
  frame,
  unframe,
  type AuthorizeDecision,
} from './condell-wire';

export const AUTHORIZE_PATH = '/pompeii.authorization.v1.AuthorizationService/Authorize';

type Connect = (authority: string) => http2.ClientHttp2Session;

/**
 * A client of any Authorizer: a gRPC server implementing exactly `pompeii.authorization.v1.AuthorizationService/
 * Authorize` at `CONDELL_AUTHORIZER_URL` (Pompeii, or condell's standalone `condell-authorizer`). `https://` uses
 * TLS; `http://` is cleartext HTTP/2 for a private network. A failure, a timeout or a non-OK gRPC status rejects,
 * which the control turns into `UNAVAILABLE authorizer-unavailable` (rule 1 fails closed).
 */
export class GrpcAuthorizer implements Authorizer {
  constructor(
    private readonly url: string,
    private readonly teamId: number,
    private readonly timeoutMs = 3_000,
    private readonly connect: Connect = (authority) => http2.connect(authority),
  ) {}

  authorize(token: string, permission: string): Promise<AuthorizeDecision> {
    return new Promise((resolve, reject) => {
      const session = this.connect(this.url);
      const fail = (error: Error) => {
        clearTimeout(timer);
        session.destroy();
        reject(error);
      };
      const timer = setTimeout(() => fail(new Error('the Authorizer did not answer in time')), this.timeoutMs);
      session.on('error', fail);
      const request = session.request({
        ':method': 'POST',
        ':path': AUTHORIZE_PATH,
        'content-type': 'application/grpc',
        te: 'trailers',
      });
      const chunks: Buffer[] = [];
      let status: unknown;
      request.on('response', (headers) => {
        status = headers['grpc-status'];
      });
      request.on('trailers', (trailers) => {
        status = trailers['grpc-status'];
      });
      request.on('data', (chunk: Buffer) => chunks.push(chunk));
      request.on('error', fail);
      request.on('end', () => {
        clearTimeout(timer);
        session.close();
        if (status !== '0') {
          reject(new Error('the Authorizer answered with an error status'));
          return;
        }
        try {
          resolve(decodeAuthorizeResponse(unframe(Buffer.concat(chunks))));
        } catch (error) {
          reject(error as Error);
        }
      });
      request.end(frame(encodeAuthorizeRequest(token, permission, this.teamId)));
    });
  }
}

/** With no `CONDELL_AUTHORIZER_URL` every authorized action fails closed. */
export class UnconfiguredAuthorizer implements Authorizer {
  authorize(): Promise<AuthorizeDecision> {
    return Promise.reject(new Error('CONDELL_AUTHORIZER_URL is not set'));
  }
}

/**
 * A minimal proto3 wire codec for the messages Palazzo exchanges as a condell v1 render service
 * (gaulatti/palazzo#108): the `condell.v1.StreamControl` requests and answers of proto/condell/v1/control.proto, the
 * Authorizer's `pompeii.authorization.v1.Authorize` and the `google.rpc.Status` error details. Hand-written so the
 * service needs no protobuf or gRPC dependency; only the fields of those pinned messages are read or written.
 */

export class WireError extends Error {}

type FieldValue = { wire: number; value: bigint | Buffer };
export type Fields = Map<number, FieldValue[]>;

function readVarint(buffer: Buffer, offset: number): [bigint, number] {
  let result = 0n;
  for (let index = offset, shift = 0n; index < buffer.length && shift < 70n; index += 1, shift += 7n) {
    const byte = buffer[index];
    result |= BigInt(byte & 0x7f) << shift;
    if (byte < 0x80) return [result, index + 1];
  }
  throw new WireError('malformed varint');
}

/** Splits one message into its fields; unknown fields are kept and ignored by the readers below. */
export function decodeFields(buffer: Buffer): Fields {
  const fields: Fields = new Map();
  let offset = 0;
  while (offset < buffer.length) {
    const [tag, afterTag] = readVarint(buffer, offset);
    const field = Number(tag >> 3n);
    const wire = Number(tag & 7n);
    if (field === 0) throw new WireError('field number 0');
    let value: bigint | Buffer;
    if (wire === 0) {
      [value, offset] = readVarint(buffer, afterTag);
    } else if (wire === 2) {
      const [length, start] = readVarint(buffer, afterTag);
      offset = start + Number(length);
      if (offset > buffer.length) throw new WireError('truncated field');
      value = buffer.subarray(start, offset);
    } else if (wire === 1 || wire === 5) {
      offset = afterTag + (wire === 1 ? 8 : 4);
      if (offset > buffer.length) throw new WireError('truncated field');
      value = buffer.subarray(afterTag, offset);
    } else {
      throw new WireError('unsupported wire type');
    }
    fields.set(field, [...(fields.get(field) ?? []), { wire, value }]);
  }
  return fields;
}

function checked(item: FieldValue, wire: number): FieldValue {
  if (item.wire !== wire) throw new WireError('unexpected wire type');
  return item;
}

function lastOf(fields: Fields, field: number, wire: number): FieldValue | undefined {
  const items = fields.get(field);
  return items ? checked(items[items.length - 1], wire) : undefined;
}

export function readString(fields: Fields, field: number): string {
  return (lastOf(fields, field, 2)?.value as Buffer | undefined)?.toString('utf8') ?? '';
}

export function readStrings(fields: Fields, field: number): string[] {
  return (fields.get(field) ?? []).map((item) => (checked(item, 2).value as Buffer).toString('utf8'));
}

export type Generation = number | bigint;

export function readInt64(fields: Fields, field: number): bigint {
  const item = lastOf(fields, field, 0);
  return item ? BigInt.asIntN(64, item.value as bigint) : 0n;
}

/** Small int32 and enum fields only. */
export function readInt(fields: Fields, field: number): number {
  const item = lastOf(fields, field, 0);
  return item ? Number(BigInt.asIntN(64, item.value as bigint)) : 0;
}

export function readBool(fields: Fields, field: number): boolean {
  return readInt(fields, field) !== 0;
}

export function readMessage(fields: Fields, field: number): Fields | null {
  const item = lastOf(fields, field, 2);
  return item ? decodeFields(item.value as Buffer) : null;
}

export function readMessages(fields: Fields, field: number): Fields[] {
  return (fields.get(field) ?? []).map((item) => decodeFields(checked(item, 2).value as Buffer));
}

function varint(value: bigint): Buffer {
  const bytes: number[] = [];
  let rest = BigInt.asUintN(64, value);
  do {
    const low = Number(rest & 0x7fn);
    rest >>= 7n;
    bytes.push(rest ? low | 0x80 : low);
  } while (rest);
  return Buffer.from(bytes);
}

/** Writes proto3 fields in call order; scalar defaults are omitted, as proto3 does. */
export class Writer {
  private readonly parts: Buffer[] = [];

  int(field: number, value: number | bigint | boolean): this {
    const number = BigInt(value);
    if (number !== 0n) this.parts.push(varint(BigInt(field << 3)), varint(BigInt(number)));
    return this;
  }

  string(field: number, value: string): this {
    return value === '' ? this : this.bytes(field, Buffer.from(value, 'utf8'));
  }

  /** A length-delimited field written even when empty: nested and repeated messages. */
  bytes(field: number, value: Buffer): this {
    this.parts.push(varint(BigInt((field << 3) | 2)), varint(BigInt(value.length)), value);
    return this;
  }

  packed(field: number, values: number[]): this {
    return this.bytes(field, Buffer.concat(values.map((value) => varint(BigInt(value)))));
  }

  finish(): Buffer {
    return Buffer.concat(this.parts);
  }
}

/** condell.v1.Role and condell.v1.State, as numbered in control.proto. */
export const ROLE_RENDER = 3;
export const STATE = { ACCEPTED: 1, WAITING_FOR_SIGNAL: 2, LIVE: 3, STANDBY: 4, FAILED: 5, EXPIRED: 6 } as const;

export interface WireTarget {
  id: string;
  url: string;
  /** `Target.key`, or null when the target names no key (or a `key_ref`). */
  key: string | null;
  hasKeyRef: boolean;
  keyRef?: { provider: string; secretId: string; field: string };
}

export interface WireOrder {
  streamId: string;
  role: number;
  generation: Generation;
  leaseSeconds: number;
  /** Which `spec` oneof member was sent: `render` alone, none, or anything else. */
  spec: 'render' | 'other' | 'none';
  /** `RenderSpec.radio_automation`, when that is the render source. */
  radioAutomation: { ref: string } | null;
  outputs: WireTarget[];
  fallback: { url: string; sha256: string } | null;
  labels: Array<[string, string]>;
}

/** condell.v1.ApplyRequest. */
export function decodeApplyRequest(buffer: Buffer): WireOrder {
  const order = readMessage(decodeFields(buffer), 1) ?? new Map();
  const specs = [10, 11, 12].filter((field) => order.has(field));
  const render = readMessage(order, 12);
  const fallback = readMessage(order, 6);
  return {
    streamId: readString(order, 1),
    role: readInt(order, 2),
    generation: readInt64(order, 3),
    leaseSeconds: readInt(order, 4),
    spec: specs.length === 1 && render ? 'render' : specs.length ? 'other' : 'none',
    radioAutomation:
      render && render.has(2) && !render.has(1) ? { ref: readString(readMessage(render, 2)!, 1) } : null,
    outputs: readMessages(order, 5).map((target) => ({
      id: readString(target, 1),
      url: readString(target, 2),
      key: target.has(3) ? readString(target, 3) : null,
      hasKeyRef: target.has(4),
      keyRef: target.has(4) ? { provider: readString(readMessage(target, 4)!, 1), secretId: readString(readMessage(target, 4)!, 2), field: readString(readMessage(target, 4)!, 3) } : undefined,
    })),
    fallback: fallback ? { url: readString(fallback, 1), sha256: readString(fallback, 2) } : null,
    labels: readMessages(order, 7)
      .map((entry): [string, string] => [readString(entry, 1), readString(entry, 2)])
      .sort(([left], [right]) => left.localeCompare(right)),
  };
}

/** condell.v1.GetRequest. */
export function decodeGetRequest(buffer: Buffer): { streamId: string } {
  return { streamId: readString(decodeFields(buffer), 1) };
}

/** condell.v1.ListRequest. */
export function decodeListRequest(buffer: Buffer): { allHolders: boolean } {
  return { allHolders: readBool(decodeFields(buffer), 1) };
}

/** condell.v1.StopRequest. */
export function decodeStopRequest(buffer: Buffer): { streamId: string; generation: Generation } {
  const fields = decodeFields(buffer);
  return { streamId: readString(fields, 1), generation: readInt64(fields, 2) };
}

export interface CapabilitiesMessage {
  contract: string;
  roles: number[];
  serviceName: string;
  serviceVersion: string;
  maxStreams: number;
  ingestRtmpUrl: string;
  outputSchemes: string[];
}

/** condell.v1.Capabilities. */
export function encodeCapabilities(value: CapabilitiesMessage): Buffer {
  const writer = new Writer()
    .string(1, value.contract)
    .packed(2, value.roles)
    .string(3, value.serviceName)
    .string(4, value.serviceVersion)
    .int(5, value.maxStreams)
    .string(6, value.ingestRtmpUrl);
  for (const scheme of value.outputSchemes) writer.string(7, scheme);
  return writer.finish();
}

export interface TargetStatusMessage {
  id: string;
  state: number;
  lastError: string;
}

export interface StreamStatusMessage {
  streamId: string;
  generation: Generation;
  state: number;
  holderPrincipalId: string;
  leaseExpiresAt: string;
  outputs: TargetStatusMessage[];
}

/** condell.v1.StreamStatus. A render service has no ingest: publish_url, input_connected and input_since stay unset. */
export function encodeStreamStatus(value: StreamStatusMessage): Buffer {
  const writer = new Writer()
    .string(1, value.streamId)
    .int(2, value.generation)
    .int(3, value.state)
    .string(4, value.holderPrincipalId)
    .string(5, value.leaseExpiresAt);
  for (const output of value.outputs) {
    writer.bytes(9, new Writer().string(1, output.id).int(2, output.state).string(3, output.lastError).finish());
  }
  return writer.finish();
}

/** condell.v1.ListResponse. */
export function encodeListResponse(streams: StreamStatusMessage[]): Buffer {
  const writer = new Writer();
  for (const stream of streams) writer.bytes(1, encodeStreamStatus(stream));
  return writer.finish();
}

/** pompeii.authorization.v1.AuthorizeRequest. */
export function encodeAuthorizeRequest(token: string, permission: string, teamId: number): Buffer {
  return new Writer().string(1, token).string(2, permission).int(3, teamId).finish();
}

export interface AuthorizeDecision {
  authenticated: boolean;
  allowed: boolean;
  principalId: string;
}

/** pompeii.authorization.v1.AuthorizeResponse: only the fields the condell rules read. */
export function decodeAuthorizeResponse(buffer: Buffer): AuthorizeDecision {
  const fields = decodeFields(buffer);
  return {
    authenticated: readBool(fields, 1),
    allowed: readBool(fields, 2),
    principalId: readString(fields, 7),
  };
}

/** google.rpc.Status carrying one google.rpc.ErrorInfo, for the `grpc-status-details-bin` trailer. */
export function encodeStatusDetails(code: number, message: string, reason: string): Buffer {
  const info = new Writer().string(1, reason).string(2, 'condell').finish();
  const any = new Writer().string(1, 'type.googleapis.com/google.rpc.ErrorInfo').bytes(2, info).finish();
  return new Writer().int(1, code).string(2, message).bytes(3, any).finish();
}

/** One gRPC length-prefixed message (uncompressed). */
export function frame(message: Buffer): Buffer {
  const header = Buffer.alloc(5);
  header.writeUInt32BE(message.length, 1);
  return Buffer.concat([header, message]);
}

/** The single uncompressed message of a unary gRPC body; anything else is refused. */
export function unframe(body: Buffer): Buffer {
  if (body.length < 5 || body[0] !== 0 || body.readUInt32BE(1) !== body.length - 5) {
    throw new WireError('malformed gRPC message frame');
  }
  return body.subarray(5);
}

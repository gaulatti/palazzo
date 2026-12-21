// Test helpers for the condell render role (gaulatti/palazzo#108): a client-side encoder, a fake Authorizer built
// from the vendored token map, a fake renderer, a fake clock and an in-memory HTTP/2 stream. No socket, file or
// engine is touched.
const { EventEmitter } = require('node:events');
const { createHash } = require('node:crypto');
const wire = require('../dist/stream/condell-wire');
const { handleStream } = require('../dist/stream/condell-server');
const authorizerFixture = require('./fixtures/condell-v1/authorizer.json');

const { Writer, decodeFields, readString, readInt, readMessages, readStrings, frame, unframe } = wire;

function encodeOrder(order) {
  const w = new Writer().string(1, order.stream_id).int(2, order.role).int(3, order.generation).int(4, order.lease_seconds);
  for (const t of order.outputs) {
    const target = new Writer().string(1, t.id).string(2, t.url);
    if (t.key !== undefined) target.bytes(3, Buffer.from(t.key));
    if (t.key_ref) target.bytes(4, new Writer().string(1, t.key_ref.provider).string(2, t.key_ref.secret_id).string(3, t.key_ref.field ?? "").finish());
    w.bytes(5, target.finish());
  }
  if (order.fallback) w.bytes(6, new Writer().string(1, order.fallback.url).string(2, order.fallback.sha256).finish());
  for (const [k, v] of Object.entries(order.labels ?? {})) w.bytes(7, new Writer().string(1, k).string(2, v).finish());
  if (order.distribute) w.bytes(11, Buffer.alloc(0));
  if (order.render) {
    const r = new Writer();
    if (order.render.web) r.bytes(1, new Writer().string(1, order.render.web.url).finish());
    if (order.render.radio_automation) r.bytes(2, new Writer().string(1, order.render.radio_automation.ref).finish());
    w.bytes(12, r.finish());
  }
  return new Writer().bytes(1, w.finish()).finish();
}

function decodeStatus(fields) {
  return {
    streamId: readString(fields, 1), generation: readInt(fields, 2), state: readInt(fields, 3),
    holder: readString(fields, 4), leaseExpiresAt: readString(fields, 5),
    outputs: readMessages(fields, 9).map((o) => ({ id: readString(o, 1), state: readInt(o, 2), lastError: readString(o, 3) })),
  };
}

function fakeAuthorizer() {
  const state = { down: false, calls: 0 };
  return {
    state,
    async authorize(token, permission) {
      state.calls += 1;
      if (state.down) throw new Error('down');
      const hash = createHash('sha256').update(token).digest('hex');
      const entry = authorizerFixture.tokens[hash];
      if (!entry || authorizerFixture.revoked.includes(hash)) return { authenticated: false, allowed: false, principalId: '' };
      return { authenticated: true, allowed: entry.permissions.includes(permission), principalId: entry.principal_id };
    },
  };
}

function fakeRenderer() {
  const r = { outputs: [], tags: [], clears: 0, fail: false,
    async sync(tag, targets) { if (r.fail) throw new Error('down'); r.tags.push(tag); r.outputs = targets.map((t) => t.id); },
    async clear() { r.clears += 1; r.outputs = []; } };
  return r;
}

function fakeClock() {
  const clock = { now: 1_700_000_000_000, timers: [] };
  clock.setTimer = (cb, ms) => { const t = { at: clock.now + ms, cb }; clock.timers.push(t); return t; };
  clock.clearTimer = (t) => { clock.timers = clock.timers.filter((x) => x !== t); };
  clock.advance = async (ms) => {
    clock.now += ms;
    for (const t of clock.timers.filter((x) => x.at <= clock.now)) { clock.clearTimer(t); await t.cb(); }
    await new Promise((resolve) => setImmediate(resolve));
  };
  return clock;
}

/** Sends one unary call through handleStream on an in-memory stream; answers code, reason and body. */
function call(control, method, token, body, extraHeaders = {}) {
  return new Promise((resolve) => {
    const stream = new EventEmitter();
    stream.destroyed = false;
    let response;
    stream.respond = (headers, options) => {
      response = headers;
      if (options.endStream) {
        const details = headers['grpc-status-details-bin'];
        let reason = '';
        if (details) {
          const status = decodeFields(Buffer.from(details, 'base64'));
          const any = readMessages(status, 3)[0];
          reason = readString(decodeFields(any.get(2)[0].value), 1);
        }
        resolve({ http: headers[':status'], code: Number(headers['grpc-status'] ?? -1), message: decodeURIComponent(headers['grpc-message'] ?? ''), reason, raw: JSON.stringify(headers) });
      }
    };
    stream.end = (data) => { stream.body = data; stream.emit('wantTrailers'); };
    stream.sendTrailers = (trailers) => resolve({ http: response[':status'], code: Number(trailers['grpc-status']), reason: '', body: unframe(stream.body), raw: stream.body.toString('latin1') });
    const headers = { ':method': 'POST', ':path': `/condell.v1.StreamControl/${method}`, 'content-type': 'application/grpc', ...extraHeaders };
    if (token) headers.authorization = `Bearer ${token}`;
    handleStream(control, stream, headers, true);
    stream.emit('data', frame(body));
    stream.emit('end');
  });
}

module.exports = { encodeOrder, decodeStatus, fakeAuthorizer, fakeRenderer, fakeClock, call, wire, readStrings };

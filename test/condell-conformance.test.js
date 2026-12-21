// gaulatti/palazzo#108-5: the vendored, pinned condell v1 render-role cases (test/fixtures/condell-v1), including
// every anti-seizure rule a render service enforces (1, 2, 3, 6). Unit test: fake Authorizer, renderer and clock.
const assert = require('node:assert/strict');
const test = require('node:test');
const cases = require('./fixtures/condell-v1/render-cases.json');
const { CondellControl, CachedAuthorizer, GRPC_STATUS } = require('../dist/stream/condell-control');
const { encodeOrder, decodeStatus, fakeAuthorizer, fakeRenderer, fakeClock, call, wire, readStrings } = require('./condell-harness');

const STATES = { 1: 'ACCEPTED', 2: 'WAITING_FOR_SIGNAL', 3: 'LIVE', 4: 'STANDBY', 5: 'FAILED', 6: 'EXPIRED' };

function orderFor(overrides = {}) {
  const order = { ...structuredClone(cases.defaults.order), ...structuredClone(overrides) };
  if (order.outputs === '21x') order.outputs = Array.from({ length: 21 }, (_, i) => ({ id: `t${i}`, url: 'rtmp://host/app' }));
  return order;
}

for (const testCase of cases.cases) {
  test(`condell v1 render case ${testCase.id}`, async () => {
    const authorizer = fakeAuthorizer();
    const renderer = fakeRenderer();
    const clock = fakeClock();
    const logs = [];
    const config = testCase.config ?? {};
    const control = new CondellControl({
      authorizer: new CachedAuthorizer(authorizer, () => clock.now),
      renderer,
      onStream: () => undefined,
      logger: { log: (m) => logs.push(m), warn: (m) => logs.push(m) },
      serviceVersion: 'test',
      outputHosts: (config.CONDELL_OUTPUT_HOSTS ?? '').split(',').map((h) => h.trim().toLowerCase()).filter(Boolean),
      now: () => clock.now, setTimer: clock.setTimer, clearTimer: clock.clearTimer,
    });
    const secrets = ['tok-', 'SECRETKEY', 'source-password', 'carol-key'];
    const raws = [];
    for (const [index, step] of testCase.steps.entries()) {
      const where = `${testCase.id} step ${index}`;
      if (step.advance_seconds) { await clock.advance(step.advance_seconds * 1000); continue; }
      if (step.authorizer) { authorizer.state.down = step.authorizer === 'down'; continue; }
      if (step.expect_renderer) {
        assert.deepEqual(renderer.outputs, step.expect_renderer.outputs, where);
        if (step.expect_renderer.syncs_with_new_tag !== undefined) assert.equal(new Set(renderer.tags).size, step.expect_renderer.syncs_with_new_tag, where);
        continue;
      }
      if (step.expect_log) { assert.ok(logs.some((line) => line.includes(step.expect_log)), `${where}: ${logs.join('\n')}`); continue; }
      let body;
      if (step.rpc === 'Apply') body = encodeOrder(orderFor(step.order));
      else if (step.rpc === 'Get') body = new wire.Writer().string(1, step.stream_id).finish();
      else if (step.rpc === 'List') body = new wire.Writer().int(1, Boolean(step.all_holders)).finish();
      else if (step.rpc === 'Stop') body = new wire.Writer().string(1, step.stream_id).int(2, step.generation).finish();
      else body = Buffer.alloc(0);
      const answer = await call(control, step.rpc, step.token, body);
      raws.push(answer.raw);
      assert.equal(answer.code, GRPC_STATUS[step.expect.code], `${where}: ${answer.message}`);
      if (step.expect.reason !== undefined) assert.equal(answer.reason, step.expect.reason, where);
      if (answer.code !== 0) continue;
      const fields = wire.decodeFields(answer.body);
      if (step.rpc === 'Capabilities') {
        assert.equal(wire.readString(fields, 1), step.expect.contract);
        assert.deepEqual([...fields.get(2)[0].value], step.expect.roles);
        assert.equal(wire.readInt(fields, 5), step.expect.max_streams);
        assert.deepEqual(readStrings(fields, 7), step.expect.output_schemes);
      } else if (step.rpc === 'List') {
        assert.equal(wire.readMessages(fields, 1).length, step.expect.streams, where);
      } else {
        const status = decodeStatus(fields);
        if (step.expect.holder) assert.equal(status.holder, step.expect.holder, where);
        if (step.expect.generation !== undefined) assert.equal(status.generation, step.expect.generation, where);
        if (step.expect.state) assert.equal(STATES[status.state], step.expect.state, where);
      }
    }
    // Rule 7 and the key rule: no answer and no log line carries a token or a target key.
    for (const text of [...raws, ...logs]) for (const secret of secrets) assert.ok(!text.includes(secret), `${testCase.id} leaked ${secret}`);
  });
}

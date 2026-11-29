// gaulatti/palazzo#74: a command that arrives while the engine is starting is
// held, within a bound: it runs once, or it is refused and never runs.
const assert = require('node:assert/strict');
const test = require('node:test');
const cp = require('node:child_process');
const { EventEmitter } = require('node:events');
const { identityRelay } = require('./media-relay-stub');
const { StreamService, ENGINE_START_HOLD_MS } = require('../dist/stream/stream.service');
const { PlaybackTelemetryService } = require('../dist/stream/playback-telemetry.service');

const flush = async () => { for (let i = 0; i < 5; i += 1) await new Promise(setImmediate); };

function station(t) {
  const config = { get: () => undefined };
  const telemetry = new PlaybackTelemetryService(config);
  const service = new StreamService(config, telemetry, { getRuntimeState: () => ({ activeVersion: null }) }, identityRelay);
  service.logger = { log() {}, debug() {}, error() {}, warn() {} };
  const sent = [];
  let listening = false;
  service.telnet = {
    send: async (command) => {
      if (!listening) throw new Error('connect ECONNREFUSED');
      sent.push(command);
      return JSON.stringify(command === 'palazzo.events' ? [] : { liquidsoap_sequence: 0, playing: false, sampled_at: Date.now() / 1000 });
    },
    close() {},
  };
  let child;
  t.mock.method(cp, 'spawn', () => {
    child = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter(), exitCode: null });
    child.kill = () => { child.exitCode = 0; child.emit('close', 0); return true; };
    return child;
  });
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  service.startLiquidsoap('/fixture/stream.liq');
  t.after(() => service.onModuleDestroy());
  const command = () => {
    const outcome = { state: 'held' };
    service.stopAllInstants().then(() => { outcome.state = 'ran'; }, (error) => { outcome.state = 'refused'; outcome.status = error.getStatus?.(); });
    return outcome;
  };
  const answer = async () => { listening = true; await service.pollTelemetry(); await flush(); };
  const runs = () => sent.filter((item) => item === 'instants.skip').length;
  const holds = async () => (await telemetry.renderMetrics()).split('\n').filter((line) => line.includes('startup_hold'));
  return { service, command, answer, runs, holds, exit: () => child.emit('close', 1) };
}

test('the bound is 5 s', () => assert.equal(ENGINE_START_HOLD_MS, 5_000));

test('a held command runs once, when the engine answers within the bound', async (t) => {
  const s = station(t);
  const outcome = s.command();
  t.mock.timers.tick(ENGINE_START_HOLD_MS - 1);
  await flush();
  assert.equal(outcome.state, 'held');
  assert.equal(s.runs(), 0);
  await s.answer();
  assert.equal(outcome.state, 'ran');
  assert.equal(s.runs(), 1);
  // Later polls and the old bound passing do not run it again.
  await s.answer();
  t.mock.timers.tick(ENGINE_START_HOLD_MS);
  await flush();
  assert.equal(s.runs(), 1);
  assert.match((await s.holds()).join('\n'), /result="success"\} 1/);
});

test('past the bound a held command is refused with 503 and never runs, even once the engine answers', async (t) => {
  const s = station(t);
  const outcome = s.command();
  t.mock.timers.tick(ENGINE_START_HOLD_MS);
  await flush();
  assert.equal(outcome.state, 'refused');
  assert.equal(outcome.status, 503);
  await s.answer();
  t.mock.timers.tick(60_000);
  await flush();
  assert.equal(s.runs(), 0);
  assert.match((await s.holds()).join('\n'), /result="failure"\} 1/);
  // The next command is not held at all.
  const next = s.command();
  await flush();
  assert.equal(next.state, 'ran');
  assert.equal(s.runs(), 1);
});

test('the bound runs from arrival: a command still queued past it is refused', async (t) => {
  const s = station(t);
  let release;
  s.service.operationTail = new Promise((resolve) => { release = resolve; });
  const outcome = s.command();
  await s.answer();
  t.mock.timers.tick(ENGINE_START_HOLD_MS);
  release();
  await flush();
  assert.equal(outcome.state, 'refused');
  assert.equal(s.runs(), 0);
});

test('an engine that exits while starting refuses what it holds', async (t) => {
  const s = station(t);
  const outcome = s.command();
  s.exit();
  await flush();
  assert.equal(outcome.state, 'refused');
  assert.equal(s.runs(), 0);
});

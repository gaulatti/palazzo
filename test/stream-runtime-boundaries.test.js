const assert = require('node:assert/strict');
const { identityRelay } = require('./media-relay-stub');
const test = require('node:test');
const cp = require('node:child_process');
const fs = require('node:fs/promises');
const { EventEmitter } = require('node:events');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { StreamService, FILLER_VERIFY_DELAY_MS } = require('../dist/stream/stream.service');
const { PlaybackTelemetryService } = require('../dist/stream/playback-telemetry.service');
const { commandShim } = require('./command-shim');

async function fixture(t, values = {}, pipes = true) {
  const root = await fs.mkdtemp(join(tmpdir(), 'palazzo-process-boundary-'));
  const config = { get: (key) => ({ PLAYOUT_COMMAND_JOURNAL_PATH: join(root, 'commands.json'), PLAYBACK_EVENT_SEQUENCE_PATH: join(root, 'events.json'), ...values })[key] };
  const telemetry = new PlaybackTelemetryService(config);
  const filler = { initialize: async () => {}, activePlaylistPath: '/fixture/active.m3u', getRuntimeState: () => ({ activeVersion: null }) };
  const service = new StreamService(config, telemetry, filler, identityRelay);
  service.logger = { log() {}, debug() {}, error() {}, warn() {} };
  const commands = [];
  service.telnet = {
    send: async (command) => { commands.push(command); return JSON.stringify(command === 'palazzo.events' ? [] : { liquidsoap_sequence: 0, playing: false, sampled_at: Date.now() / 1000 }); },
    close() {},
  };
  const children = [];
  t.mock.method(cp, 'spawn', (file, args, options) => {
    assert.equal(file, 'liquidsoap');
    assert.deepEqual(args, ['/tmp/palazzo/stream.liq']);
    assert.deepEqual(options.stdio, ['ignore', 'pipe', 'pipe']);
    const child = Object.assign(new EventEmitter(), { stdout: pipes ? new EventEmitter() : null, stderr: pipes ? new EventEmitter() : null, exitCode: null });
    child.kill = () => { child.exitCode = 0; child.emit('close', 0); return true; };
    children.push(child);
    return child;
  });
  // Redirect only the fixed script path to this fixture's private directory;
  // never overwrite another local Palazzo process's /tmp/palazzo/stream.liq.
  const mkdir = fs.mkdir;
  const writeFile = fs.writeFile;
  const translate = (path) => path === '/tmp/palazzo' ? join(root, 'script') : path === '/tmp/palazzo/stream.liq' ? join(root, 'script/stream.liq') : path;
  t.mock.method(fs, 'mkdir', (path, ...args) => mkdir(translate(path), ...args));
  t.mock.method(fs, 'writeFile', (path, ...args) => writeFile(translate(path), ...args));
  t.after(async () => { service.onModuleDestroy(); await fs.rm(root, { recursive: true, force: true }); });
  return { service, telemetry, children, commands, script: () => fs.readFile(join(root, 'script/stream.liq'), 'utf8') };
}

for (const hz of [undefined, 'not-a-number', '0']) {
  test(`startup validates the generated script, polls and releases the real lifecycle with sample rate ${hz}`, async (t) => {
    const shim = await commandShim(t, 'liquidsoap');
    await shim.configure({ stdout: 'validated' });
    const context = await fixture(t, hz === undefined ? {} : { TELEMETRY_LEVEL_HZ: hz, ICECAST_MOUNT: '/custom', STREAM_NAME: 'Fixture', ICECAST_PORT: '8001', ICECAST_SOURCE_PASSWORD: 'fixture-value', STREAM_GENRE: 'Test', BITRATE: '192', RTMP_URL: 'rtmp://media.example.test/live' });
    t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'] });
    await context.service.onModuleInit();
    await new Promise(setImmediate);
    assert.deepEqual(await shim.arguments(), ['--check', '/tmp/palazzo/stream.liq']);
    assert.match(await context.script(), /settings\.server\.telnet\.bind_addr := "127\.0\.0\.1"/);
    assert.equal(context.service.getStatus().running, true);
    assert.equal(context.service.getStatus().mount, hz === undefined ? '/stream' : '/custom');
    assert.ok(context.commands.includes('palazzo.snapshot'));
    t.mock.timers.tick(1000);
    await new Promise(setImmediate);
    context.service.onModuleDestroy();
    assert.equal(context.service.getStatus().running, false);
    assert.equal(context.telemetry.getState().liquidsoap.running, false);
    assert.match(await context.telemetry.renderMetrics(), /operation="process_exit",result="success"\} 1/);
  });
}

test('process exits use bounded exponential restart, reset after stability and stop retrying on shutdown', async (t) => {
  const context = await fixture(t);
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'] });
  context.service.startLiquidsoap('/tmp/palazzo/stream.liq');
  const first = context.children[0];
  first.stdout.emit('data', Buffer.from('engine stdout'));
  first.stderr.emit('data', Buffer.from('engine stderr'));
  first.emit('error', new Error('spawn failure'));
  for (const delay of [100, 200, 400, 800, 1600, 2000]) {
    const count = context.children.length;
    context.children.at(-1).exitCode = 1;
    context.children.at(-1).emit('close', 1);
    assert.equal(context.service.getStatus().running, false);
    t.mock.timers.tick(delay - 1);
    assert.equal(context.children.length, count);
    t.mock.timers.tick(1);
    assert.equal(context.children.length, count + 1);
  }
  t.mock.timers.tick(5000);
  assert.equal(context.service.restartAttempt, 0);
  context.children.at(-1).emit('close', 1);
  context.service.onModuleDestroy();
  const count = context.children.length;
  t.mock.timers.tick(10000);
  assert.equal(context.children.length, count);
  assert.match(await context.telemetry.renderMetrics(), /operation="process_restart"\} 7/);
});

test('late close events cannot discard replacement processes, and exited processes are not stable', async (t) => {
  const context = await fixture(t, {}, false);
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'] });
  context.service.startLiquidsoap('/tmp/palazzo/stream.liq');
  const old = context.children[0];
  context.service.startLiquidsoap('/tmp/palazzo/stream.liq');
  old.emit('close', 1);
  assert.equal(context.service.process, context.children[1]);
  context.children[1].exitCode = 1;
  context.service.restartAttempt = 4;
  // The pending restart is canceled to isolate the exit-before-close window.
  clearTimeout(context.service.restartTimer);
  t.mock.timers.tick(5000);
  assert.equal(context.service.restartAttempt, 4);
  context.service.onModuleDestroy();
});

test('failed script validation never spawns an unchecked long-lived engine', async (t) => {
  const shim = await commandShim(t, 'liquidsoap');
  await shim.configure({ code: 1, stderr: 'invalid script' });
  const context = await fixture(t);
  await assert.rejects(context.service.onModuleInit(), /invalid script/);
  assert.equal(context.children.length, 0);
});

// gaulatti/palazzo#74: on the station the filler binding and the script check each take seconds, and every one is off air.
test('the script is checked while the filler binds, and the engine waits for both', async (t) => {
  const shim = await commandShim(t, 'liquidsoap');
  await shim.configure({ stdout: 'validated' });
  const context = await fixture(t);
  let bound;
  context.service.fillerStore.initialize = () => new Promise((resolve) => { bound = resolve; });
  const phases = [];
  context.service.logger.log = (message) => { if (message?.event === 'startup.phase') phases.push(message.phase); };
  const starting = context.service.onModuleInit();
  // The check finishes with the filler still binding, and nothing is spawned yet.
  for (let i = 0; i < 500 && !phases.includes('script_checked'); i += 1) await new Promise((resolve) => setTimeout(resolve, 10));
  assert.deepEqual(phases, ['script_checked']);
  assert.deepEqual(await shim.arguments(), ['--check', '/tmp/palazzo/stream.liq']);
  assert.equal(context.children.length, 0);
  bound();
  await starting;
  assert.equal(context.children.length, 1);
  assert.deepEqual(phases, ['script_checked', 'filler_ready', 'engine_spawned']);
});

test('a script that fails its check while the filler still binds fails startup, once the filler is done', async (t) => {
  const shim = await commandShim(t, 'liquidsoap');
  await shim.configure({ code: 1, stderr: 'invalid script' });
  const context = await fixture(t);
  context.service.fillerStore.initialize = () => new Promise((resolve) => setTimeout(resolve, 500));
  await assert.rejects(context.service.onModuleInit(), /invalid script/);
  assert.equal(context.children.length, 0);
});

for (const outcome of ['succeeds', 'fails']) {
  test(`the unbound filler versions are verified only after the engine has been up a while, and the check ${outcome}`, async (t) => {
    const shim = await commandShim(t, 'liquidsoap');
    await shim.configure({ stdout: 'validated' });
    const context = await fixture(t);
    let verified = 0;
    const errors = [];
    context.service.logger.error = (message) => errors.push(message);
    context.service.fillerStore.verifyPreparedVersions = async () => { verified += 1; if (outcome === 'fails') throw new Error('disk'); };
    t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'] });
    await context.service.onModuleInit();
    t.mock.timers.tick(FILLER_VERIFY_DELAY_MS - 1);
    assert.equal(verified, 0);
    t.mock.timers.tick(1);
    await new Promise(setImmediate);
    assert.equal(verified, 1);
    assert.equal(errors.includes('verifying prepared filler versions failed'), outcome === 'fails');
  });
}

test('the service reconnect observer publishes its real bounded dependency metric', async () => {
  const config = { get: () => undefined };
  const telemetry = new PlaybackTelemetryService(config);
  const service = new StreamService(config, telemetry, {}, identityRelay);
  service.telnet.options.onReconnect();
  assert.match(await telemetry.renderMetrics(), /operation="telnet_connect"\} 1/);
  service.onModuleDestroy();
});

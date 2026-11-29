// gaulatti/palazzo#74: a restart does not repeat a script check the same build
// already passed for the same script. Anything else is checked.
const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { identityRelay } = require('./media-relay-stub');
const { StreamService } = require('../dist/stream/stream.service');
const { PlaybackTelemetryService } = require('../dist/stream/playback-telemetry.service');
const { commandShim } = require('./command-shim');

async function station(t) {
  const root = await fs.mkdtemp(join(tmpdir(), 'palazzo-check-record-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const shim = await commandShim(t, 'liquidsoap');
  await shim.configure({ stdout: 'validated' });
  const mkdir = fs.mkdir;
  const writeFile = fs.writeFile;
  const translate = (path) => path === '/tmp/palazzo' ? join(root, 'script') : path === '/tmp/palazzo/stream.liq' ? join(root, 'script/stream.liq') : path;
  t.mock.method(fs, 'mkdir', (path, ...args) => mkdir(translate(path), ...args));
  t.mock.method(fs, 'writeFile', (path, ...args) => writeFile(translate(path), ...args));
  const warnings = [];
  const records = join(root, 'cache');
  const prepare = async (values, directory = records) => {
    const config = { get: (key) => values[key] };
    const service = new StreamService(config, new PlaybackTelemetryService(config), { activePlaylistPath: '/fixture/active.m3u' }, identityRelay);
    service.logger = { log() {}, debug() {}, error() {}, warn: (message) => warnings.push(message) };
    service.checkedScriptDirectory = directory;
    await service.prepareScript('/stream');
    service.onModuleDestroy();
  };
  return { prepare, shim, records, warnings, root };
}

const recorded = async (directory) => (await fs.readdir(directory).catch(() => [])).filter((name) => name.startsWith('palazzo-checked-'));

test('the same build and script are checked once; a new build or script is checked again', async (t) => {
  const s = await station(t);
  const build = { PALAZZO_BUILD_VERSION: 'aaa111', ICECAST_SOURCE_PASSWORD: 'one' };
  await s.prepare(build);
  assert.equal((await recorded(s.records)).length, 1);
  await s.prepare(build);
  assert.equal((await recorded(s.records)).length, 1);
  await s.prepare({ ...build, PALAZZO_BUILD_VERSION: 'bbb222' });
  assert.equal((await recorded(s.records)).length, 2);
  await s.prepare({ ...build, ICECAST_SOURCE_PASSWORD: 'two' });
  assert.equal((await recorded(s.records)).length, 3);
});

test('a recorded script starts without running the check, and a failed check records nothing', async (t) => {
  const s = await station(t);
  const config = { get: (key) => ({ PALAZZO_BUILD_VERSION: 'aaa111' })[key] };
  const service = () => {
    const made = new StreamService(config, new PlaybackTelemetryService(config), { activePlaylistPath: '/fixture/active.m3u' }, identityRelay);
    made.logger = { log() {}, debug() {}, error() {}, warn() {} };
    made.checkedScriptDirectory = s.records;
    t.after(() => made.onModuleDestroy());
    return made;
  };
  await s.shim.configure({ code: 1, stderr: 'invalid script' });
  await assert.rejects(service().prepareScript('/stream'), /invalid script/);
  assert.deepEqual(await recorded(s.records), []);
  await s.shim.configure({ stdout: 'validated' });
  await service().prepareScript('/stream');
  // The engine would now refuse: a skipped check cannot see that.
  await s.shim.configure({ code: 1, stderr: 'invalid script' });
  await service().prepareScript('/stream');
});

test('an unidentified build always checks, and an unwritable record does not fail the start', async (t) => {
  const s = await station(t);
  for (const build of [undefined, 'development']) await s.prepare({ PALAZZO_BUILD_VERSION: build });
  assert.deepEqual(await recorded(s.records), []);
  const blocked = join(s.root, 'blocked');
  await fs.writeFile(blocked, 'a file, not a directory');
  await s.prepare({ PALAZZO_BUILD_VERSION: 'aaa111' }, join(blocked, 'cache'));
  assert.ok(s.warnings.includes('recording the passed script check failed'));
});

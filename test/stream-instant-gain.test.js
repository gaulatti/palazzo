const assert = require('node:assert/strict');
const { identityRelay } = require('./media-relay-stub');
const test = require('node:test');
const fs = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { StreamService, parseLiveInputGainDb } = require('../dist/stream/stream.service');
const { PlaybackTelemetryService } = require('../dist/stream/playback-telemetry.service');
const { mediaProbeResult } = require('./media-probe-fixture');

async function fixture(t, values = {}) {
  const root = await fs.mkdtemp(join(tmpdir(), 'palazzo-instant-gain-'));
  const path = join(root, 'commands.json');
  const config = { get: (key) => ({ PLAYOUT_COMMAND_JOURNAL_PATH: path, ...values })[key] };
  const telemetry = new PlaybackTelemetryService(config);
  const service = new StreamService(config, telemetry, { getRuntimeState: () => ({}) }, identityRelay);
  service.logger = { log() {}, debug() {}, warn() {}, error() {} };
  service.assetProbe = async () => mediaProbeResult();
  const commands = [];
  service.telnet = { send: async (command) => { commands.push(command); return 'ok'; }, close() {} };
  t.after(async () => { service.onModuleDestroy(); await fs.rm(root, { recursive: true, force: true }); });
  return { service, telemetry, commands };
}

const url = 'https://media.example.test/instant.wav';

test('an instant with gainDb is annotated with liq_amplify = 10^(gainDb/20) and no volume path', async (t) => {
  const { service, commands } = await fixture(t);
  await service.playInstant({ url, playbackRequestId: 'g-6', gainDb: -6, volume: 0.25 });
  assert.equal(commands.length, 1);
  assert.match(commands[0], /liq_amplify="0\.5011872336272722"/);
  // The volume path is omitted: a second liq_amplify would make the annotation ambiguous.
  assert.equal(commands[0].match(/liq_amplify=/g).length, 1);
});

test('gainDb at the -24 and 0 limits is accepted', async (t) => {
  const { service, commands } = await fixture(t);
  await service.playInstant({ url, playbackRequestId: 'g-0', gainDb: 0 });
  await service.playInstant({ url, playbackRequestId: 'g-24', gainDb: -24 });
  assert.match(commands[0], /liq_amplify="1"/);
  assert.match(commands[1], /liq_amplify="0\.06309573444801933"/);
});

test('gainDb outside -24..0, or not a finite number, is refused with 400 before any engine command', async (t) => {
  const { service, commands } = await fixture(t);
  for (const gainDb of [1, 12, -25, Number.NaN, Number.POSITIVE_INFINITY, '-6', null]) {
    await assert.rejects(
      service.playInstant({ url, gainDb }),
      (error) => error.getStatus() === 400 && /gainDb must be a number between -24 and 0/.test(error.message),
      `gainDb ${String(gainDb)}`,
    );
  }
  assert.equal(commands.length, 0);
});

test('an instant without gainDb is annotated exactly as before: volume alone, or nothing', async (t) => {
  const { service, commands } = await fixture(t);
  await service.playInstant({ url, playbackRequestId: 'plain' });
  await service.playInstant({ url, playbackRequestId: 'vol', volume: 0.5 });
  assert.doesNotMatch(commands[0], /liq_amplify/);
  assert.match(commands[1], /liq_amplify="0\.5"/);
});

test('LIVE_INPUT_GAIN_DB is 0 dB when unset or empty, and a value in range is read as dB', () => {
  assert.equal(parseLiveInputGainDb(undefined), 0);
  assert.equal(parseLiveInputGainDb(''), 0);
  assert.equal(parseLiveInputGainDb(' -3.5 '), -3.5);
  assert.equal(parseLiveInputGainDb('12'), 12);
});

test('an invalid LIVE_INPUT_GAIN_DB throws, so the station does not start', () => {
  for (const raw of ['13', '-25', 'loud', 'NaN', 'Infinity', '1e1', '0x4']) {
    assert.throws(() => parseLiveInputGainDb(raw), /LIVE_INPUT_GAIN_DB must be a number from -24 to 12/, raw);
  }
});

test('the limiter gain reduction gauge is in the metric output, with no labels', async (t) => {
  const { telemetry } = await fixture(t);
  const snapshot = {
    liquidsoap_sequence: 1, playing: false, playback_request_id: '', title: '', artist: '', cover_url: '', url: '',
    started_at: 0, elapsed: 0, remaining: 0, song_rms: 0, song_peak: 0, instant_rms: 0, instant_peak: 0,
    intro_playing: false, intro_playback_id: '', intro_parent_playback_id: '', intro_program_id: '',
    intro_request_id: '', intro_url: '', intro_started_at: 0, intro_rms: 0, intro_peak: 0,
    output_rms: 0.2, output_peak: 0.5, limiter_gain_reduction_db: 4.25, icecast_connected: true,
    sampled_at: Date.now() / 1_000,
  };
  telemetry.apply(snapshot, []);
  const metrics = await telemetry.renderMetrics();
  assert.match(metrics, /^# TYPE palazzo_program_limiter_gain_reduction_db gauge$/m);
  assert.match(metrics, /^palazzo_program_limiter_gain_reduction_db 4\.25$/m);
  assert.doesNotMatch(metrics, /^palazzo_program_limiter_gain_reduction_db\{/m);
});

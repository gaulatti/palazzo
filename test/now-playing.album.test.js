const assert = require('node:assert/strict');
const test = require('node:test');
const { BadRequestException } = require('@nestjs/common');
const {
  PlaybackTelemetryService,
} = require('../dist/stream/playback-telemetry.service.js');
const { optionalAlbum } = require('../dist/stream/stream.service.js');

function service() {
  return new PlaybackTelemetryService({
    get: (key) =>
      ({ PALAZZO_INSTANCE_ID: 'test-palazzo', PALAZZO_BUILD_VERSION: 'build-test' })[key],
  });
}

function snapshot(overrides = {}) {
  return {
    liquidsoap_sequence: 1,
    playing: true,
    playback_request_id: 'request-1',
    title: 'Test title',
    artist: 'Test artist',
    cover_url: 'https://example.test/cover.jpg',
    url: 'https://example.test/audio.mp3',
    started_at: 1_700_000_000,
    elapsed: 2.5,
    remaining: 7.5,
    song_rms: 0.2,
    song_peak: 0.4,
    instant_rms: 0.1,
    instant_peak: 0.3,
    intro_playing: false,
    intro_playback_id: '',
    intro_parent_playback_id: '',
    intro_program_id: '',
    intro_request_id: '',
    intro_url: '',
    intro_started_at: 0,
    intro_rms: 0,
    intro_peak: 0,
    output_rms: 0.25,
    output_peak: 0.5,
    icecast_connected: true,
    sampled_at: 1_700_000_002.5,
    ...overrides,
  };
}

// A snapshot sampled before the start (sequence 0) that is not playing does not erase the start in the same poll.
const beforeStart = () => snapshot({ playing: false, liquidsoap_sequence: 0 });

function lifecycle(sequence, event_type, overrides = {}) {
  return {
    sequence,
    event_type,
    playback_request_id: 'request-1',
    playback_id: 'request-1',
    parent_playback_id: '',
    program_id: 'program-one',
    title: 'Test title',
    artist: 'Test artist',
    cover_url: 'https://example.test/cover.jpg',
    url: 'https://example.test/audio.mp3',
    occurred_at: 1_700_000_000 + sequence,
    ...overrides,
  };
}

test('the album on air is the file tag from a track start', () => {
  const telemetry = service();
  telemetry.apply(beforeStart(), [
    lifecycle(1, 'track_started', { album: 'Tag Album' }),
  ]);
  assert.equal(telemetry.currentAlbum(), 'Tag Album');
});

test('the album on air is the file tag from the snapshot', () => {
  const telemetry = service();
  telemetry.apply(snapshot({ album: 'Snapshot Album' }), []);
  assert.equal(telemetry.currentAlbum(), 'Snapshot Album');
});

test('a file without an album tag takes the album the song command sent', () => {
  const telemetry = service();
  telemetry.rememberCommandAlbum('request-1', 'Command Album');
  telemetry.apply(beforeStart(), [
    lifecycle(1, 'track_started', { album: '' }),
  ]);
  assert.equal(telemetry.currentAlbum(), 'Command Album');
});

test('the file tag wins over the album the song command sent', () => {
  const telemetry = service();
  telemetry.rememberCommandAlbum('request-1', 'Command Album');
  telemetry.apply(beforeStart(), [
    lifecycle(1, 'track_started', { album: 'Tag Album' }),
  ]);
  assert.equal(telemetry.currentAlbum(), 'Tag Album');
});

test('with nothing on air the album is null', () => {
  const telemetry = service();
  telemetry.rememberCommandAlbum('request-1', 'Command Album');
  assert.equal(telemetry.currentAlbum(), null);
});

test('a command album is forgotten once it falls out of the bounded store', () => {
  const telemetry = service();
  telemetry.rememberCommandAlbum('request-1', 'Command Album');
  for (let index = 0; index < 256; index += 1) {
    telemetry.rememberCommandAlbum(`other-${index}`, 'Other');
  }
  telemetry.apply(beforeStart(), [
    lifecycle(1, 'track_started', { album: '' }),
  ]);
  assert.equal(telemetry.currentAlbum(), null);
});

test('the song command album is optional, trimmed and bounded', () => {
  assert.equal(optionalAlbum(undefined), undefined);
  assert.equal(optionalAlbum(null), undefined);
  assert.equal(optionalAlbum('   '), undefined);
  assert.equal(optionalAlbum('  Il meglio  '), 'Il meglio');
  assert.equal(optionalAlbum('a'.repeat(200)), 'a'.repeat(200));
  assert.throws(() => optionalAlbum('a'.repeat(201)), BadRequestException);
  assert.throws(() => optionalAlbum(42), BadRequestException);
});

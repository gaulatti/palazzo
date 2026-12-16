const assert = require('node:assert/strict');
require('reflect-metadata');
const test = require('node:test');
const { NotFoundException } = require('@nestjs/common');
const { HEADERS_METADATA } = require('@nestjs/common/constants');
const {
  NowPlayingController,
  nowPlayingPayload,
} = require('../dist/stream/now-playing.controller.js');

const KEYS = [
  'album',
  'artist',
  'coverUrl',
  'kind',
  'playbackId',
  'startedAt',
  'title',
];

const SONG_TRACK = {
  playbackRequestId: 'song-playback-42',
  title: 'Io domani',
  artist: 'Marcella Bella',
  coverUrl: 'https://media.example/cover.jpg',
  url: 'https://media.example/song.mp3?signature=secret',
  startedAt: '2026-12-15T10:00:00.000Z',
};

function controller({ track = null, onAir = false, album = null, env = {} } = {}) {
  const state = { track, live: { onAir } };
  return new NowPlayingController(
    {
      telemetry: {
        getState: () => state,
        currentAlbum: () => album,
      },
    },
    { programId: 'program-one' },
    { get: (key) => env[key] },
  );
}

function headers(method) {
  return Reflect.getMetadata(HEADERS_METADATA, method) ?? [];
}

test('a song on air is the song kind with every field and no url', () => {
  const payload = controller({
    track: SONG_TRACK,
    album: 'Il meglio',
  }).nowPlaying();

  assert.deepEqual(Object.keys(payload).sort(), KEYS);
  assert.deepEqual(payload, {
    kind: 'song',
    playbackId: 'song-playback-42',
    title: 'Io domani',
    artist: 'Marcella Bella',
    album: 'Il meglio',
    coverUrl: 'https://media.example/cover.jpg',
    startedAt: '2026-12-15T10:00:00.000Z',
  });
  assert.equal('url' in payload, false);
  assert.equal(JSON.stringify(payload).includes('signature=secret'), false);
});

test('a song with no album tag and no command album has a null album', () => {
  const payload = controller({ track: SONG_TRACK, album: null }).nowPlaying();
  assert.equal(payload.kind, 'song');
  assert.equal(payload.album, null);
});

test('the live input is the live kind with every other field null', () => {
  const payload = controller({ onAir: true }).nowPlaying();
  assert.deepEqual(Object.keys(payload).sort(), KEYS);
  assert.deepEqual(payload, {
    kind: 'live',
    playbackId: null,
    title: null,
    artist: null,
    album: null,
    coverUrl: null,
    startedAt: null,
  });
});

test('nothing on air is the idle kind with every field null', () => {
  const payload = controller().nowPlaying();
  assert.deepEqual(Object.keys(payload).sort(), KEYS);
  assert.deepEqual(
    Object.values(payload),
    ['idle', null, null, null, null, null, null],
  );
});

test('a song without a title or artist keeps nulls, never empty strings', () => {
  const payload = nowPlayingPayload(
    {
      track: { ...SONG_TRACK, title: null, artist: null, coverUrl: null },
      live: { onAir: false },
    },
    null,
  );
  assert.equal(payload.title, null);
  assert.equal(payload.artist, null);
  assert.equal(payload.coverUrl, null);
});

test('the JSON route sends CORS and no-store cache headers', () => {
  const found = headers(NowPlayingController.prototype.nowPlaying);
  assert.deepEqual(
    [...found].sort((a, b) => a.name.localeCompare(b.name)),
    [
      { name: 'Access-Control-Allow-Origin', value: '*' },
      { name: 'Cache-Control', value: 'no-store' },
    ],
  );
});

test('the SSE route sends the CORS header', () => {
  const found = headers(NowPlayingController.prototype.nowPlayingEvents);
  assert.deepEqual(found, [{ name: 'Access-Control-Allow-Origin', value: '*' }]);
});

test('the public mount defaults to this instance program', () => {
  assert.equal(controller().nowPlaying().kind, 'idle');
});

test('the public mount serves the instance program when it is named', () => {
  const payload = controller({
    env: { PALAZZO_PUBLIC_PROGRAM_ID: 'program-one' },
  }).nowPlaying();
  assert.equal(payload.kind, 'idle');
});

test('a blank public program id falls back to the instance program', () => {
  const payload = controller({
    env: { PALAZZO_PUBLIC_PROGRAM_ID: '   ' },
  }).nowPlaying();
  assert.equal(payload.kind, 'idle');
});

test('a public program other than the instance program is not found', () => {
  const ctrl = controller({ env: { PALAZZO_PUBLIC_PROGRAM_ID: 'program-two' } });
  assert.throws(() => ctrl.nowPlaying(), NotFoundException);
  assert.throws(() => ctrl.nowPlayingEvents(), NotFoundException);
});

const assert = require('node:assert/strict');
const test = require('node:test');
const { Subject, startWith } = require('rxjs');
const { NowPlayingController } = require('../dist/stream/now-playing.controller.js');

const SONG_TRACK = {
  playbackRequestId: 'song-playback-42',
  title: 'Io domani',
  artist: 'Marcella Bella',
  coverUrl: 'https://media.example/cover.jpg',
  url: 'https://media.example/song.mp3?signature=secret',
  startedAt: '2026-12-15T10:00:00.000Z',
};

/**
 * A telemetry double: `events` stands for the service's live event stream, which opens with a snapshot as the
 * real `subscribe()` does. `state` is what `getState()` reads, so a test changes it just before it emits.
 */
function fixture({ album = null } = {}) {
  const events = new Subject();
  const state = { track: null, live: { onAir: false } };
  const telemetry = {
    subscribe: () => events.asObservable().pipe(startWith({ type: 'snapshot' })),
    getState: () => state,
    currentAlbum: () => album,
  };
  const controller = new NowPlayingController(
    { telemetry },
    { programId: 'program-one' },
    { get: () => undefined },
  );
  return { events, state, controller, setAlbum: (next) => (album = next) };
}

function listen(observable) {
  const received = [];
  const subscription = observable.subscribe((event) =>
    received.push({ ...event, at: Date.now() }),
  );
  return { received, subscription };
}

test('a song change emits one now-playing event within 1 s of the on-air change', () => {
  const { events, state, controller, setAlbum } = fixture();
  const { received, subscription } = listen(controller.nowPlayingEvents());

  // On connect the client gets the current document: nothing on air.
  assert.equal(received.length, 1);
  assert.equal(received[0].type, 'now-playing');
  assert.equal(received[0].data.kind, 'idle');

  // The song goes on air. The poll that sees it emits track.started.
  setAlbum('Il meglio');
  state.track = SONG_TRACK;
  const changedAt = Date.now();
  events.next({ type: 'track.started' });

  assert.equal(received.length, 2, 'one event for the song change');
  const [, change] = received;
  assert.equal(change.type, 'now-playing');
  assert.ok(
    change.at - changedAt < 1000,
    `event came ${change.at - changedAt} ms after the change`,
  );
  assert.deepEqual(change.data, {
    kind: 'song',
    playbackId: 'song-playback-42',
    title: 'Io domani',
    artist: 'Marcella Bella',
    album: 'Il meglio',
    coverUrl: 'https://media.example/cover.jpg',
    startedAt: '2026-12-15T10:00:00.000Z',
  });
  assert.equal(JSON.stringify(change.data).includes('signature=secret'), false);

  // Level and position traffic with no change to the document emits nothing.
  events.next({ type: 'audio.levels' });
  events.next({ type: 'playback.position' });
  events.next({ type: 'heartbeat' });
  assert.equal(received.length, 2);

  subscription.unsubscribe();
});

test('the live input going on air emits one live event', () => {
  const { events, state, controller } = fixture();
  const { received, subscription } = listen(controller.nowPlayingEvents());

  state.live = { onAir: true };
  events.next({ type: 'live.changed' });
  events.next({ type: 'live.changed' });

  assert.equal(received.length, 2);
  assert.equal(received[1].data.kind, 'live');
  subscription.unsubscribe();
});

test('the SSE stream sends a keep-alive event while the document is quiet', async () => {
  const { controller } = fixture();
  controller.keepAliveMs = 5;
  const { received, subscription } = listen(controller.nowPlayingEvents());

  await new Promise((resolve) => setTimeout(resolve, 40));
  subscription.unsubscribe();

  const keepAlives = received.filter((event) => event.type === 'keep-alive');
  assert.ok(keepAlives.length >= 1, 'at least one keep-alive was sent');
  assert.equal(received[0].type, 'now-playing');
});

test('the SSE stream stops emitting once the client unsubscribes', () => {
  const { events, state, controller } = fixture();
  const { received, subscription } = listen(controller.nowPlayingEvents());
  subscription.unsubscribe();

  state.track = SONG_TRACK;
  events.next({ type: 'track.started' });
  assert.equal(received.length, 1);
});

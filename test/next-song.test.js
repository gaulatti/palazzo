// gaulatti/palazzo#40: the next-song announcement (PUT/DELETE v1/programs/:programId/playback/next),
// the two song decks it drives, and its telemetry. Contract: palazzo-40.contract.md.
const assert = require("node:assert/strict");
const { identityRelay } = require('./media-relay-stub');
const test = require("node:test");
const { mkdtemp } = require("node:fs/promises");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const {
  PlaybackTelemetryService,
} = require("../dist/stream/playback-telemetry.service.js");
const { StreamService } = require("../dist/stream/stream.service.js");
const { StreamController } = require("../dist/stream/stream.controller.js");
const { buildLiquidsoapScript } = require("../dist/stream/liquidsoap-script.js");
const { mediaProbeResult } = require("./media-probe-fixture");
const {
  assertBoundedLabels,
  parseExposition,
} = require("./prometheus-exposition");

function snapshot(overrides = {}) {
  return {
    liquidsoap_sequence: 1,
    playing: true,
    playback_request_id: "song-a",
    title: "A",
    artist: "Artist",
    cover_url: "",
    url: "https://example.test/a.mp3",
    started_at: 1_700_000_000,
    elapsed: 60,
    remaining: 120.5,
    song_rms: 0.2,
    song_peak: 0.4,
    instant_rms: 0,
    instant_peak: 0,
    intro_playing: false,
    intro_playback_id: "",
    intro_parent_playback_id: "",
    intro_program_id: "",
    intro_request_id: "",
    intro_url: "",
    intro_started_at: 0,
    intro_rms: 0,
    intro_peak: 0,
    output_rms: 0.2,
    output_peak: 0.4,
    icecast_connected: true,
    sampled_at: 1_700_000_060,
    ...overrides,
  };
}

async function harness(settings = {}, answers = {}) {
  const config = { get: (key) => settings[key] };
  const telemetry = new PlaybackTelemetryService(config);
  const emitted = [];
  const emit = telemetry.emit.bind(telemetry);
  telemetry.emit = (type, data, occurredAt) => {
    emitted.push([type, data]);
    return emit(type, data, occurredAt);
  };
  const service = new StreamService(config, telemetry, {
    initialize: async () => undefined,
    activePlaylistPath: "/run/palazzo/active-filler.m3u",
  }, identityRelay);
  const commands = [];
  service.telnet = {
    send: async (command) => {
      commands.push(command);
      for (const [prefix, answer] of Object.entries(answers)) {
        if (command.startsWith(prefix)) return answer;
      }
      return "ok";
    },
    close: () => undefined,
  };
  const directory = await mkdtemp(join(tmpdir(), "palazzo-next-"));
  service.playoutJournalPath = join(directory, "commands.json");
  service.assetProbe = async () => mediaProbeResult();
  service.trailingSilenceProbe = async () => ({ durationSeconds: 3, trailingSilenceSeconds: 0 });
  const onAir = (overrides) => telemetry.apply(snapshot(overrides), []);
  const announce = (song = {}, key = "next-b", extra = {}) =>
    service.announceNext("program-one", key, {
      song: {
        programId: "program-one",
        playbackId: "song-b",
        url: "https://example.test/b.mp3",
        title: "B",
        artist: "Artist",
        ...song,
      },
      ...extra,
    });
  const counts = async () => {
    const samples = parseExposition(await telemetry.renderMetrics());
    assertBoundedLabels(samples);
    const out = {};
    for (const sample of samples) {
      if (sample.name === "palazzo_next_requests_total") {
        out[`request:${sample.labels.result}`] = sample.value;
      }
      if (sample.name === "palazzo_next_withdrawn_total") {
        out[`withdrawn:${sample.labels.reason}`] = sample.value;
      }
    }
    return out;
  };
  return { service, telemetry, commands, emitted, onAir, announce, counts };
}

const B_URI =
  'annotate:palazzo_request_id="song-b",palazzo_playback_id="song-b",palazzo_program_id="program-one",palazzo_url="https://example.test/b.mp3",title="B",artist="Artist",cover_url="":https://example.test/b.mp3';

async function rejects(promise, status, reason) {
  await assert.rejects(promise, (error) => {
    assert.equal(error.getStatus(), status);
    assert.deepEqual(error.getResponse(), { ok: false, reason });
    return true;
  });
}

test("an announcement queues the next song behind the current one, limited by its remaining time", async () => {
  const { commands, emitted, onAir, announce, counts } = await harness();
  onAir();
  const response = await announce();
  assert.deepEqual(response, {
    ok: true,
    playbackRequestId: "song-b",
    state: "queued",
  });
  // A has 120.5 s left, under the 600 s default cap; A carried no segue, so no overlap.
  assert.deepEqual(commands, [`palazzo.prepare_next song-b 120.5 0 ${B_URI}`]);
  assert.deepEqual(
    emitted.filter(([type]) => type === "playout.next_queued"),
    [["playout.next_queued", { programId: "program-one", playbackId: "song-b" }]],
  );
  assert.equal((await counts())["request:queued"], 1);
});

test("the current song's overlap and the configured cap shape the announcement", async () => {
  const { service, commands, onAir, announce } = await harness({
    PLAYOUT_NEXT_RESOLVE_MAX_SECONDS: "90",
  });
  // A was commanded with a segue that asks for a 2 s overlap.
  await service.playProgramSong("program-one", "command-a", {
    song: {
      programId: "program-one",
      playbackId: "song-a",
      url: "https://example.test/a.mp3",
      title: "A",
      segue: {
        cueInSeconds: 0,
        cueOutSeconds: 180,
        fadeInSeconds: 0,
        fadeOutSeconds: 2,
        overlapSeconds: 2,
      },
    },
  });
  onAir();
  await announce({
    segue: {
      cueInSeconds: 1,
      cueOutSeconds: 200,
      fadeInSeconds: 1,
      fadeOutSeconds: 0,
      overlapSeconds: 0,
    },
  });
  const prepare = commands.find((c) => c.startsWith("palazzo.prepare_next"));
  assert.ok(prepare.startsWith("palazzo.prepare_next song-b 90 2 annotate:"));
  // B's own 1 s fade-in is longer than the minimum rise under an overlap, so it is kept.
  assert.match(prepare, /liq_cue_in="1",liq_cue_out="200",liq_fade_in="1",liq_fade_out="0"/);
  // A second announcement without a fade-in (or without any segue) rises over 0.25 s under the overlap.
  await announce({ playbackId: "song-c", segue: { cueInSeconds: 0, cueOutSeconds: 100, fadeInSeconds: 0, fadeOutSeconds: 0, overlapSeconds: 0 } }, "next-c");
  assert.match(commands.at(-1), /liq_fade_in="0\.25"/);
  await announce({ playbackId: "song-d" }, "next-d");
  assert.match(commands.at(-1), /liq_fade_in="0\.25"/);
});

test("a song without a title or artist and with a cover is annotated like a song command", async () => {
  const { commands, onAir, announce } = await harness();
  onAir();
  await announce({ title: undefined, artist: undefined, coverUrl: "https://example.test/b.jpg" });
  assert.match(commands[0], /title="",artist="",cover_url="https:\/\/example\.test\/b\.jpg"/);
});

test("without a remaining time the announcement uses the cap", async () => {
  const { commands, onAir, announce } = await harness();
  onAir({ remaining: 0 });
  await announce();
  assert.ok(commands[0].startsWith("palazzo.prepare_next song-b 600 0 "));
});

test("a start in the same poll as an older idle snapshot is still on air for an announcement", async () => {
  const { telemetry, announce } = await harness();
  const started = {
    sequence: 5,
    event_type: "track_started",
    playback_request_id: "song-a",
    playback_id: "song-a",
    parent_playback_id: "",
    program_id: "program-one",
    title: "A",
    artist: "",
    cover_url: "",
    url: "https://example.test/a.mp3",
    occurred_at: 1_700_000_100,
  };
  // The snapshot was sampled before the start (sequence 4 < 5) and still says nothing plays.
  telemetry.apply(snapshot({ playing: false, liquidsoap_sequence: 4 }), [started]);
  assert.equal(telemetry.currentSong().playbackRequestId, "song-a");
  assert.equal((await announce()).state, "queued");
  // A later idle snapshot that has seen the start does end it.
  telemetry.apply(snapshot({ playing: false, liquidsoap_sequence: 6 }), []);
  assert.equal(telemetry.currentSong(), null);
  // After a Liquidsoap restart the sequences start again from zero.
  telemetry.apply(snapshot({ playing: false, liquidsoap_sequence: 0 }), []);
  assert.equal(telemetry.currentSong(), null);
});

test("nothing on air is a 409, and nothing is sent", async () => {
  const { commands, onAir, announce, counts } = await harness();
  onAir({ playing: false });
  await rejects(announce(), 409, "no_current_song");
  assert.deepEqual(commands, []);
  assert.equal((await counts())["request:no_current_song"], 1);
});

test("a file that fails its probe is a 422 and nothing is queued", async () => {
  const { service, commands, onAir, announce, counts } = await harness();
  service.assetProbe = async () => {
    throw Object.assign(new Error("unreachable"), { code: "ECONNREFUSED" });
  };
  onAir();
  await rejects(announce(), 422, "not_ready");
  assert.deepEqual(commands, []);
  assert.equal((await counts())["request:not_ready"], 1);
});

test("Liquidsoap refusing the preparation is a 422", async () => {
  const { onAir, announce } = await harness({}, { "palazzo.prepare_next": "invalid" });
  onAir();
  await rejects(announce(), 422, "not_ready");
});

test("a replacement after the announced song has started is too late: 422, nothing recorded as queued", async () => {
  const { onAir, announce, counts } = await harness({}, { "palazzo.prepare_next": "too_late" });
  onAir();
  await rejects(announce(), 422, "not_ready");
  const c = await counts();
  assert.equal(c["request:not_ready"], 1);
  assert.equal(c["request:queued"], 0);
});

for (const [name, call] of [
  ["an empty idempotency key", (h) => h.announce({}, "")],
  ["no idempotency key", (h) => h.service.announceNext("program-one", undefined, { song: { programId: "program-one", playbackId: "song-b", url: "https://example.test/b.mp3" } })],
  ["an oversized idempotency key", (h) => h.announce({}, "k".repeat(201))],
  ["an intro", (h) => h.announce({}, "next-b", { intro: { programId: "program-one", playbackId: "i", url: "https://example.test/i.mp3" } })],
  ["a song of another program", (h) => h.announce({ programId: "program-two" })],
  ["a playback id with a space", (h) => h.announce({ playbackId: "song b" })],
  ["no body", (h) => h.service.announceNext("program-one", "next-b", undefined)],
]) {
  test(`${name} is a 400 and nothing is sent`, async () => {
    const h = await harness();
    h.onAir();
    await rejects(call(h), 400, "invalid");
    assert.deepEqual(h.commands, []);
    assert.equal((await h.counts())["request:invalid"], 1);
  });
}

test("a repeated announcement is a duplicate; the same key with another body is a 400", async () => {
  const { commands, onAir, announce, counts } = await harness();
  onAir();
  await announce();
  assert.deepEqual(await announce(), {
    ok: true,
    playbackRequestId: "song-b",
    state: "queued",
    duplicate: true,
  });
  await rejects(announce({ title: "Other" }), 400, "invalid");
  assert.equal(commands.length, 1);
  const c = await counts();
  assert.equal(c["request:duplicate"], 1);
  assert.equal(c["request:invalid"], 1);
});

test("remembered announcements and overlaps stay bounded", async () => {
  const { service, onAir, announce } = await harness();
  onAir();
  for (let i = 0; i < 66; i += 1) {
    await announce({ playbackId: `song-${i}` }, `key-${i}`);
  }
  assert.equal(service.nextCommands.size, 64);
  for (let i = 0; i < 66; i += 1) service.rememberOverlap(`song-${i}`, 1);
  assert.equal(service.songOverlaps.size, 64);
  assert.equal(service.songOverlaps.has("song-0"), false);
});

test("withdrawal: nothing to do before any announcement; otherwise Liquidsoap answers", async () => {
  const quiet = await harness();
  assert.deepEqual(await quiet.service.withdrawNext(), { ok: true, withdrawn: false });
  assert.deepEqual(quiet.commands, []);

  const used = await harness({}, { "palazzo.withdraw_next": "withdrawn" });
  used.onAir();
  await used.announce();
  assert.deepEqual(await used.service.withdrawNext(), { ok: true, withdrawn: true });
  assert.equal(used.commands[1], "palazzo.withdraw_next withdrawn");

  const none = await harness({}, { "palazzo.withdraw_next": "none" });
  none.onAir();
  await none.announce();
  assert.deepEqual(await none.service.withdrawNext(), { ok: true, withdrawn: false });
});

test("song commands and stops send exactly today's commands until a next song was announced", async () => {
  const { service, commands, onAir, announce } = await harness();
  const command = (key) =>
    service.playProgramSong("program-one", key, {
      song: { programId: "program-one", playbackId: key, url: "https://example.test/a.mp3" },
    });
  await command("before");
  await service.stopSong();
  await service.playSong({ url: "https://example.test/a.mp3" });
  await service.clearProgramMaterial();
  assert.equal(commands.includes("palazzo.reset_decks"), false);

  onAir();
  await announce();
  commands.length = 0;
  await command("after");
  // Each command first journals why the songs on air end (palazzo#41). The decks are reset at the cut, inside
  // palazzo.command_song, once the new song is ready (palazzo#66), not before it.
  assert.deepEqual(commands.slice(0, 2), ["palazzo.mark_ending replacement", "intros.flush_and_skip"]);
  assert.equal(commands.includes("palazzo.reset_decks"), false);
  assert.ok(commands.some((sent) => sent.startsWith("palazzo.command_song 3 ")));
  commands.length = 0;
  await service.stopSong();
  assert.deepEqual(commands, ["palazzo.mark_ending operator", "palazzo.reset_decks", "songs.flush_and_skip"]);
  commands.length = 0;
  await service.playSong({ url: "https://example.test/a.mp3" });
  assert.deepEqual(commands.slice(0, 3), ["palazzo.mark_ending replacement", "palazzo.reset_decks", "songs.flush_and_skip"]);
  commands.length = 0;
  await service.clearProgramMaterial();
  assert.deepEqual(commands.slice(0, 2), ["palazzo.mark_ending operator", "palazzo.reset_decks"]);
});

test("a withdrawn announcement becomes playout.next_withdrawn with its reason, counted", async () => {
  const { telemetry, emitted, onAir, announce, counts } = await harness();
  onAir();
  await announce();
  const withdrawn = (sequence, reason) => ({
    sequence,
    event_type: "next_withdrawn",
    playback_request_id: "song-b",
    playback_id: "song-b",
    parent_playback_id: "",
    program_id: "",
    title: "",
    artist: "",
    cover_url: "",
    url: "",
    reason,
    occurred_at: 1_700_000_100,
  });
  telemetry.apply(snapshot({ liquidsoap_sequence: 3 }), [
    withdrawn(2, "not_ready"),
    withdrawn(3, "unexpected"),
  ]);
  assert.deepEqual(
    emitted.filter(([type]) => type === "playout.next_withdrawn"),
    [
      [
        "playout.next_withdrawn",
        { programId: "program-one", playbackId: "song-b", reason: "not_ready" },
      ],
    ],
  );
  const c = await counts();
  assert.equal(c["withdrawn:not_ready"], 1);
  assert.equal(c["withdrawn:replaced"], 0);
  // A withdrawal never touches the song on air.
  assert.equal(telemetry.currentSong().playbackRequestId, "song-a");
});

test("both counters are exposed at zero before any announcement", async () => {
  const { counts } = await harness();
  assert.deepEqual(await counts(), {
    "request:queued": 0,
    "request:duplicate": 0,
    "request:not_ready": 0,
    "request:invalid": 0,
    "request:no_current_song": 0,
    "withdrawn:replaced": 0,
    "withdrawn:withdrawn": 0,
    "withdrawn:flushed": 0,
    "withdrawn:not_ready": 0,
  });
});

test("the next-song routes check the program, then call the service", async () => {
  const calls = [];
  const controller = new StreamController(
    {
      announceNext: async (...args) => {
        calls.push(["announce", ...args]);
        return { ok: true };
      },
      withdrawNext: async () => {
        calls.push(["withdraw"]);
        return { ok: true, withdrawn: false };
      },
    },
    { assertProgram: (program) => calls.push(["program", program]) },
    {},
  );
  await controller.announceNextSong("program-one", "key", { song: {} });
  await controller.withdrawNextSong("program-one");
  assert.deepEqual(calls, [
    ["program", "program-one"],
    ["announce", "program-one", "key", { song: {} }],
    ["program", "program-one"],
    ["withdraw"],
  ]);
});

test("the script keeps deck a as the songs queue and gates the announced song on deck b", () => {
  const script = buildLiquidsoapScript({
    telnetPort: 14000,
    icecastPort: 8000,
    icecastPassword: "secret",
    mount: "/stream",
    streamName: "Palazzo",
    genre: "Various",
    bitrate: 128,
    fillerPlaylistPath: "/run/palazzo/active-filler.m3u",
    songRequestTimeoutMs: 29000,
  });
  assert.match(script, /songs_queue = palazzo_song_queue\(id="songs", timeout=29\.\)\n/);
  assert.match(script, /next_queue = request\.queue\(id="songs_next"\)/);
  assert.match(script, /deck_a_open = ref\(true\)\ndeck_b_open = ref\(false\)/);
  assert.match(script, /position=\{next_overlap\(\)\}, remaining=true/);
  assert.match(script, /request\.resolve\(timeout=resolve_limit, r\)/);
  // A deck still finishing an overlapped song is never closed; the next song waits for it.
  assert.match(script, /if not deck_playing\(target\) then set_deck_open\(target, false\) end/);
  assert.match(script, /next_state\(\) == "waiting_deck" and next_deck\(\) == name/);
  // A withdrawal removes the announced request by id, so a request the deck already prefetched goes too.
  assert.match(script, /if next_rid\(\) >= 0 then q\.remove_request_id\(next_rid\(\)\) end/);
  assert.match(script, /next_rid := request\.id\(r\)\n                      q\.push\(r\)/);
  // An announced song whose gate opened is on air: never withdrawn, and a late replacement is refused.
  assert.match(script, /if next_state\(\) == "none" or next_state\(\) == "started" then\n    false/);
  assert.match(script, /elsif next_state\(\) == "started" then\n        # The previous announcement has already started under the current song: too late to replace it\.\n        "too_late"/);
  // A song still waiting when the playing song ends is withdrawn not_ready, never left waiting.
  assert.match(script, /if \(next_state\(\) == "resolving" or next_state\(\) == "waiting_deck"\) and active_deck\(\) == name then/);
  // Resetting the decks skips a song on deck b with its gate left open, so it ends at once instead of freezing.
  assert.match(script, /if active_deck\(\) == "b" or deck_b_playing\(\) then\n      next_queue\.skip\(\)\n    else\n      deck_b_open := false\n    end/);
  // The overlap limiter is dry unless both decks are on air.
  assert.match(script, /wet=\{if overlap_limiter_armed\(\) or \(deck_a_playing\(\) and deck_b_playing\(\)\) then 1\. else 0\. end\}/);
  assert.match(script, /songs_rms = rms\(id="songs_rms", duration=0\.1, songs_limited\)/);
  for (const command of ["prepare_next", "withdraw_next", "reset_decks"]) {
    assert.match(script, new RegExp(`"${command}",`));
  }
  assert.match(script, /elapsed=finite_level\(active_deck_source\(\)\.elapsed\(\)\)/);
});

// gaulatti/palazzo#49 (review): a song command after an announcement starts a commanded song, even when it
// carries the announced playback id; the gap metric must label that change a command.
test("a song command after an announcement drops it from the gap metric's announced label", async () => {
  const { service, telemetry, onAir, announce } = await harness();
  onAir();
  await announce();
  assert.equal(telemetry.announcedPlaybackId, "song-b");
  await service.playSong({
    playbackRequestId: "song-b",
    url: "https://example.test/b.mp3",
    title: "B",
    artist: "Artist",
  });
  assert.equal(telemetry.announcedPlaybackId, null);
  await announce({ playbackId: "song-c" }, "next-c");
  await service.stopSong();
  assert.equal(telemetry.announcedPlaybackId, null);
});

// gaulatti/palazzo#50: a spot announced with the next song.
const SPOT = { playbackId: "spot-1", url: "https://example.test/spot.mp3" };
// gaulatti/palazzo#54: the announced spot is marked palazzo_spot, so the script titles it with the station
// name even though the song is still on air when it starts.
const SPOT_URI =
  'annotate:palazzo_request_id="spot-1",palazzo_url="https://example.test/spot.mp3",palazzo_kind="instant",liq_cue_in="",liq_cue_out="",palazzo_spot="true":https://example.test/spot.mp3';

test("an announcement with a spot resolves the spot after the song, and the state advertises it", async () => {
  const { service, telemetry, commands, onAir, announce } = await harness();
  assert.deepEqual(service.telemetry.getState().capabilities, ["next.bumper"]);
  onAir();
  const response = await announce({}, "next-b", { bumper: SPOT });
  assert.equal(response.state, "queued");
  assert.deepEqual(commands, [
    `palazzo.prepare_next song-b 120.5 0 ${B_URI}`,
    `palazzo.prepare_bumper spot-1 120.5 ${SPOT_URI}`,
  ]);
  assert.equal(telemetry.announcedWithBumper, true);
});

test("a spot Liquidsoap will not take still announces the song, counted as dropped", async () => {
  const { commands, telemetry, onAir, announce } = await harness({}, { "palazzo.prepare_bumper": "none" });
  onAir();
  const response = await announce({}, "next-b", { bumper: SPOT });
  assert.equal(response.state, "queued");
  assert.equal(commands.length, 2);
  assert.equal(telemetry.announcedWithBumper, false);
  const samples = parseExposition(await telemetry.renderMetrics());
  assertBoundedLabels(samples);
  assert.equal(
    samples.find((s) => s.name === "palazzo_next_bumper_total" && s.labels.result === "dropped_unresolved").value,
    1,
  );
});

test("a spot whose send fails still announces the song, counted as dropped", async () => {
  const { service, telemetry, commands, onAir, announce } = await harness();
  const send = service.telnet.send;
  service.telnet.send = async (command) => {
    if (command.startsWith("palazzo.prepare_bumper")) throw new Error("telnet lost");
    return send(command);
  };
  onAir();
  const response = await announce({}, "next-b", { bumper: SPOT });
  assert.equal(response.state, "queued");
  assert.equal(telemetry.announcedWithBumper, false);
  assert.deepEqual(commands, [`palazzo.prepare_next song-b 120.5 0 ${B_URI}`]);
});

test("a malformed spot is a 400 and nothing is sent", async () => {
  for (const bumper of [
    null,
    "spot",
    { playbackId: "spot 1", url: SPOT.url },
    { playbackId: "song-b", url: SPOT.url },
    { playbackId: "spot-1", url: "ftp://example.test/spot.mp3" },
    { playbackId: "", url: SPOT.url },
  ]) {
    const { commands, onAir, announce } = await harness();
    onAir();
    await rejects(announce({}, "next-b", { bumper }), 400, "invalid");
    assert.deepEqual(commands, []);
  }
});

// A spot is measured for its trailing silence when announced, before the song ends, and handed to Liquidsoap
// again with its cue-out (palazzo.recue_bumper); a measurement stands for 24 hours, since a spot replays about
// every four songs, well past the 10 minutes it used to stand.
const cuedSpotUri = (cue) => SPOT_URI.replace('liq_cue_out=""', `liq_cue_out="${cue}"`);

async function settle() {
  for (let round = 0; round < 20; round += 1) await new Promise((resolve) => setImmediate(resolve));
}

async function spotTrims(telemetry) {
  const samples = parseExposition(await telemetry.renderMetrics());
  const out = {};
  for (const sample of samples) {
    if (sample.name === "palazzo_item_trim_total" && sample.labels.kind === "spot" && sample.value > 0) {
      out[sample.labels.result] = sample.value;
    }
  }
  return out;
}

test("a spot measured before the song ends is cued out on its first play", async () => {
  const { service, telemetry, commands, onAir, announce } = await harness();
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  service.trailingSilenceProbe = async () => { await gate; return { durationSeconds: 3, trailingSilenceSeconds: 0.6 }; };
  onAir();
  const response = await announce({}, "next-b", { bumper: SPOT });
  // The announcement never waits for the measurement: the spot is prepared whole at once.
  assert.equal(response.state, "queued");
  assert.deepEqual(commands, [
    `palazzo.prepare_next song-b 120.5 0 ${B_URI}`,
    `palazzo.prepare_bumper spot-1 120.5 ${SPOT_URI}`,
  ]);
  release();
  await settle();
  assert.equal(commands.length, 3);
  assert.match(commands[2], /^palazzo\.recue_bumper spot-1 120\.\d+ /);
  assert.equal(commands[2].slice(commands[2].indexOf("annotate:")), cuedSpotUri("2.4"));
  assert.deepEqual(await spotTrims(telemetry), { trimmed: 1 });
});

test("a spot announced again more than 10 minutes later still carries its cue-out", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1_700_000_000_000 });
  const { service, telemetry, commands, onAir, announce } = await harness();
  let probes = 0;
  service.trailingSilenceProbe = async () => { probes += 1; return { durationSeconds: 3, trailingSilenceSeconds: 0.6 }; };
  onAir();
  await announce({}, "next-b", { bumper: SPOT });
  await settle();
  t.mock.timers.tick(11 * 60_000);
  onAir({ playback_request_id: "song-b", url: "https://example.test/b.mp3" });
  commands.length = 0;
  await announce({ playbackId: "song-c", url: "https://example.test/c.mp3" }, "next-c", {
    bumper: { playbackId: "spot-2", url: "https://example.test/spot.mp3?sig=other" },
  });
  await settle();
  const prepared = commands.find((command) => command.startsWith("palazzo.prepare_bumper"));
  assert.match(prepared, /liq_cue_in="",liq_cue_out="2\.4"/);
  // Measured once; the second play needs no recue.
  assert.equal(probes, 1);
  assert.equal(commands.some((command) => command.startsWith("palazzo.recue_bumper")), false);
  assert.deepEqual(await spotTrims(telemetry), { trimmed: 2 });
});

test("a spot measured longer ago than 24 hours is measured again", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1_700_000_000_000 });
  const { service, commands, onAir, announce } = await harness();
  let probes = 0;
  service.trailingSilenceProbe = async () => { probes += 1; return { durationSeconds: 3, trailingSilenceSeconds: 0.6 }; };
  onAir();
  await announce({}, "next-b", { bumper: SPOT });
  await settle();
  t.mock.timers.tick(24 * 60 * 60_000);
  onAir({ playback_request_id: "song-b", url: "https://example.test/b.mp3" });
  commands.length = 0;
  await announce({ playbackId: "song-c", url: "https://example.test/c.mp3" }, "next-c", {
    bumper: { playbackId: "spot-2", url: SPOT.url },
  });
  await settle();
  assert.match(commands.find((command) => command.startsWith("palazzo.prepare_bumper")), /liq_cue_out=""/);
  assert.equal(probes, 2);
  assert.match(commands.find((command) => command.startsWith("palazzo.recue_bumper")), /liq_cue_out="2\.4"/);
});

test("a measurement that times out leaves the spot whole for this play and serves the next", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1_700_000_000_000 });
  const { service, telemetry, commands, onAir, announce } = await harness();
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  service.trailingSilenceProbe = async () => { await gate; return { durationSeconds: 3, trailingSilenceSeconds: 0.6 }; };
  onAir();
  await announce({}, "next-b", { bumper: SPOT });
  t.mock.timers.tick(20_000);
  await settle();
  assert.deepEqual(await spotTrims(telemetry), { unmeasured: 1 });
  // Done after the limit: not used for this play, so nothing is sent.
  release();
  await settle();
  assert.deepEqual(commands, [
    `palazzo.prepare_next song-b 120.5 0 ${B_URI}`,
    `palazzo.prepare_bumper spot-1 120.5 ${SPOT_URI}`,
  ]);
  assert.equal(service.itemCueOuts.get(SPOT.url).cue, 2.4);
});

test("a spot measured with no trailing silence plays whole, now and on its next play", async () => {
  const { telemetry, commands, onAir, announce } = await harness();
  onAir();
  await announce({}, "next-b", { bumper: SPOT });
  await settle();
  onAir({ playback_request_id: "song-b", url: "https://example.test/b.mp3" });
  await announce({ playbackId: "song-c", url: "https://example.test/c.mp3" }, "next-c", {
    bumper: { playbackId: "spot-2", url: SPOT.url },
  });
  await settle();
  assert.equal(commands.some((command) => command.startsWith("palazzo.recue_bumper")), false);
  assert.match(commands[3], /liq_cue_in="",liq_cue_out=""/);
  assert.deepEqual(await spotTrims(telemetry), { whole: 2 });
});

test("a spot whose measurement fails plays whole and is counted", async () => {
  const { service, telemetry, commands, onAir, announce } = await harness();
  service.trailingSilenceProbe = async () => { throw new Error("ffmpeg failed"); };
  onAir();
  await announce({}, "next-b", { bumper: SPOT });
  await settle();
  assert.equal(commands.length, 2);
  assert.deepEqual(await spotTrims(telemetry), { failed: 1, unmeasured: 1 });
});

test("a measured spot is not prepared again with under a second of the song left", async () => {
  const { service, telemetry, commands, onAir, announce } = await harness();
  service.trailingSilenceProbe = async () => ({ durationSeconds: 3, trailingSilenceSeconds: 0.6 });
  onAir({ remaining: 0.5 });
  await announce({}, "next-b", { bumper: SPOT });
  await settle();
  assert.equal(commands.length, 2);
  assert.deepEqual(await spotTrims(telemetry), { unmeasured: 1 });
});

test("a cued spot Liquidsoap no longer waits for, or whose send fails, plays as prepared", async () => {
  for (const failure of ["none", "throw"]) {
    const { service, telemetry, commands, onAir, announce } = await harness({}, { "palazzo.recue_bumper": "none" });
    service.trailingSilenceProbe = async () => ({ durationSeconds: 3, trailingSilenceSeconds: 0.6 });
    if (failure === "throw") {
      const send = service.telnet.send;
      service.telnet.send = async (command) => {
        if (command.startsWith("palazzo.recue_bumper")) throw new Error("telnet lost");
        return send(command);
      };
    }
    onAir();
    await announce({}, "next-b", { bumper: SPOT });
    await settle();
    assert.equal(commands.length, failure === "none" ? 3 : 2);
    assert.deepEqual(await spotTrims(telemetry), { unmeasured: 1 });
  }
});

test("a spot Palazzo cannot relay is dropped and not measured", async () => {
  const { service, telemetry, onAir, announce } = await harness();
  let probes = 0;
  service.trailingSilenceProbe = async () => { probes += 1; return { durationSeconds: 3, trailingSilenceSeconds: 0.6 }; };
  const relayed = service.relayed.bind(service);
  service.relayed = (url, path, ttlMs) =>
    url === SPOT.url ? Promise.reject(new Error("refused")) : relayed(url, path, ttlMs);
  onAir();
  const response = await announce({}, "next-b", { bumper: SPOT });
  await settle();
  assert.equal(response.state, "queued");
  assert.equal(telemetry.announcedWithBumper, false);
  assert.equal(probes, 0);
  assert.deepEqual(await spotTrims(telemetry), {});
});

test("a spot Liquidsoap will not take is still measured for its next play", async () => {
  const { service, telemetry, onAir, announce } = await harness({}, { "palazzo.prepare_bumper": "none" });
  service.trailingSilenceProbe = async () => ({ durationSeconds: 3, trailingSilenceSeconds: 0.6 });
  onAir();
  await announce({}, "next-b", { bumper: SPOT });
  await settle();
  assert.equal(service.itemCueOuts.get(SPOT.url).cue, 2.4);
  assert.deepEqual(await spotTrims(telemetry), { unmeasured: 1 });
});

test("the script resolves a recued spot in place of the whole one and never holds the song for it", () => {
  const script = buildLiquidsoapScript({
    telnetPort: 14000,
    icecastPort: 8000,
    icecastPassword: "secret",
    mount: "/stream",
    streamName: "Palazzo",
    genre: "Various",
    bitrate: 128,
    fillerPlaylistPath: "/run/palazzo/active-filler.m3u",
    songRequestTimeoutMs: 29000,
  });
  assert.match(script, /"recue_bumper",/);
  assert.match(script, /bumper_pending := bumper_recued\(\)/);
  assert.match(script, /list\.iter\(fun \(r\) -> request\.destroy\(r\), bumper_recued\(\)\)\n\s+bumper_recued := \[\]/);
});

// gaulatti/palazzo#64 (sender contract): an announced spot's content key keys its measurement; a malformed one is a 400.
test("a spot with a sender content key is measured under that key and cued out on its first play", async () => {
  const { service, commands, onAir, announce } = await harness();
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  service.trailingSilenceProbe = async () => { await gate; return { durationSeconds: 3, trailingSilenceSeconds: 0.6 }; };
  onAir();
  await announce({}, "next-b", { bumper: { ...SPOT, contentKey: "sha256:spot" } });
  release();
  await settle();
  assert.match(commands.at(-1), /^palazzo\.recue_bumper spot-1 120\.\d+ /);
  assert.ok(service.itemCueOuts.has("key:sha256:spot"));
});

// gaulatti/palazzo#64: a keyed spot whose relayed content changes is dropped and counted, as a keyed instant is.
test("a keyed spot whose relayed content changes is dropped and counted as digest_mismatch", async () => {
  const { service, telemetry, onAir, announce } = await harness();
  let fingerprint = 'etag:"v1"';
  const pending = new Map();
  service.relayed = async (url, path, ttlMs, onUpstream) => {
    if (onUpstream) pending.set(url, [...(pending.get(url) ?? []), onUpstream]);
    return url;
  };
  const read = (url) => {
    for (const observer of pending.get(url) ?? []) observer(fingerprint);
    pending.delete(url);
  };
  service.trailingSilenceProbe = async (target) => {
    read(target);
    return { durationSeconds: 3, trailingSilenceSeconds: 0.6 };
  };
  const key = "key:sha256:spot-change";
  onAir();
  await announce({}, "next-b", { bumper: { ...SPOT, contentKey: "sha256:spot-change" } });
  await settle();
  read(SPOT.url);
  await settle();
  assert.ok(service.itemCueOuts.has(key), "the spot is measured under its key");

  fingerprint = 'etag:"v2"';
  await announce({}, "next-c", { bumper: { ...SPOT, contentKey: "sha256:spot-change" } });
  read(SPOT.url);
  await settle();
  assert.equal(service.itemCueOuts.has(key), false, "the changed key is dropped");
  assert.match(
    await telemetry.renderMetrics(),
    /palazzo_item_trim_total\{kind="spot",result="digest_mismatch"\} 1/,
  );
});

test("a malformed spot content key is a 400 and nothing is sent", async () => {
  for (const contentKey of ["", "a\nb", "x".repeat(201)]) {
    const { commands, onAir, announce } = await harness();
    onAir();
    await rejects(announce({}, "next-b", { bumper: { ...SPOT, contentKey } }), 400, "invalid");
    assert.deepEqual(commands, []);
  }
});

test("an announcement stores an optional album and refuses an invalid one", async () => {
  const { telemetry, onAir, announce } = await harness();
  onAir();
  await announce({ album: " Some Album " });
  assert.equal(telemetry.commandAlbums.get("song-b"), "Some Album");
  await rejects(
    announce({ playbackId: "song-c", album: 7 }, "next-c"),
    400,
    "invalid",
  );
});

test("a program song command stores an optional album", async () => {
  const { service, telemetry } = await harness();
  await service.playProgramSong("program-one", "command-album", {
    song: {
      programId: "program-one",
      playbackId: "song-album",
      url: "https://example.test/a.mp3",
      title: "A",
      album: " Some Album ",
    },
  });
  assert.equal(telemetry.commandAlbums.get("song-album"), "Some Album");
});

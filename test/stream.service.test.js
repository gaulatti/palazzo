const assert = require("node:assert/strict");
const { identityRelay } = require('./media-relay-stub');
const test = require("node:test");
const { mkdtemp, readFile } = require("node:fs/promises");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const {
  PlaybackTelemetryService,
} = require("../dist/stream/playback-telemetry.service.js");
const { StreamService } = require("../dist/stream/stream.service.js");
const { mediaProbeResult } = require('./media-probe-fixture');

function streamService() {
  const config = { get: () => undefined };
  const telemetry = new PlaybackTelemetryService(config);
  const service = new StreamService(config, telemetry, {
    initialize: async () => undefined,
    activePlaylistPath: "/run/palazzo/active-filler.m3u",
  }, identityRelay);
  const commands = [];
  service.trailingSilenceProbe = async () => ({ durationSeconds: 3, trailingSilenceSeconds: 0 });
  service.telnet = {
    send: async (command) => {
      commands.push(command);
      return "ok";
    },
    close: () => undefined,
  };
  return { service, commands, telemetry };
}

test("propagates a caller-supplied playback request ID into Liquidsoap metadata", async () => {
  const { service, commands } = streamService();
  const accepted = await service.playSong({
    url: "https://example.test/song.mp3",
    title: "Title",
    artist: "Artist",
    coverUrl: "https://example.test/cover.jpg",
    playbackRequestId: "alcantara-request-42",
  });

  assert.equal(accepted.playbackRequestId, "alcantara-request-42");
  assert.deepEqual(commands.slice(0, 2), ["palazzo.mark_ending replacement", "songs.flush_and_skip"]);
  assert.match(commands[2], /palazzo_request_id="alcantara-request-42"/);
  assert.match(commands[2], /cover_url="https:\/\/example\.test\/cover\.jpg"/);
  assert.doesNotMatch(commands[2], /remaining/);
});

test("generates and returns an ID for backward-compatible callers", async () => {
  const { service, commands } = streamService();
  const accepted = await service.playInstant({
    url: "https://example.test/instant.mp3",
  });

  assert.match(accepted.playbackRequestId, /^[0-9a-f-]{36}$/);
  assert.match(commands[0], new RegExp(accepted.playbackRequestId));
});

// gaulatti/palazzo#60: Palazzo sets cue points only for songs, so an instant, a spot or an intro must
// not take cue values from the audio file's own tags: both are annotated empty, which overrides the file
// (measured on Liquidsoap 2.4.5, test/runtime/verify-item-cue.sh) and plays the item whole.
test("annotates an instant with empty cue values so its file's own cue tags are ignored", async () => {
  const { service, commands } = streamService();
  await service.playInstant({ url: "https://example.test/instant.mp3" });
  assert.match(commands[0], /^instants\.push annotate:/);
  assert.match(commands[0], /liq_cue_in=""/);
  assert.match(commands[0], /liq_cue_out=""/);
  commands.length = 0;
  await service.playInstant({
    url: "https://example.test/instant.mp3",
    volume: 0.5,
  });
  assert.match(commands[0], /liq_cue_in="",liq_cue_out="",liq_amplify="0.5"/);
});

test("annotates an intro with empty cue values and leaves the song's annotations without any", async () => {
  const directory = await mkdtemp(join(tmpdir(), "palazzo-playout-"));
  const { service, commands } = streamService();
  service.playoutJournalPath = join(directory, "commands.json");
  service.assetProbe = async () => mediaProbeResult();
  service.trailingSilenceProbe = async () => ({ durationSeconds: 3, trailingSilenceSeconds: 0 });
  await service.playProgramSong("program-one", "command-60", {
    song: {
      title: "Song",
      url: "https://example.test/song.mp3",
      playbackId: "song-60",
      programId: "program-one",
    },
    intro: {
      url: "https://example.test/intro.mp3",
      playbackId: "intro-60",
      programId: "program-one",
      gain: 0.7,
      duckGain: 0.25,
      fadeInSeconds: 0.1,
      fadeOutSeconds: 0.2,
    },
  });
  const intro = commands.find((command) => command.startsWith("intros.push"));
  assert.match(intro, /liq_cue_in=""/);
  assert.match(intro, /liq_cue_out=""/);
  const song = commands.find((command) => command.startsWith("palazzo.command_song "));
  assert.doesNotMatch(song, /liq_cue/);
});

test("applies per-instant volume metadata for bumpers and manual instants", async () => {
  const { service, commands } = streamService();
  await service.playInstant({
    url: "https://example.test/bumper.mp3",
    volume: 0.35,
  });
  assert.match(commands[0], /liq_amplify="0.35"/);
});

test("applies and reports song, instant, and main mixer controls", async () => {
  const { service, commands } = streamService();
  const state = await service.updateMixer({
    mainVolume: 0.9,
    songVolume: 0.75,
    instantVolume: 0.45,
    songMuted: false,
    instantMuted: true,
  });
  assert.deepEqual(commands, [
    "var.set palazzo_main_volume = 0.9",
    "var.set palazzo_song_volume = 0.75",
    "var.set palazzo_instant_volume = 0",
  ]);
  assert.deepEqual(service.getMixer(), state);
  assert.equal(state.instantMuted, true);
  assert.equal(state.instantVolume, 0.45);
});

test("rejects invalid mixer levels before sending Liquidsoap commands", async () => {
  const { service, commands } = streamService();
  await assert.rejects(
    service.updateMixer({ instantVolume: 1.1 }),
    /instantVolume must be a number between 0 and 1/,
  );
  assert.deepEqual(commands, []);
});

test("clears active and queued song and instant material for lifecycle Stop", async () => {
  const { service, commands } = streamService();

  await service.clearProgramMaterial();

  assert.deepEqual(commands, [
    "palazzo.mark_ending operator",
    "songs.flush_and_skip",
    "instants.flush_and_skip",
    "intros.flush_and_skip",
  ]);
});

test("song Stop clears active and queued songs", async () => {
  const { service, commands } = streamService();

  await service.stopSong();

  assert.deepEqual(commands, ["palazzo.mark_ending operator", "songs.flush_and_skip"]);
});

test("serializes multi-command playback operations against lifecycle queue clearing", async () => {
  const { service, commands } = streamService();

  await Promise.all([
    service.playSong({ url: "https://example.test/song.mp3" }),
    service.clearProgramMaterial(),
  ]);

  assert.deepEqual(commands.slice(0, 2), ["palazzo.mark_ending replacement", "songs.flush_and_skip"]);
  assert.match(commands[2], /^songs\.push /);
  assert.deepEqual(commands.slice(3), [
    "palazzo.mark_ending operator",
    "songs.flush_and_skip",
    "instants.flush_and_skip",
    "intros.flush_and_skip",
  ]);
});

test("prepares an intro before replacing the song and deduplicates retries", async () => {
  const directory = await mkdtemp(join(tmpdir(), "palazzo-playout-"));
  const { service, commands } = streamService();
  service.playoutJournalPath = join(directory, "commands.json");
  service.assetProbe = async () => mediaProbeResult();
  service.trailingSilenceProbe = async () => ({ durationSeconds: 3, trailingSilenceSeconds: 0 });
  const payload = {
    song: {
      programId: "program-one",
      playbackId: "song-42",
      url: "https://example.test/song.mp3",
      title: "Song",
    },
    intro: {
      programId: "program-one",
      playbackId: "intro-42",
      url: "https://example.test/intro.mp3",
      gain: 0.7,
      duckGain: 0.25,
      fadeInSeconds: 0.1,
      fadeOutSeconds: 0.2,
    },
  };

  const first = await service.playProgramSong(
    "program-one",
    "command-42",
    payload,
  );
  const duplicate = await service.playProgramSong(
    "program-one",
    "command-42",
    payload,
  );
  const reordered = await service.playProgramSong("program-one", "command-42", {
    intro: {
      fadeOutSeconds: 0.2,
      fadeInSeconds: 0.1,
      duckGain: 0.25,
      gain: 0.7,
      url: "https://example.test/intro.mp3",
      playbackId: "intro-42",
      programId: "program-one",
    },
    song: {
      title: "Song",
      url: "https://example.test/song.mp3",
      playbackId: "song-42",
      programId: "program-one",
    },
  });

  assert.equal(first.introPlaybackId, "intro-42");
  assert.equal(duplicate.duplicate, true);
  assert.equal(reordered.duplicate, true);
  assert.equal(
    commands.filter((command) => command.startsWith("palazzo.command_song ")).length,
    1,
  );
  // The intro is prepared before the song command, which cuts the song on air once the new song is ready.
  assert.ok(
    commands.indexOf("intros.flush_and_skip") <
      commands.findIndex((command) => command.startsWith("palazzo.command_song ")),
  );
  assert.match(
    commands.find((command) => command.startsWith("intros.push")),
    /liq_amplify="0.7"/,
  );
  assert.match(
    commands.find((command) => command.startsWith("intros.push")),
    /palazzo_parent_playback_id="song-42"/,
  );
  assert.equal(
    JSON.parse(await readFile(join(directory, "commands.json"))).length,
    1,
  );
});

test("intro readiness failure degrades to song-only playout", async () => {
  const directory = await mkdtemp(join(tmpdir(), "palazzo-playout-"));
  const { service, commands, telemetry } = streamService();
  service.playoutJournalPath = join(directory, "commands.json");
  let probes = 0;
  service.assetProbe = async () => {
    probes += 1;
    if (probes === 2) throw new Error("unavailable");
    return mediaProbeResult();
  };

  const result = await service.playProgramSong("program-one", "command", {
    song: {
      programId: "program-one",
      playbackId: "song",
      url: "https://example.test/song.mp3",
    },
    intro: {
      programId: "program-one",
      playbackId: "intro",
      url: "https://example.test/intro.mp3",
    },
  });

  assert.equal(result.introPlaybackId, null);
  assert.equal(
    commands.some((command) => command.startsWith("intros.push")),
    false,
  );
  assert.equal(
    commands.some((command) => command.startsWith("palazzo.command_song ")),
    true,
  );
  assert.equal(telemetry.getState().intro.status, "failed");
  const fallback = telemetry.replay.find(
    (event) => event.type === "playout.fallback",
  );
  assert.equal(fallback.data.policy, "song_only");
  assert.equal(fallback.data.failedPlaybackId, "intro");
  assert.match(
    await telemetry.renderMetrics(),
    /result="failed",reason="asset_unavailable"\} 1/,
  );
});

test("preflights valid, missing, corrupt, and slow assets without touching the active queue", async () => {
  const { service, commands } = streamService();
  service.assetProbe = async (url) => {
    if (url.includes("missing")) throw new Error("HTTP error 404 Not Found");
    if (url.includes("corrupt"))
      throw new Error("Invalid data found when processing input");
    if (url.includes("slow")) {
      const error = new Error("probe timed out");
      error.code = "ETIMEDOUT";
      throw error;
    }
    return {
      mediaType: "audio",
      format: "mp3",
      codec: "mp3",
      durationSeconds: 120,
      sampleRateHz: 48000,
      channels: 2,
      readablePacketBytes: 512,
    };
  };
  const scheduledAt = new Date(Date.now() + 60_000).toISOString();
  const result = await service.preflightProgramAssets("program-one", {
    assets: ["valid", "missing", "corrupt", "slow"].map((name) => ({
      programId: "program-one",
      playbackId: name,
      kind: "song",
      url: `https://example.test/${name}.mp3`,
      scheduledAt,
    })),
  });

  assert.deepEqual(
    result.assets.map(({ readiness, reason }) => ({ readiness, reason })),
    [
      { readiness: "ready", reason: "ready" },
      { readiness: "quarantined", reason: "missing" },
      { readiness: "quarantined", reason: "corrupt" },
      { readiness: "quarantined", reason: "timeout" },
    ],
  );
  assert.equal(result.assets[0].media.durationSeconds, 120);
  assert.equal(
    result.assets.some((asset) => "url" in asset),
    false,
  );
  assert.deepEqual(commands, []);
});

test("enforces lookahead, concurrency, and bounded readiness-cache limits", async () => {
  const { service } = streamService();
  service.preflightConcurrency = 2;
  service.preflightCacheEntries = 2;
  service.preflightLookaheadMs = 120_000;
  let active = 0;
  let peak = 0;
  service.assetProbe = async () => {
    active += 1;
    peak = Math.max(peak, active);
    await new Promise((resolve) => setImmediate(resolve));
    active -= 1;
    return {
      mediaType: "audio",
      format: "mp3",
      codec: "mp3",
      durationSeconds: 30,
      sampleRateHz: 44100,
      channels: 2,
      readablePacketBytes: 256,
    };
  };
  const now = Date.now();
  const assets = [0, 1].map((index) => ({
    programId: "program-one",
    playbackId: `asset-${index}`,
    kind: "song",
    url: `https://example.test/${index}.mp3`,
    scheduledAt: new Date(now + 30_000).toISOString(),
  }));
  const first = await service.preflightProgramAssets("program-one", { assets });
  const reused = await service.preflightProgramAssets("program-one", {
    assets: [assets[1]],
  });
  const outside = await service.preflightProgramAssets("program-one", {
    assets: [
      {
        ...assets[0],
        playbackId: "outside",
        scheduledAt: new Date(now + 300_000).toISOString(),
      },
    ],
  });

  assert.equal(peak, 2);
  assert.equal(first.limits.cacheEntries, 2);
  assert.equal(reused.assets[0].reused, true);
  assert.equal(outside.assets[0].reason, "outside_lookahead");
  assert.equal(service.getProgramPreflight("program-one").assets.length, 2);
});

test("rejects an invalid song before queue mutation and records a bounded preflight metric", async () => {
  const { service, commands, telemetry } = streamService();
  service.assetProbe = async () => {
    throw new Error("No such file");
  };
  await assert.rejects(
    service.playProgramSong("program-one", "command", {
      song: {
        programId: "program-one",
        playbackId: "missing-song",
        url: "https://example.test/missing.mp3",
      },
    }),
    /song asset is not ready/,
  );

  assert.deepEqual(commands, []);
  assert.match(
    await telemetry.renderMetrics(),
    /palazzo_media_preflight_total\{result="failed",reason="missing"\} 1/,
  );
});

test("rejects cross-program assets before touching Liquidsoap", async () => {
  const { service, commands } = streamService();
  service.assetProbe = async () => mediaProbeResult();
  service.trailingSilenceProbe = async () => ({ durationSeconds: 3, trailingSilenceSeconds: 0 });
  await assert.rejects(
    service.playProgramSong("program-one", "command", {
      song: {
        programId: "program-two",
        playbackId: "song",
        url: "https://example.test/song.mp3",
      },
    }),
    /belongs to another program/,
  );
  assert.deepEqual(commands, []);
});

test("records successful and malformed Liquidsoap telemetry poll outcomes", async () => {
  const { service, telemetry } = streamService();
  const snapshot = {
    liquidsoap_sequence: 0,
    playing: false,
    playback_request_id: "",
    title: "",
    artist: "",
    cover_url: "",
    url: "",
    started_at: 0,
    elapsed: 0,
    remaining: 0,
    song_rms: 0,
    song_peak: 0,
    instant_rms: 0,
    instant_peak: 0,
    output_rms: 0,
    output_peak: 0,
    icecast_connected: true,
    sampled_at: Date.now() / 1000,
  };
  service.telnet = {
    send: async (command) =>
      command === "palazzo.snapshot" ? JSON.stringify(snapshot) : "[]",
    close: () => undefined,
  };

  await service.pollTelemetry();
  service.telnet.send = async () => "not-json";
  await service.pollTelemetry();

  const metrics = await telemetry.renderMetrics();
  assert.match(metrics, /operation="telemetry_poll",result="success"\} 1/);
  assert.match(
    metrics,
    /operation="telemetry_poll",result="parse_failure"\} 1/,
  );
});

test("an instant not measured yet plays whole at once and is cued out at its last audio on the next play", async () => {
  const { service, commands, telemetry } = streamService();
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  service.trailingSilenceProbe = async () => { await gate; return { durationSeconds: 2.6, trailingSilenceSeconds: 0.596 }; };
  // The play does not wait for the measurement, which is still held here.
  await service.playInstant({ url: "https://example.test/instant.mp3?sig=a" });
  assert.match(commands[0], /liq_cue_in="",liq_cue_out=""/);
  release();
  await service.itemCueMeasuring.get("https://example.test/instant.mp3");
  commands.length = 0;
  // Another signed address of the same object reuses the measurement.
  await service.playInstant({ url: "https://example.test/instant.mp3?sig=b" });
  assert.match(commands[0], /liq_cue_in="",liq_cue_out="2.004"/);
  const metrics = await telemetry.renderMetrics();
  assert.match(metrics, /palazzo_item_trim_total\{kind="instant",result="unmeasured"\} 1/);
  assert.match(metrics, /palazzo_item_trim_total\{kind="instant",result="trimmed"\} 1/);
});

test("caps the trim at one second", async () => {
  const { service, commands } = streamService();
  service.trailingSilenceProbe = async () => ({ durationSeconds: 10, trailingSilenceSeconds: 4 });
  await service.playInstant({ url: "https://example.test/long.mp3" });
  await service.itemCueMeasuring.get("https://example.test/long.mp3");
  commands.length = 0;
  await service.playInstant({ url: "https://example.test/long.mp3" });
  assert.match(commands[0], /liq_cue_out="9"/);
});

test("a measurement that fails leaves the item whole, is counted, and is tried again", async () => {
  const { service, commands, telemetry } = streamService();
  let probes = 0;
  service.trailingSilenceProbe = async () => { probes += 1; throw new Error("ffmpeg failed"); };
  await service.playInstant({ url: "https://example.test/bad.mp3" });
  await service.itemCueMeasuring.get("https://example.test/bad.mp3");
  commands.length = 0;
  await service.playInstant({ url: "https://example.test/bad.mp3" });
  await service.itemCueMeasuring.get("https://example.test/bad.mp3");
  assert.match(commands[0], /liq_cue_in="",liq_cue_out=""/);
  assert.equal(probes, 2);
  assert.match(await telemetry.renderMetrics(), /palazzo_item_trim_total\{kind="instant",result="failed"\} 2/);
});

test("a measured item is not measured again within its lifetime", async () => {
  const { service } = streamService();
  let probes = 0;
  service.trailingSilenceProbe = async () => { probes += 1; return { durationSeconds: 3, trailingSilenceSeconds: 0.3 }; };
  await service.playInstant({ url: "https://example.test/once.mp3" });
  await service.itemCueMeasuring.get("https://example.test/once.mp3");
  await service.playInstant({ url: "https://example.test/once.mp3" });
  await service.playInstant({ url: "https://example.test/once.mp3" });
  assert.equal(probes, 1);
});

test("keys an address that is not a URL by its text, and measures it like any other", async () => {
  const { service, commands } = streamService();
  let probes = 0;
  service.trailingSilenceProbe = async () => { probes += 1; return { durationSeconds: 3, trailingSilenceSeconds: 0.5 }; };
  await service.playInstant({ url: "not-a-url" });
  await service.itemCueMeasuring.get("not-a-url");
  commands.length = 0;
  await service.playInstant({ url: "not-a-url" });
  assert.match(commands[0], /liq_cue_out="2.5"/);
  assert.equal(probes, 1);
});

test("keeps at most 256 measurements, the oldest going first", async () => {
  const { service } = streamService();
  const probed = [];
  service.trailingSilenceProbe = async (url) => { probed.push(url); return { durationSeconds: 3, trailingSilenceSeconds: 0.5 }; };
  for (let index = 0; index < 257; index += 1) {
    const url = `https://example.test/cache/${index}.mp3`;
    await service.playInstant({ url });
    await service.itemCueMeasuring.get(`https://example.test/cache/${index}.mp3`);
  }
  assert.equal(service.itemCueOuts.size, 256);
  assert.equal(service.itemCueOuts.has("https://example.test/cache/0.mp3"), false);
  assert.equal(service.itemCueOuts.has("https://example.test/cache/256.mp3"), true);
  // The evicted one is measured again on its next play.
  const before = probed.length;
  await service.playInstant({ url: "https://example.test/cache/0.mp3" });
  await service.itemCueMeasuring.get("https://example.test/cache/0.mp3");
  assert.equal(probed.length, before + 1);
});

test("a second play while the first measurement runs does not start another", async () => {
  const { service } = streamService();
  let probes = 0;
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  service.trailingSilenceProbe = async () => { probes += 1; await gate; return { durationSeconds: 3, trailingSilenceSeconds: 0.5 }; };
  await service.playInstant({ url: "https://example.test/slow.mp3?sig=1" });
  await service.playInstant({ url: "https://example.test/slow.mp3?sig=2" });
  release();
  await service.itemCueMeasuring.get("https://example.test/slow.mp3");
  assert.equal(probes, 1);
});

test("a measurement that throws something that is not an Error is counted failed too", async () => {
  const { service, telemetry } = streamService();
  service.trailingSilenceProbe = async () => { throw "plain text"; };
  await service.playInstant({ url: "https://example.test/odd.mp3" });
  await service.itemCueMeasuring.get("https://example.test/odd.mp3");
  assert.match(await telemetry.renderMetrics(), /palazzo_item_trim_total\{kind="instant",result="failed"\} 1/);
});

// gaulatti/palazzo#66: a song command asks Liquidsoap to prepare the song (3 s limit) and cut once it is ready,
// instead of flushing the song on air first; a refusal rejects the command and cancels the ending journal.
test("a song command prepares its song before the cut, within the 3 s limit", async () => {
  const directory = await mkdtemp(join(tmpdir(), "palazzo-playout-"));
  const { service, commands } = streamService();
  service.playoutJournalPath = join(directory, "commands.json");
  service.assetProbe = async () => mediaProbeResult();
  await service.playProgramSong("program-one", "command-66", {
    song: { programId: "program-one", playbackId: "song-66", url: "https://example.test/song.mp3", title: "Song" },
  });
  const command = commands.find((sent) => sent.startsWith("palazzo.command_song "));
  assert.match(command, /^palazzo\.command_song 3 annotate:palazzo_request_id="song-66"/);
  assert.match(command, /:https:\/\/example\.test\/song\.mp3$/);
  assert.equal(commands.includes("songs.flush_and_skip"), false);
  assert.equal(commands.some((sent) => sent.startsWith("songs.push")), false);
});

test("a song command Liquidsoap refuses to prepare is rejected, and the ending journal is cancelled", async () => {
  const directory = await mkdtemp(join(tmpdir(), "palazzo-playout-"));
  const { service, commands } = streamService();
  service.playoutJournalPath = join(directory, "commands.json");
  service.assetProbe = async () => mediaProbeResult();
  service.telnet.send = async (command) => {
    commands.push(command);
    return command.startsWith("palazzo.command_song ") ? "invalid" : "ok";
  };
  await assert.rejects(
    service.playProgramSong("program-one", "command-67", {
      song: { programId: "program-one", playbackId: "song-67", url: "https://example.test/song.mp3" },
    }),
    /playout engine rejected the command/,
  );
  assert.ok(commands.includes("palazzo.mark_ending cancel"));
});

// gaulatti/palazzo#64: a measurement stands while the file's content does not change. A replaced file is measured again
// on the play after its change; the play that finds the change keeps the cue it was given (the relay reads it after).
test('measures a replaced instant again on the play after its content changes, and an unchanged one never', async () => {
  const { service, commands } = streamService();
  let fingerprint = 'etag:"v1"';
  // The reads not made yet, per URL: Liquidsoap's fetch of a play, or the measurement's probe, reports the content it got.
  const pending = new Map();
  service.relay = {
    issue: async (url, path, ttlMs, onUpstream) => {
      if (onUpstream) pending.set(url, [...(pending.get(url) ?? []), onUpstream]);
      return url;
    },
    renderMetrics: () => '',
  };
  const read = (url) => {
    for (const observer of pending.get(url) ?? []) observer(fingerprint);
    pending.delete(url);
  };
  let probes = 0;
  service.trailingSilenceProbe = async (target) => {
    read(target);
    probes += 1;
    return { durationSeconds: 2.6, trailingSilenceSeconds: 0.596 };
  };
  const base = 'https://example.test/instant.mp3';

  // First play: unmeasured, plays whole; the measurement reads the file and keeps its content.
  await service.playInstant({ url: `${base}?sig=a` });
  assert.match(commands.at(-1), /liq_cue_out=""/);
  await service.itemCueMeasuring.get(base);
  read(`${base}?sig=a`);
  assert.equal(probes, 1);

  // The same content on a later play, under another signed address: cued out, and never measured again.
  await service.playInstant({ url: `${base}?sig=b` });
  assert.match(commands.at(-1), /liq_cue_out="2.004"/);
  read(`${base}?sig=b`);
  assert.equal(probes, 1);

  // The file is replaced at the same address. The play still uses the cue it had; its read finds the new content.
  fingerprint = 'etag:"v2"';
  await service.playInstant({ url: `${base}?sig=c` });
  assert.match(commands.at(-1), /liq_cue_out="2.004"/);
  read(`${base}?sig=c`);

  // The next play measures the new content, plays whole meanwhile, and the play after that is cued out with the new cue.
  await service.playInstant({ url: `${base}?sig=d` });
  assert.match(commands.at(-1), /liq_cue_out=""/);
  await service.itemCueMeasuring.get(base);
  assert.equal(probes, 2);
  await service.playInstant({ url: `${base}?sig=e` });
  assert.match(commands.at(-1), /liq_cue_out="2.004"/);
});

// gaulatti/palazzo#64 (digest_mismatch): a keyed measurement whose relayed content changes is dropped and counted; an unchanged one stands.
test('a keyed measurement whose relayed content changes is dropped and counted as digest_mismatch', async () => {
  const { service, commands, telemetry } = streamService();
  let fingerprint = 'etag:"v1"';
  const pending = new Map();
  service.relay = {
    issue: async (url, path, ttlMs, onUpstream) => {
      if (onUpstream) pending.set(url, [...(pending.get(url) ?? []), onUpstream]);
      return url;
    },
    renderMetrics: () => '',
  };
  const read = (url) => {
    for (const observer of pending.get(url) ?? []) observer(fingerprint);
    pending.delete(url);
  };
  let probes = 0;
  service.trailingSilenceProbe = async (target) => {
    read(target);
    probes += 1;
    return { durationSeconds: 2.6, trailingSilenceSeconds: 0.596 };
  };
  const base = 'https://example.test/keyed-change.mp3';
  const key = 'sha256:keyed-change';
  await service.playInstant({ url: `${base}?sig=a`, contentKey: key });
  await service.itemCueMeasuring.get(`key:${key}`);
  read(`${base}?sig=a`);
  assert.equal(probes, 1);

  await service.playInstant({ url: `${base}?sig=b`, contentKey: key });
  assert.match(commands.at(-1), /liq_cue_out="2.004"/);
  read(`${base}?sig=b`);
  assert.match(await telemetry.renderMetrics(), /palazzo_item_trim_total\{kind="instant",result="digest_mismatch"\} 0/);

  fingerprint = 'etag:"v2"';
  await service.playInstant({ url: `${base}?sig=c`, contentKey: key });
  assert.match(commands.at(-1), /liq_cue_out="2.004"/, 'the play that finds the change keeps the cue it was given');
  read(`${base}?sig=c`);
  assert.match(await telemetry.renderMetrics(), /palazzo_item_trim_total\{kind="instant",result="digest_mismatch"\} 1/);

  await service.playInstant({ url: `${base}?sig=d`, contentKey: key });
  assert.match(commands.at(-1), /liq_cue_out=""/, 'the dropped key plays whole until it is measured again');
  await service.itemCueMeasuring.get(`key:${key}`);
  assert.equal(probes, 2);
});

// gaulatti/palazzo#69 and #84: a scoped stop stops its playback when it is the pending song command, or the song on air
// with no command pending; anything else changes nothing. What reaches telnet is asserted in each case.
const LONG_AGO = '2000-01-01T00:00:00.000Z';
function scopedFixture() {
  const fixture = streamService();
  const onAir = { value: null };
  fixture.telemetry.currentSong = () => onAir.value;
  const sent = () => fixture.commands.filter((command) => /^(songs\.|palazzo\.mark_ending)/.test(command));
  const command = (id) => fixture.service.playSong({ url: `https://example.test/${id}.mp3`, playbackRequestId: id });
  return { ...fixture, onAir, sent, command };
}

test('a stop for the song on air stops it when no command is pending, and nothing else', async () => {
  const { service, onAir, sent, commands } = scopedFixture();
  onAir.value = { playbackRequestId: 'p1', startedAt: LONG_AGO };
  assert.equal(await service.stopSong('p1'), true);
  assert.ok(commands.includes('songs.flush_and_skip'));
  commands.length = 0;
  assert.equal(await service.stopSong('p0'), false);
  assert.deepEqual(sent(), []);
});

test('a. an announced song that went on air is stopped by its id, and a stop for the earlier song is refused', async () => {
  const { service, onAir, command, commands } = scopedFixture();
  await command('A');
  onAir.value = { playbackRequestId: 'A', startedAt: LONG_AGO };
  // B is announced and goes on air itself: no command after it, and it started after A was accepted.
  onAir.value = { playbackRequestId: 'B', startedAt: new Date(Date.now() + 60_000).toISOString() };
  commands.length = 0;
  assert.equal(await service.stopSong('B'), true);
  assert.ok(commands.includes('palazzo.mark_ending operator'));
  assert.ok(commands.includes('songs.flush_and_skip'));
  commands.length = 0;
  assert.equal(await service.stopSong('A'), false);
  assert.deepEqual(commands, []);
});

test('b. a command accepted while A plays and not yet started: a stop for A changes nothing and B is not cancelled', async () => {
  const { service, onAir, command, commands } = scopedFixture();
  onAir.value = { playbackRequestId: 'A', startedAt: LONG_AGO };
  await command('B');
  commands.length = 0;
  assert.equal(await service.stopSong('A'), false);
  assert.deepEqual(commands, []);
});

test('c. the pending command is stopped while it is still preparing, cancelling its preparation', async () => {
  const { service, onAir, command, commands } = scopedFixture();
  onAir.value = { playbackRequestId: 'A', startedAt: LONG_AGO };
  await command('B');
  commands.length = 0;
  assert.equal(await service.stopSong('B'), true);
  assert.ok(commands.includes('palazzo.mark_ending operator'));
  assert.ok(commands.includes('songs.flush_and_skip'));
});

test('d. a command that never starts stops counting as pending after its bound, so A can be stopped again', async () => {
  const { service, onAir, command, commands } = scopedFixture();
  onAir.value = { playbackRequestId: 'A', startedAt: LONG_AGO };
  const realNow = Date.now;
  const start = realNow();
  try {
    Date.now = () => start;
    await command('B');
    const bound = 3_000 + service.songRequestTimeoutMs + 2_000;
    Date.now = () => start + bound;
    commands.length = 0;
    assert.equal(await service.stopSong('A'), true);
    assert.ok(commands.includes('songs.flush_and_skip'));
  } finally {
    Date.now = realNow;
  }
});

test('e. with nothing on air, the pending command can be stopped and any other id cannot', async () => {
  const { service, onAir, command, commands } = scopedFixture();
  onAir.value = null;
  await command('B');
  commands.length = 0;
  assert.equal(await service.stopSong('other'), false);
  assert.deepEqual(commands, []);
  assert.equal(await service.stopSong('B'), true);
  assert.ok(commands.includes('songs.flush_and_skip'));
});

test('g. a song commanded and now on air is not pending, so a stop for it stops it', async () => {
  const { service, onAir, command, commands } = scopedFixture();
  await command('B');
  onAir.value = { playbackRequestId: 'B', startedAt: new Date(Date.now() + 60_000).toISOString() };
  commands.length = 0;
  assert.equal(await service.stopSong('B'), true);
  assert.ok(commands.includes('songs.flush_and_skip'));
});

test('f. the unscoped stop is unchanged: it stops the song on air whatever is pending', async () => {
  const { service, onAir, command, commands } = scopedFixture();
  onAir.value = { playbackRequestId: 'A', startedAt: LONG_AGO };
  await command('B');
  commands.length = 0;
  assert.equal(await service.stopSong(), true);
  assert.ok(commands.includes('songs.flush_and_skip'));
});

// gaulatti/palazzo#64 (sender contract): a content key keys the cue measurement. An unchanged key is never measured
// again; a replaced file arrives with a new key and is measured on its next play. No key: the address key as before.
test('a sender content key measures an instant once per key, and a replaced file under a new key again', async () => {
  const { service, commands } = streamService();
  let probes = 0;
  service.trailingSilenceProbe = async () => {
    probes += 1;
    return { durationSeconds: 2.6, trailingSilenceSeconds: 0.596 };
  };
  const base = 'https://example.test/keyed.mp3';
  await service.playInstant({ url: `${base}?sig=a`, contentKey: 'sha256:first' });
  assert.match(commands.at(-1), /liq_cue_out=""/);
  await service.itemCueMeasuring.get('key:sha256:first');
  assert.equal(probes, 1);

  await service.playInstant({ url: `${base}?sig=b`, contentKey: 'sha256:first' });
  assert.match(commands.at(-1), /liq_cue_out="2.004"/);
  assert.equal(probes, 1, 'an unchanged key is never measured again');

  await service.playInstant({ url: `${base}?sig=c`, contentKey: 'asset:9:2026-11-29T00:00:00.000Z' });
  assert.match(commands.at(-1), /liq_cue_out=""/, 'a new key is measured on its first play');
  await service.itemCueMeasuring.get('key:asset:9:2026-11-29T00:00:00.000Z');
  assert.equal(probes, 2);
  await service.playInstant({ url: `${base}?sig=d`, contentKey: 'asset:9:2026-11-29T00:00:00.000Z' });
  assert.match(commands.at(-1), /liq_cue_out="2.004"/);
});

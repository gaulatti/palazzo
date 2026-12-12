const assert = require("node:assert/strict");
const test = require("node:test");
const {
  buildLiquidsoapScript,
  gainDbToLinear,
} = require("../dist/stream/liquidsoap-script.js");

const baseOptions = {
  telnetPort: 14000,
  icecastPort: 8000,
  icecastPassword: "secret",
  mount: "/stream",
  streamName: "Palazzo",
  genre: "Various",
  bitrate: 128,
  fillerPlaylistPath: "/run/palazzo/active-filler.m3u",
};

const limiterLine = /^radio = compress\(([^\n]*), radio_pre_limit\)$/m;

for (const [label, options] of [
  ["without a live input", baseOptions],
  [
    "with a live input on air",
    { ...baseOptions, rtmpUrl: "rtmp://example.test/live" },
  ],
]) {
  test(`the program bus limiter is always on, ${label}`, () => {
    const script = buildLiquidsoapScript(options);
    const match = script.match(limiterLine);
    assert.ok(match, "the program bus carries a compress limiter");
    // Always on: no wet switch and no conditional on the deck state.
    assert.doesNotMatch(match[1], /wet\s*=/);
    assert.doesNotMatch(match[1], /\bif\b|\{/);
    assert.equal(
      script.match(/compress\(/g).length,
      2,
      "only the song limiter and the program limiter",
    );
  });

  test(`the program limiter sits after main_volume and before the meters, ${label}`, () => {
    const script = buildLiquidsoapScript(options);
    const volume = script.indexOf(
      "radio = amplify(override=null, main_volume, radio)",
    );
    const limiter = script.indexOf("radio = compress(threshold=-6.");
    const meter = script.indexOf('radio_rms = rms(id="radio_rms"');
    assert.ok(volume >= 0 && limiter > volume, "limiter after main_volume");
    assert.ok(meter > limiter, "limiter before radio_rms");
  });
}

test("the program bus limiter is a lookahead limiter at a -6 dB threshold with a release of at least 200 ms", () => {
  const script = buildLiquidsoapScript(baseOptions);
  const args = script.match(limiterLine)[1];
  const value = (name) =>
    Number(args.match(new RegExp(`${name}=(-?[0-9.]+)`))[1]);
  // A lookahead above zero is what lets the limiter act before a peak arrives.
  assert.ok(value("lookahead") > 0, "lookahead above zero");
  assert.ok(value("release") >= 200, "release of at least 200 ms");
  assert.ok(value("ratio") >= 10, "a ratio high enough to hold a ceiling");
  // Static-curve check only; the true-peak ceiling itself is measured on a station (test/runtime/verify-program-limiter.sh).
  // A +3 dBFS sine: a peak detector sees 3 dB and leaves threshold + (3 - threshold) / ratio. An RMS detector sees
  // the sine's RMS (its peak less 3.01 dB, so about 0 dB) and leaves 3 - (env - threshold) * (1 - 1 / ratio).
  const threshold = value("threshold");
  const ratio = value("ratio");
  const peakOut = threshold + (3 - threshold) / ratio;
  const rmsEnv = 3 - 3.01;
  const rmsOut = 3 - (rmsEnv - threshold) * (1 - 1 / ratio);
  assert.ok(peakOut <= -4, `peak detector gives ${peakOut.toFixed(2)} dBFS`);
  assert.ok(rmsOut <= -2, `RMS detector gives ${rmsOut.toFixed(2)} dBFS`);
});

test("the snapshot exposes the program limiter's gain reduction after the output peak", () => {
  const script = buildLiquidsoapScript(baseOptions);
  assert.match(script, /^radio_pre_limit = peak\(id="radio_pre_limit_peak"/m);
  assert.match(script, /^def limiter_gain_reduction_db\(\)/m);
  assert.match(
    script,
    /limiter_gain_reduction_db=finite_level\(limiter_gain_reduction_db\(\)\),/,
  );
});

test("the live input is unchanged at 0 dB, and a set gain is an amplify on the live input", () => {
  const unity = buildLiquidsoapScript({
    ...baseOptions,
    rtmpUrl: "rtmp://example.test/live",
  });
  assert.match(unity, /^live = mksafe\(live_input\)$/m);
  assert.doesNotMatch(unity, /amplify\(override=null, 1\./);
  const quieter = buildLiquidsoapScript({
    ...baseOptions,
    rtmpUrl: "rtmp://example.test/live",
    liveInputGainDb: -6,
  });
  assert.match(
    quieter,
    /^live = mksafe\(amplify\(override=null, 0\.5011872336272722, live_input\)\)$/m,
  );
});

test("a live input gain outside -24..+12 dB is refused by the script builder", () => {
  for (const liveInputGainDb of [13, -25, Number.NaN, Number.POSITIVE_INFINITY]) {
    assert.throws(
      () => buildLiquidsoapScript({ ...baseOptions, liveInputGainDb }),
      /live input gain/,
    );
  }
});

test("gainDbToLinear is 10^(dB/20)", () => {
  assert.equal(gainDbToLinear(0), 1);
  assert.ok(Math.abs(gainDbToLinear(-6) - 0.5011872336) < 1e-9);
  assert.ok(Math.abs(gainDbToLinear(-20) - 0.1) < 1e-12);
});

test("the song-chain overlap limiter is unchanged", () => {
  const script = buildLiquidsoapScript(baseOptions);
  assert.match(
    script,
    /songs_limited = compress\(\n  threshold=-3\., ratio=20\., attack=1\., release=200\., knee=0\., lookahead=0\.,\n  wet=\{if overlap_limiter_armed\(\) or \(deck_a_playing\(\) and deck_b_playing\(\)\) then 1\. else 0\. end\},\n  songs_mixed\n\)/,
  );
});

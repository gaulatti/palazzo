const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const {
  buildLiquidsoapScript,
  HARBOR_MOUNT,
  HARBOR_PORT,
} = require("../dist/stream/liquidsoap-script.js");

const base = {
  telnetPort: 14000,
  icecastPort: 8000,
  icecastPassword: "fixture-value",
  mount: "/stream",
  streamName: "Fixture",
  genre: "Various",
  bitrate: 128,
  fillerPlaylistPath: "/run/palazzo/active-filler.m3u",
};

// gaulatti/palazzo#95: the Icecast source input on /live, logged in with the contribution credential.
test("defines the harbor source on its fixed port and /live mount with the contribution credential", () => {
  const script = buildLiquidsoapScript(base);

  assert.equal(HARBOR_PORT, 8005);
  assert.equal(HARBOR_MOUNT, "/live");
  assert.match(
    script,
    /harbor_input = input\.harbor\(id="harbor_input", port=8005, auth=harbor_auth, "\/live"\)/,
  );
  assert.match(script, /credentials\.user == "source" and credentials\.password == "fixture-value"/);
});

test("the harbor is present beside RTMP and is not wrapped in mksafe", () => {
  const withRtmp = buildLiquidsoapScript({
    ...base,
    rtmpUrl: "rtmp://example.test/live",
  });

  assert.match(withRtmp, /live_input = input\.ffmpeg\(/);
  assert.match(withRtmp, /harbor_input = input\.harbor\(/);
  assert.doesNotMatch(withRtmp, /mksafe\(harbor_input\)/);
  assert.doesNotMatch(withRtmp, /harbor_live|harbor = mksafe/);
});

test("the harbor is defined before the program bus and the filler", () => {
  const script = buildLiquidsoapScript(base);
  const defined = script.indexOf("harbor_input = input.harbor(");
  assert.ok(defined > 0);
  assert.ok(defined < script.indexOf("filler = switch("), "defined before the filler");
  assert.ok(
    defined < script.indexOf("program_audio = fallback("),
    "defined before the program bus reads it",
  );
});

test("the harbor outranks the playlist and the filler on the program bus", () => {
  const script = buildLiquidsoapScript(base);

  assert.match(
    script,
    /program_audio = fallback\(track_sensitive=false, \[harbor_input, playlist_or_filler\]\)/,
  );
  assert.match(
    script,
    /playlist_or_filler = fallback\(track_sensitive=false, \[songs_on_air, filler\]\)/,
  );
});

test("a connected harbor source counts as filler presence, separately from the RTMP check", () => {
  const withRtmp = buildLiquidsoapScript({
    ...base,
    rtmpUrl: "rtmp://example.test/live",
  });
  const withoutRtmp = buildLiquidsoapScript(base);

  for (const script of [withRtmp, withoutRtmp]) {
    assert.match(
      script,
      /radio\.on_frame\(before=true, synchronous=true, fun \(\) ->[\s\S]*if source\.is_ready\(harbor_input\) then\n\s*filler_last_on_air := time\(\)\n\s*end\n\s*end\n\)/,
    );
  }
  // The existing RTMP presence line is unchanged.
  assert.match(
    withRtmp,
    /source\.is_ready\(instants_requests\) or source\.is_ready\(live_input\) then\n\s*filler_last_on_air := time\(\)/,
  );
});

test("the snapshot reports harbor live state and the authenticated user", () => {
  const script = buildLiquidsoapScript(base);

  assert.match(script, /live_on_air=source\.is_ready\(harbor_input\),/);
  assert.match(script, /live_source_connected=source\.is_ready\(harbor_input\),/);
  assert.match(script, /live_source_user=if harbor_authenticated_user\(\) == "" then null else harbor_authenticated_user\(\) end,/);
  assert.match(script, /harbor_input\.on_disconnect\(synchronous=true, fun \(\) -> harbor_authenticated_user := ""\)/);
});

test("the RTMP program mix keeps its existing wiring with the harbor present", () => {
  const script = buildLiquidsoapScript({
    ...base,
    rtmpUrl: "rtmp://example.test/live",
  });

  assert.match(script, /add\(normalize=false, \[program_audio, instants, live\]\)/);
  assert.match(script, /live = mksafe\(live_input\)/);
});

test("escapes the contribution credential inside the Liquidsoap string", () => {
  const script = buildLiquidsoapScript({
    ...base,
    icecastPassword: 'pa"ss\\word',
  });

  assert.match(
    script,
    /credentials\.password == "pa\\"ss\\\\word"/,
  );
});

test("uses the configured Alcántara auth endpoint with a three second timeout and denies errors", () => {
  const script = buildLiquidsoapScript({
    ...base,
    liveSourceAuthUrl: "http://alcantara.test/radio/live-source/auth",
  });

  assert.match(script, /http\.post\("http:\/\/alcantara\.test\/radio\/live-source\/auth"/);
  assert.match(script, /timeout=3\./);
  assert.match(script, /data=json\.stringify\(\{user=credentials\.user, password=credentials\.password\}\)/);
  assert.match(script, /response\.status_code != 200 then false/);
  assert.match(script, /let json\.parse \(\{allowed, displayName\?\} : \{allowed: bool, displayName: string\?\}\) = "#\{response\}"/);
  assert.match(script, /catch _ do\n\s*false\n\s*end/);
  assert.match(script, /displayName: string\?/);
});

test("without an auth endpoint only the shared source credential is accepted", () => {
  const script = buildLiquidsoapScript(base);
  assert.match(script, /credentials\.user == "source" and credentials\.password == "fixture-value"/);
  assert.doesNotMatch(script, /http\.post\(/);
});

test("keeps invalid live gain values rejected", () => {
  assert.throws(() => buildLiquidsoapScript({ ...base, liveInputGainDb: Number.NaN }));
});

test("publishes the harbor port for remote presenters in the next container only", () => {
  const cumulus = fs.readFileSync(
    path.join(__dirname, "..", "deploy", "cumulus.sh"),
    "utf8",
  );
  const nextBlock = cumulus.slice(
    cumulus.indexOf("docker create --name palazzo-next"),
    cumulus.indexOf('"$image" >/dev/null'),
  );

  assert.match(nextBlock, /-p 127\.0\.0\.1:8005:8005 \\/);
});

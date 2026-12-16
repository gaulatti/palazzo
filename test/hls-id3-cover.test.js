const assert = require("node:assert/strict");
const test = require("node:test");
const {
  buildLiquidsoapScript,
} = require("../dist/stream/liquidsoap-script.js");

const options = {
  telnetPort: 14000,
  icecastPort: 8000,
  icecastPassword: "secret",
  mount: "/stream",
  streamName: "Palazzo",
  genre: "Various",
  bitrate: 128,
  fillerPlaylistPath: "/run/palazzo/active-filler.m3u",
};

// The exact HLS ID3 block of the generated script that produced the segment bytes below. They were captured by
// running this block in savonet/liquidsoap:v2.4.5 (the Dockerfile's base) behind sine() with song metadata, then spot
// metadata with no cover_url. The output was output.file.hls with %ffmpeg(format="mpegts"), and the bytes were read
// with `ffmpeg -i stream_N.ts -map 0:d -c copy -f data -`. If this block changes, the bytes must be captured again.
const CAPTURED_BLOCK = `settings.encoder.metadata.export.set(list.append(settings.encoder.metadata.export(), ["wxxx", "txxx"]))
def hls_id3_frames(m) =
  cover = metadata_value("cover_url", m)
  playback = metadata_value("palazzo_playback_id", m)
  cover_frame = if cover == "" then [] else [("WXXX", "cover\\000#{cover}")] end
  playback_frame = if playback == "" then [] else [("TXXX", "palazzo_playback_id\\000#{playback}")] end
  list.append(cover_frame, playback_frame)
end
radio = metadata.map(
  id="id3_frames",
  insert_missing=true,
  strip=false,
  hls_id3_frames,
  radio
)
`;

// Song metadata: title "Song A", artist "Artist A", cover_url http://127.0.0.1:3200/cover-a.jpg, palazzo_playback_id
// hls-song-a. Segment written while the song was on air.
const SONG_SEGMENT_ID3 =
  "4944330300000000007f545858580000001fc0000370616c617a7a6f5f706c61796261636b5f696400686c732d736f6e672d61" +
  "5758585800000028c00003636f76657200687474703a2f2f3132372e302e302e313a333230302f636f7665722d612e6a7067" +
  "5449543200000007c00003536f6e6720415450453100000009c000034172746973742041";
// Spot metadata after the song: title "Spot", artist "Spot Artist", palazzo_playback_id hls-spot, no cover_url.
const SPOT_SEGMENT_ID3 =
  "4944330300000000004c545858580000001dc0000370616c617a7a6f5f706c61796261636b5f696400686c732d73706f74" +
  "5449543200000005c0000353706f74545045310000000cc0000353706f7420417274697374";

// One entry per ID3v2.3 tag, each frame as { id, description, value }. WXXX and TXXX bodies are an encoding byte, a
// NUL-terminated description, then the URL or text. Other T*** bodies are an encoding byte, then the text. This is
// the same frame layout test/runtime/verify-hls-id3.sh reads from a live segment.
function parseId3Tags(bytes) {
  const tags = [];
  let offset = 0;
  while (offset + 10 <= bytes.length && bytes.toString("latin1", offset, offset + 3) === "ID3") {
    assert.equal(bytes[offset + 3], 3, "ID3v2.3 tag");
    const size =
      ((bytes[offset + 6] & 127) << 21) |
      ((bytes[offset + 7] & 127) << 14) |
      ((bytes[offset + 8] & 127) << 7) |
      (bytes[offset + 9] & 127);
    const end = offset + 10 + size;
    const frames = [];
    let frame = offset + 10;
    while (frame + 10 <= end && bytes[frame] !== 0) {
      const id = bytes.toString("latin1", frame, frame + 4);
      const length = bytes.readUInt32BE(frame + 4);
      assert.equal(bytes[frame + 10], 3, `${id} is UTF-8`);
      const body = bytes.subarray(frame + 11, frame + 10 + length);
      if (id === "WXXX" || id === "TXXX") {
        const nul = body.indexOf(0);
        assert.ok(nul >= 0, `${id} has a NUL-terminated description`);
        frames.push({
          id,
          description: body.toString("utf8", 0, nul),
          value: body.toString("utf8", nul + 1),
        });
      } else {
        frames.push({ id, value: body.toString("utf8") });
      }
      frame += 10 + length;
    }
    assert.equal(frame, end, "the frames fill the tag exactly");
    tags.push(frames);
    offset = end;
  }
  assert.equal(offset, bytes.length, "the data stream is whole ID3 tags");
  return tags;
}

function hlsId3Block(script) {
  const start = script.indexOf("settings.encoder.metadata.export.set(");
  const map = script.indexOf('radio = metadata.map(\n  id="id3_frames"');
  assert.ok(start >= 0 && map > start);
  return script.slice(start, script.indexOf("\n)\n", map) + 3);
}

test("the generated HLS ID3 block is exactly the one whose real segment bytes are pinned here", () => {
  const script = buildLiquidsoapScript(options);

  assert.equal(hlsId3Block(script), CAPTURED_BLOCK);
  // Placed after the program meters and before every output, so all three outputs see the mapped metadata.
  const mapAt = script.indexOf('id="id3_frames"');
  assert.ok(script.indexOf("get_peak = radio.peak") < mapAt);
  assert.ok(mapAt < script.indexOf("icecast_output = output.icecast("));
  assert.ok(mapAt < script.indexOf('id="aac_icecast_output"'));
  assert.ok(mapAt < script.indexOf("output.file.hls("));
});

test("a song segment carries TIT2, TPE1, WXXX cover=<url> and TXXX palazzo_playback_id=<id> as real frames", () => {
  const [tag, ...rest] = parseId3Tags(Buffer.from(SONG_SEGMENT_ID3, "hex"));

  assert.equal(rest.length, 0);
  assert.deepEqual(
    tag.find((frame) => frame.id === "WXXX"),
    { id: "WXXX", description: "cover", value: "http://127.0.0.1:3200/cover-a.jpg" },
  );
  assert.deepEqual(
    tag.find((frame) => frame.id === "TXXX"),
    { id: "TXXX", description: "palazzo_playback_id", value: "hls-song-a" },
  );
  assert.deepEqual(tag.find((frame) => frame.id === "TIT2"), { id: "TIT2", value: "Song A" });
  assert.deepEqual(tag.find((frame) => frame.id === "TPE1"), { id: "TPE1", value: "Artist A" });
  // The cover is a WXXX frame, never a TXXX user text frame described "cover".
  assert.equal(tag.filter((frame) => frame.description === "cover").length, 1);
  assert.equal(tag.filter((frame) => frame.id === "TXXX" && frame.description === "cover").length, 0);
  assert.deepEqual(
    tag.map((frame) => frame.id).sort(),
    ["TIT2", "TPE1", "TXXX", "WXXX"],
  );
});

test("a segment written during a spot carries no WXXX of the previous song", () => {
  const tags = parseId3Tags(Buffer.from(SPOT_SEGMENT_ID3, "hex"));

  assert.equal(tags.length, 1);
  assert.equal(tags[0].filter((frame) => frame.id === "WXXX").length, 0);
  assert.equal(
    tags[0].some((frame) => frame.value === "http://127.0.0.1:3200/cover-a.jpg"),
    false,
  );
  assert.deepEqual(tags[0], [
    { id: "TXXX", description: "palazzo_playback_id", value: "hls-spot" },
    { id: "TIT2", value: "Spot" },
    { id: "TPE1", value: "Spot Artist" },
  ]);
});

test("the frame keys are ID3 frame ids exported in lowercase, with the description inside the value", () => {
  const script = buildLiquidsoapScript(options);

  // Liquidsoap 2.4 drops a key that is not an ID3 frame id (an earlier "cover" key wrote no frame at all) and keeps
  // a key only if its lowercase form is exported.
  assert.doesNotMatch(script, /\[\("cover", |\[\("palazzo_playback_id", |"cover=#\{|"palazzo_playback_id=#\{/);
  assert.doesNotMatch(script, /metadata\.export\(\), \[[^\]]*"(cover|palazzo_playback_id|WXXX|TXXX)"/);
  assert.match(script, /\("WXXX", "cover\\000#\{cover\}"\)/);
  assert.match(script, /\("TXXX", "palazzo_playback_id\\000#\{playback\}"\)/);
});

test("StreamTitle is unchanged: icy_metadata keeps its keys and never names the frame keys", () => {
  const script = buildLiquidsoapScript(options);

  assert.equal(
    script.match(/icy_metadata=\["song", "title", "artist", "cover_url"\]/g).length,
    2,
  );
  assert.doesNotMatch(
    script,
    /icy_metadata=\[[^\]]*"(url|WXXX|TXXX|wxxx|txxx|cover|palazzo_playback_id)"[^\]]*\]/,
  );
});

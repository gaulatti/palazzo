#!/usr/bin/env bash
# gaulatti/palazzo#106-1 on a real Liquidsoap and Icecast, no production credentials. A song with a coverUrl and a
# playbackId puts its ID3 frames in the HLS segments: TIT2 (title), TPE1 (artist), WXXX cover=<url> and
# TXXX palazzo_playback_id=<id>. During a spot over that song the segments written while the spot is on air carry no
# WXXX of the previous song's cover. The frames are read from the segment's timed_id3 stream with
# ffmpeg -map 0:d and parsed one ID3 tag (packet) per line: "TIT2=Song A|TPE1=Artist A|WXXX[cover]=<url>|TXXX[palazzo_playback_id]=<id>".
# Usage: test/runtime/verify-hls-id3.sh [image]   (default palazzo:ci)
set -euo pipefail
station_image="${1:-palazzo:ci}"
station_container="palazzo-hls-id3-${RANDOM}-${RANDOM}"
station_work=$(mktemp -d)
cleanup() {
  docker rm --force "$station_container" >/dev/null 2>&1 || true
  rm -rf "$station_work"
}
trap cleanup EXIT

docker run --rm --detach --name "$station_container" \
  --publish 127.0.0.1::3100 \
  --env PALAZZO_PORT=3100 \
  --env PALAZZO_INSTANCE_ID=palazzo-hls-id3 \
  --env PROGRAM_ID=program-ci \
  --env ICECAST_PORT=8000 \
  --env ICECAST_SOURCE_PASSWORD=ci-password \
  --env PALAZZO_MEDIA_ALLOW_PRIVATE=true \
  --env STREAM_NAME="Station Name" \
  --env NODE_ENV=test \
  "$station_image" >/dev/null
api="http://$(docker port "$station_container" 3100/tcp)"
state() { curl --fail --silent "$api"/v1/programs/program-ci/playback/state; }
for attempt in $(seq 1 60); do
  if state 2>/dev/null | jq --exit-status '.liquidsoap.connected == true and .icecast.connected == true' >/dev/null; then break; fi
  sleep 1
done

tagged() {
  docker exec "$station_container" ffmpeg -hide_banner -loglevel error -y \
    -f lavfi -i "sine=frequency=$2:sample_rate=44100:duration=$3" -ac 2 -c:a libmp3lame -b:a 128k \
    -metadata title="$4" -metadata artist="$5" "/tmp/$1.mp3"
}
tagged songa 220 14 "Song A file title" "File Artist"
tagged spot 880 24 "Spot file title" "Spot Artist"
tagged filler 300 20 "Filler Title" "Filler Artist"
docker exec --detach "$station_container" node -e \
  'const fs=require("node:fs");require("node:http").createServer((q,r)=>{const n=new URL(q.url,"http://x").pathname.slice(1);const f="/tmp/"+n;if(!/^[a-z]+\.mp3$/.test(n)||!fs.existsSync(f)){r.statusCode=404;return r.end()}r.setHeader("Content-Type","audio/mpeg");r.setHeader("Content-Length",fs.statSync(f).size);fs.createReadStream(f).pipe(r)}).listen(3200,"127.0.0.1")'
sleep 1
FILLER_SHA=$(docker exec "$station_container" sha256sum /tmp/filler.mp3 | cut -d ' ' -f 1)
jq --null-input --arg checksum "$FILLER_SHA" \
  '{commandId:"h-prepare",mode:"ordered",assets:[{id:"h-filler",sha256:$checksum,downloadUrl:"http://127.0.0.1:3200/filler.mp3"}]}' \
  | curl --fail --silent --header 'Idempotency-Key: h-prepare' --header 'Content-Type: application/json' \
    --request PUT --data-binary @- "$api"/v1/programs/program-ci/fillers/h-v1 >/dev/null
curl --fail --silent --header 'Idempotency-Key: h-start' --header 'X-Command-Sequence: 1' --header 'X-Filler-Version: h-v1' \
  --request POST "$api"/v1/programs/program-ci/automation/start >/dev/null

# Every HLS segment as it is written, labelled with the window it was copied in. The segments are read from the
# Icecast webroot inside the container, where output.file.hls writes them.
segments_dir=/usr/share/icecast2/web/hls
snapshot() {
  for path in $(docker exec "$station_container" sh -c "ls $segments_dir/*.ts 2>/dev/null" || true); do
    name=$(basename "$path")
    if [ ! -e "$station_work/$name" ]; then
      docker exec "$station_container" cat "$path" > "$station_work/$name" 2>/dev/null || { rm -f "$station_work/$name"; continue; }
      echo "$1 $name" >> "$station_work/order.log"
    fi
  done
}
# Polls the segments for the given seconds, copying each new one under the label.
watch_for() {
  for _ in $(seq 1 $(( $2 * 2 ))); do snapshot "$1"; sleep 0.5; done
}
await() {
  for attempt in $(seq 1 300); do
    if state | jq --exit-status "$2" >/dev/null; then return 0; fi
    sleep 0.1
  done
  echo "hls id3 check failed: $1"; exit 1
}

# The filler takes the air first, then song A with a cover and a playback id the segments must carry.
sleep 20
curl --fail --silent --header 'Idempotency-Key: h-song-a' --header 'Content-Type: application/json' --request POST \
  --data '{"song":{"programId":"program-ci","playbackId":"hls-song-a","url":"http://127.0.0.1:3200/songa.mp3","title":"Song A","artist":"Artist A","duration":14,"coverUrl":"http://127.0.0.1:3200/cover-a.jpg"}}' \
  "$api"/v1/programs/program-ci/playback/song | jq --exit-status '.ok == true' >/dev/null
await "song A on air" '.track.playbackRequestId == "hls-song-a"'
watch_for song-a 14

# The ID3 tags of a segment, one line per timed_id3 packet, each frame as ID=text. ffmpeg extracts the data stream
# (-map 0:d); the frames are ID3v2.3 text frames (a one byte encoding, then the text).
segment_tags() {
  docker exec --interactive "$station_container" sh -c 'ffmpeg -hide_banner -loglevel error -i pipe:0 -map 0:d -c copy -f data pipe:1' \
    < "$station_work/$1" \
    | docker exec --interactive "$station_container" node -e '
      const b = require("node:fs").readFileSync(0); let o = 0; const lines = [];
      while (o + 10 <= b.length && b.toString("latin1", o, o + 3) === "ID3") {
        const size = ((b[o + 6] & 127) << 21) | ((b[o + 7] & 127) << 14) | ((b[o + 8] & 127) << 7) | (b[o + 9] & 127);
        let f = o + 10; const end = f + size; const frames = [];
        while (f + 10 <= end && b[f] !== 0) {
          const id = b.toString("latin1", f, f + 4), len = b.readUInt32BE(f + 4);
          const body = b.toString("utf8", f + 11, f + 10 + len).replace(/\0+$/, "");
          // WXXX and TXXX: a description, a NUL, then the URL or the value. Printed as ID[description]=value.
          const nul = body.indexOf("\0");
          frames.push(id === "WXXX" || id === "TXXX" ? id + "[" + (nul < 0 ? body : body.slice(0, nul)) + "]=" + (nul < 0 ? "" : body.slice(nul + 1)) : id + "=" + body);
          f += 10 + len;
        }
        lines.push(frames.join("|")); o = end;
      }
      console.log(lines.join("\n"));'
}

# 1. Song A: a segment whose ID3 frames hold TIT2, TPE1, WXXX cover=<url> and TXXX palazzo_playback_id=<id>.
song_segments=$(awk '$1 == "song-a" { print $2 }' "$station_work/order.log")
found=""
for name in $song_segments; do
  frames=$(segment_tags "$name" | tr '|' '\n' || true)
  if grep -Fxq 'TIT2=Song A' <<<"$frames" && grep -Fxq 'TPE1=Artist A' <<<"$frames" \
    && grep -Fxq 'WXXX[cover]=http://127.0.0.1:3200/cover-a.jpg' <<<"$frames" \
    && grep -Fxq 'TXXX[palazzo_playback_id]=hls-song-a' <<<"$frames"; then
    found="$name"; break
  fi
done
if [ -z "$found" ]; then
  echo "hls id3 check failed: no segment of song A carries TIT2, TPE1, WXXX:cover=<url> and TXXX:palazzo_playback_id=<id>"
  for name in $song_segments; do echo "$name:"; segment_tags "$name" || true; done
  exit 1
fi
echo "song A frames found in $found"

# 2. A spot over song A: the segments written while it is on air carry no WXXX frame from song A. The spot is an
# instant over the song, so its metadata has no cover. The first segment of the window may start before the spot, so
# every later segment must carry no WXXX in any of its tags, and the first one none in its last tag.
curl --fail --silent --header 'Idempotency-Key: h-spot' --header 'Content-Type: application/json' --request POST \
  --data '{"programId":"program-ci","playbackId":"hls-spot","url":"http://127.0.0.1:3200/spot.mp3"}' \
  "$api"/v1/programs/program-ci/playback/instant >/dev/null
watch_for spot 15
spot_segments=$(awk '$1 == "spot" { print $2 }' "$station_work/order.log")
checked=0
first=1
for name in $spot_segments; do
  tags=$(segment_tags "$name" || true)
  if [ -z "$tags" ]; then continue; fi
  if [ "$first" = 1 ]; then
    first=0
    last=$(tail -n 1 <<<"$tags")
    if grep -q 'WXXX' <<<"$last"; then echo "hls id3 check failed: segment $name ends on air during the spot with a WXXX frame: $last"; exit 1; fi
    continue
  fi
  if grep -q 'WXXX' <<<"$tags"; then
    echo "hls id3 check failed: segment $name written during the spot carries a WXXX frame:"; echo "$tags"; exit 1
  fi
  checked=$((checked + 1))
done
if [ "$checked" -lt 1 ]; then echo "hls id3 check failed: no whole segment was written during the spot"; exit 1; fi
echo "hls id3 check passed"

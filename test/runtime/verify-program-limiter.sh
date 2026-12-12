#!/usr/bin/env bash
# gaulatti/palazzo#92 on a real Liquidsoap and Icecast, no production credentials: a +3 dBFS test signal through
# the program bus comes out at or below -1 dBTP (the true peak of the Icecast output, measured by ffmpeg's
# ebur128 true-peak meter), and the limiter's gain reduction is exported on /metrics while it works.
# The signal is an instant (float WAV at +3 dBFS, 2 kHz), so it passes the program bus after main_volume and the
# limiter, as every deck does. Output is MP3 at the station bitrate, so the measured peak includes its overshoot.
# Usage: test/runtime/verify-program-limiter.sh [image]   (default palazzo:ci)
set -euo pipefail
station_image="${1:-palazzo:ci}"
c="palazzo-limiter-${RANDOM}-${RANDOM}"
cleanup() { docker rm --force "$c" >/dev/null 2>&1 || true; }
trap cleanup EXIT
fail() { echo "FAIL: $1"; exit 1; }

docker run --rm --detach --name "$c" \
  --publish 127.0.0.1::3100 \
  --env PALAZZO_PORT=3100 --env PALAZZO_INSTANCE_ID=palazzo-limiter --env PROGRAM_ID=program-ci \
  --env ICECAST_PORT=8000 --env ICECAST_SOURCE_PASSWORD=ci-password \
  --env PALAZZO_MEDIA_ALLOW_PRIVATE=true --env NODE_ENV=test \
  "$station_image" >/dev/null
api="http://$(docker port "$c" 3100/tcp)"
state() { curl --fail --silent "$api"/v1/programs/program-ci/playback/state; }
for attempt in $(seq 1 60); do
  if state 2>/dev/null | jq --exit-status '.liquidsoap.connected == true and .icecast.connected == true' >/dev/null; then break; fi
  sleep 1
done
state | jq --exit-status '.liquidsoap.connected == true and .icecast.connected == true' >/dev/null
docker cp "$(dirname "$0")/live-recorder.cjs" "$c":/tmp/live-recorder.cjs >/dev/null

# The hot signal: 2 kHz at +3 dBFS (amplitude 10^(3/20) = 1.4125) in float, so it is not clipped on the way in.
docker exec "$c" ffmpeg -hide_banner -loglevel error -y -f lavfi -i "sine=frequency=2000:sample_rate=44100" \
  -af "volume=1.4125" -t 4 -c:a pcm_f32le /tmp/hot.wav
# The filler (6 kHz, quiet) keeps the station running between items.
docker exec "$c" ffmpeg -hide_banner -loglevel error -y -f lavfi -i "sine=frequency=6000:sample_rate=44100" -t 2 /tmp/filler.wav
docker exec --detach "$c" node -e \
  'const fs=require("node:fs");require("node:http").createServer((q,r)=>{const n=new URL(q.url,"http://x").pathname.slice(1);const f="/tmp/"+n;if(!/^[a-z]+\.wav$/.test(n)||!fs.existsSync(f)){r.statusCode=404;return r.end()}r.setHeader("Content-Type","audio/wav");r.setHeader("Content-Length",fs.statSync(f).size);fs.createReadStream(f).pipe(r)}).listen(3200,"127.0.0.1")'
sleep 1
FILLER_SHA=$(docker exec "$c" sha256sum /tmp/filler.wav | cut -d ' ' -f 1)
jq --null-input --arg checksum "$FILLER_SHA" \
  '{commandId:"l-prepare",mode:"ordered",assets:[{id:"l-filler",sha256:$checksum,downloadUrl:"http://127.0.0.1:3200/filler.wav"}]}' \
  | curl --fail --silent --header 'Idempotency-Key: l-prepare' --header 'Content-Type: application/json' \
    --request PUT --data-binary @- "$api"/v1/programs/program-ci/fillers/l-v1 >/dev/null
curl --fail --silent --header 'Idempotency-Key: l-start' --header 'X-Command-Sequence: 1' --header 'X-Filler-Version: l-v1' \
  --request POST "$api"/v1/programs/program-ci/automation/start >/dev/null
sleep 4

# Records the Icecast output for $1 seconds into /tmp/$2.wav, from the live point (live-recorder.cjs, #72).
record() { docker exec --detach "$c" sh -c "node /tmp/live-recorder.cjs $1 /tmp/$2.wav 2>/dev/null"; }
# True peak (dBTP) of /tmp/$1.wav, from the ebur128 true-peak summary.
true_peak() {
  docker exec "$c" ffmpeg -hide_banner -nostats -i "/tmp/$1.wav" -af ebur128=peak=true -f null - 2>&1 \
    | awk '/True peak:/ { t = 1 } t && /Peak:/ { print $2; exit }'
}

record 10 hot
sleep 2
curl --fail --silent --header "Idempotency-Key: l-$RANDOM" --header 'Content-Type: application/json' --request POST \
  --data "{\"programId\":\"program-ci\",\"playbackId\":\"l-$RANDOM\",\"url\":\"http://127.0.0.1:3200/hot.wav\"}" \
  "$api"/v1/programs/program-ci/playback/instant | jq --exit-status '.ok == true' >/dev/null
# The gauge is read while the hot signal is on the program bus.
sleep 2
gain_reduction=$(curl --fail --silent "$api"/metrics | sed -n 's/^palazzo_program_limiter_gain_reduction_db \(.*\)$/\1/p')
sleep 8

peak_dbtp=$(true_peak hot)
[ -n "$peak_dbtp" ] || fail "no true peak measured from the Icecast output"
echo "limiter  +3 dBFS instant  ->  true peak ${peak_dbtp} dBTP  (gain reduction ${gain_reduction:-unset} dB)"
awk -v p="$peak_dbtp" 'BEGIN { exit !(p <= -1) }' || fail "true peak ${peak_dbtp} dBTP is above the -1 dBTP ceiling"
awk -v g="${gain_reduction:-0}" 'BEGIN { exit !(g > 0) }' || fail "the limiter gain reduction gauge stayed at 0 while the +3 dBFS signal played"
echo "PASS: a +3 dBFS signal on the program bus measures ${peak_dbtp} dBTP, and the gauge reads ${gain_reduction} dB"

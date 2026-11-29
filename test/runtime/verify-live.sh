#!/usr/bin/env bash
# gaulatti/palazzo#73: a real publisher into a real station. The live input is on air quickly, a second publisher is
# refused, and a disconnect takes it off air. Disposable; no production credentials.
set -euo pipefail
station_image="${1:-palazzo:ci}"
live_container="palazzo-live-${RANDOM}-${RANDOM}"
cleanup() {
  docker rm --force "$live_container" >/dev/null 2>&1 || true
}
trap cleanup EXIT

docker run --rm --detach --name "$live_container" \
  --publish 127.0.0.1::3100 \
  --env PALAZZO_PORT=3100 \
  --env PALAZZO_INSTANCE_ID=palazzo-ci \
  --env PROGRAM_ID=program-ci \
  --env ICECAST_PORT=8000 \
  --env ICECAST_SOURCE_PASSWORD=ci-password \
  --env NODE_ENV=test \
  --env RTMP_URL=rtmp://0.0.0.0:1935/live/contribution \
  "$station_image" >/dev/null
station_api="http://$(docker port "$live_container" 3100/tcp)"

state() { curl --fail --silent "$station_api"/v1/programs/program-ci/playback/state; }
now_ms() { node -e 'process.stdout.write(String(Date.now()))'; }
fail() { echo "live check failed: $1"; docker logs "$live_container" 2>&1 | tail -40; exit 1; }
# Waits up to $2 seconds for live.onAir to read $1.
await_on_air() {
  local deadline=$(($(now_ms) + $2 * 1000))
  while [ "$(now_ms)" -lt "$deadline" ]; do
    if [ "$(state | jq -r '.live.onAir')" = "$1" ]; then return 0; fi
    sleep 0.1
  done
  return 1
}
publish() {
  docker exec "$live_container" ffmpeg -hide_banner -loglevel error -re \
    -f lavfi -i sine=frequency=440:sample_rate=48000 -ac 1 -c:a aac -t "$1" \
    -f flv rtmp://127.0.0.1:1935/live/contribution
}

for attempt in $(seq 1 30); do
  if state 2>/dev/null | jq --exit-status '.liquidsoap.connected == true and .icecast.connected == true' >/dev/null; then break; fi
  sleep 1
done
test "$(state | jq -r '.live.onAir')" = false || fail 'on air with no publisher'

for cycle in 1 2; do
  started=$(now_ms)
  publish 8 &
  publisher=$!
  # Under 2 s on an idle machine; 4 s allows for a loaded runner and is still under the 5 s an unbounded probe takes.
  await_on_air true 4 || fail "cycle $cycle: not on air within 4 s of the publisher starting"
  echo "live check: cycle $cycle on air after $(($(now_ms) - started)) ms"
  if publish 2 >/dev/null 2>&1; then fail 'a second publisher was accepted'; fi
  test "$(state | jq -r '.live.onAir')" = true || fail 'the second publisher took the first one off air'
  wait "$publisher" || fail 'the publisher was cut off'
  await_on_air false 3 || fail "cycle $cycle: still on air 3 s after the publisher left"
  # The input opens its listener again after its poll delay.
  sleep 3
done
echo 'live check passed'

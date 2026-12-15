#!/usr/bin/env bash
# gaulatti/palazzo#94-1: a connected listener survives a Liquidsoap child restart. A listener on /stream is moved by
# Icecast to /fallback (fallback-override 1) when Liquidsoap is killed, keeps hearing the 30 s station loop with output
# rms > 0.01 for the whole time it is on /fallback, and is moved back to /stream once Liquidsoap and its live source
# return, on the same connection. Disposable; no production credentials. Promotion check only: no CI workflow invokes it.
set -euo pipefail
station_image="${1:-palazzo:ci}"
station_container="palazzo-fallback-${RANDOM}-${RANDOM}"
station_work=$(mktemp -d)
settle_seconds=2
live_window_seconds=10
# rms > 0.01 is 20 * log10(0.01) = -40 dB.
gate_db=-40
# About half a second of 128 kbps MP3: the fallback window must carry at least this much audio to be measured.
min_window_bytes=8192

cleanup() {
  local status=$?
  # On a failed run, print the station's own logs before the container is removed, so the log shows the cause.
  if [ "$status" -ne 0 ]; then
    echo "fallback check failed with status $status; station logs follow:"
    docker logs "$station_container" 2>&1 | tail -80 || true
  fi
  docker rm --force "$station_container" >/dev/null 2>&1 || true
  rm -rf "$station_work"
}
trap cleanup EXIT

docker run --detach --name "$station_container" \
  --publish 127.0.0.1::3100 \
  --env PALAZZO_PORT=3100 \
  --env PALAZZO_INSTANCE_ID=palazzo-ci \
  --env PROGRAM_ID=program-ci \
  --env ICECAST_PORT=8000 \
  --env ICECAST_SOURCE_PASSWORD=ci-password \
  --env NODE_ENV=test \
  "$station_image" >/dev/null
station_api="http://$(docker port "$station_container" 3100/tcp)"

state() { curl --fail --silent "$station_api"/v1/programs/program-ci/playback/state; }

# Waits up to $1 seconds for the jq filter $2 to hold on the playback state.
await_state() {
  local what="$1" limit="$2" filter="$3"
  for attempt in $(seq 1 "$limit"); do
    if state | jq --exit-status "$filter" >/dev/null 2>&1; then
      return 0
    fi
    sleep 1
  done
  echo "fallback check failed: $what"
  state | jq '{liquidsoap, icecast}' || true
  return 1
}

# Icecast mount state, polled inside the station every 100 ms. Each change in the listener counts is appended to
# /tmp/transitions.log as: epoch-ms fallbackListeners streamListeners listenerBytes, where listenerBytes is the size of
# the file the listener writes. Polling inside the station keeps the transition times free of docker exec latency.
docker exec --detach "$station_container" node -e '
  const fs = require("node:fs");
  const listenersOn = async () => {
    const text = await (await fetch("http://127.0.0.1:8000/status-json.xsl")).text();
    const source = JSON.parse(text).icestats.source;
    const sources = Array.isArray(source) ? source : source ? [source] : [];
    const count = (mount) => {
      const entry = sources.find((item) => item.listenurl.endsWith(mount));
      return entry ? entry.listeners : 0;
    };
    return [count("/fallback"), count("/stream")];
  };
  let last = "";
  setInterval(async () => {
    try {
      const now = (await listenersOn()).join(" ");
      if (now === last) return;
      last = now;
      const bytes = fs.existsSync("/tmp/listener.mp3") ? fs.statSync("/tmp/listener.mp3").size : 0;
      fs.appendFileSync("/tmp/transitions.log", Date.now() + " " + now + " " + bytes + "\n");
    } catch {}
  }, 100);
'

# The first transition line the awk program $1 prints, waited for up to $2 seconds. The program runs inside the station.
await_transition() {
  local program="$1" limit="$2" line
  for attempt in $(seq 1 "$limit"); do
    line=$(docker exec "$station_container" awk "$program" /tmp/transitions.log 2>/dev/null || true)
    if [ -n "$line" ]; then
      printf '%s\n' "$line"
      return 0
    fi
    sleep 1
  done
  echo "fallback check failed: no transition within ${limit}s: $program"
  return 1
}

# Output rms of a file inside the station, through ffmpeg's astats overall level.
assert_audible() {
  local db
  db=$(docker exec "$station_container" sh -c \
    "ffmpeg -hide_banner -nostats -i '$1' -af astats -f null - 2>&1 | awk '/RMS level dB/ {level = \$NF} END {print level}'")
  echo "$2 window $1 overall RMS level: ${db} dB"
  if [ -z "$db" ] || [ "$db" = "-inf" ] || ! awk -v db="$db" -v gate="$gate_db" 'BEGIN { exit !(db > gate) }'; then
    echo "fallback check failed: $2 window is not audible above rms 0.01 (${db} dB)"
    return 1
  fi
}
listener_bytes() {
  docker exec "$station_container" stat -c %s /tmp/listener.mp3
}

await_state 'the station is on air with Icecast connected' 60 \
  '.liquidsoap.running == true and .liquidsoap.connected == true and .icecast.connected == true'

# The listener: one HTTP connection to /stream that stays open and writes every byte it receives to a file.
docker exec --detach "$station_container" node -e '
  const fs = require("node:fs");
  const out = fs.createWriteStream("/tmp/listener.mp3");
  fetch("http://127.0.0.1:8000/stream")
    .then(async (response) => {
      if (!response.ok) throw new Error("listener status " + response.status);
      for await (const chunk of response.body) out.write(chunk);
    })
    .catch((error) => { console.error(error.message); process.exit(1); });
'
await_transition '$3 == 1 { print; exit }' 30 >/dev/null
sleep "$settle_seconds"
test "$(listener_bytes)" -gt 0

# Interrupt the Liquidsoap child (the process named liquidsoap), not the Icecast or the fallback feeder.
killed=$(docker exec "$station_container" node -e '
  const fs = require("node:fs");
  let killed = 0;
  for (const entry of fs.readdirSync("/proc")) {
    if (!/^\d+$/.test(entry)) continue;
    try {
      if (fs.readFileSync("/proc/" + entry + "/comm", "utf8").trim() === "liquidsoap") {
        process.kill(Number(entry), "SIGKILL");
        killed += 1;
      }
    } catch {}
  }
  process.stdout.write(String(killed));
')
test "$killed" -ge 1
echo "killed $killed liquidsoap process(es)"

# The listener moves to /fallback, then back to /stream once Palazzo has restarted Liquidsoap. The window is the time the
# listener spends on /fallback, and its audio must be above rms 0.01 throughout.
on_fallback=$(await_transition '$2 == 1 { print; exit }' 20)
back_on_stream=$(await_transition '$2 == 1 { seen = 1; next } seen && $2 == 0 && $3 == 1 { print; exit }' 90)
read -r on_ts _ _ window_start <<<"$on_fallback"
read -r back_ts _ _ window_end <<<"$back_on_stream"
window_bytes=$((window_end - window_start))
echo "listener on /fallback for $((back_ts - on_ts)) ms, $window_bytes bytes"
test "$window_bytes" -ge "$min_window_bytes"
docker exec "$station_container" sh -c \
  "tail -c +$((window_start + 1)) /tmp/listener.mp3 | head -c $window_bytes > /tmp/fallback-window.mp3"
assert_audible /tmp/fallback-window.mp3 fallback

# Liquidsoap is restarted by Palazzo. Once it is back, a live source feeds its harbor (user source, the source
# password) so the station carries live audio again, on the same listener, which is back on /stream.
await_state 'Liquidsoap and Icecast are back' 90 \
  '.liquidsoap.running == true and .liquidsoap.connected == true and .icecast.connected == true'
docker exec --detach "$station_container" ffmpeg -hide_banner -loglevel error -re \
  -f lavfi -i sine=frequency=1000:sample_rate=44100 -t 90 -ac 2 -ar 44100 -c:a libmp3lame -b:a 128k \
  -content_type audio/mpeg -f mp3 icecast://source:ci-password@127.0.0.1:8005/live
# The harbor takes about 10 s to reach the output, so the window starts once the station's own output level reads live audio.
await_state 'live audio reaches the station output' 60 '.levels.output.rms > 0.01'
sleep "$settle_seconds"
live_start=$(listener_bytes)
sleep "$live_window_seconds"
live_end=$(listener_bytes)
test "$live_end" -gt "$live_start"
test "$(docker exec "$station_container" tail -1 /tmp/transitions.log | awk '{print $2}')" = 0
docker exec "$station_container" sh -c \
  "tail -c +$((live_start + 1)) /tmp/listener.mp3 | head -c $((live_end - live_start)) > /tmp/live-window.mp3"
assert_audible /tmp/live-window.mp3 live

echo "listener kept one connection: /fallback while Liquidsoap was down, /stream with live audio after it returned"

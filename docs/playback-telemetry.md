# Playback telemetry

Palazzo exposes Liquidsoap's observed playback state. It does not infer a
start or end from REST command success, queue length, URL, or estimated
duration.

## Identity and ordering

- `PALAZZO_INSTANCE_ID` is the stable logical instance name. Set it explicitly
  in every deployed environment.
- `bootId` is generated whenever the Palazzo process starts.
- `sequence` increases monotonically. Palazzo reserves a durable billion-value
  range before a boot emits telemetry, so a restarted process begins above the
  previous boot's possible range.
- Program-scoped song and instant commands carry authoritative playback IDs,
  which Palazzo attaches to Liquidsoap request metadata.
- An SSE ID is `<bootId>:<sequence>`.

Consumers should fetch `GET /v1/programs/:programId/playback/state`, open
`GET /v1/programs/:programId/playback/events`, and
persist the latest SSE ID. Every connection begins with a versioned `snapshot`
event. Reconnect with `Last-Event-ID`; Palazzo replays missed events when the ID
is still in the 512-event window and otherwise sends the current snapshot. A
changed `bootId` or a sequence gap means the consumer must replace inferred
state with the snapshot before processing new transitions. The sequence cursor
defaults to `/var/lib/palazzo/fillers/playback-event-sequence.json`; startup
fails closed when the durable cursor cannot be read or reserved.

Authoritative program events are `playout.queued`, `preflight.ready`,
`preflight.failed`, `playout.started`, `playout.transitioned`,
`playout.stopped`, `playout.skipped`, and `playout.fallback`. Start, stop, skip,
and transition timestamps come from Liquidsoap lifecycle evidence. Command
acceptance alone never fabricates an audible start.

## Live input on the air

`live.onAir` in the playback state is `true` while the live RTMP input
(`RTMP_URL`) is delivering audio, and always `false` on a station with no
`RTMP_URL` (gaulatti/palazzo#48). `status` stays `idle` during a live show
because `status` reports songs only, so a consumer that acts on `idle`, such as
Alcantara's rotation watchdog (gaulatti/alcantara#230), checks `live.onAir`
first. It comes from Liquidsoap's own readiness of the raw input
(`source.is_ready(live_input)`), the same signal that holds the filler off.

The input is an RTMP listener (`input.ffmpeg`, `format="live_flv"`, on its own
clock, with the default 5 s `max_buffer`). FFmpeg reads at most
`LIVE_PROBE_MICROSECONDS` (0.5 s, `src/stream/liquidsoap-script.ts`) to identify
the stream before the input is ready (gaulatti/palazzo#73). Its default waits
about 5 s on a live FLV stream, which was nearly all of the delay from a
publisher connecting to `live.onAir`. After a publisher leaves, the listener
opens again within the input's 2 s poll delay, and a connection before then is
refused. `test/runtime/verify-live.sh` checks on the real image that a publisher
is on air quickly, a second one is refused and a disconnect takes it off air.

### Publisher contract

**Audio must arrive within 0.5 s of connecting**, from the first packets. The
station's publisher is the contribution worker, which sends AAC 48 kHz mono and
nothing else. A publisher with no usable audio in that time (video only, or audio
starting later) cannot be identified within the probe and is **refused**: its
connection is closed (it sees a reset), it never goes on air, and until 30 s after its last
attempt the playback state reads

```json
"live": { "onAir": false, "rejected": "no-audio" }
```

so a desk can say "live input rejected: no usable audio". `live.changed` carries the
same `live` object, `rejected` is absent otherwise, an accepted publisher clears
it at once, and `palazzo_live_input_rejected_total` counts refusals. Retrying
does not help such a publisher: it has to send its audio from the start.
Closing the connection takes a full garbage collection in Liquidsoap, which
2.4.5 needs because it leaves a connection it could not decode open.

Measured on a local station (2026-11-28, AAC 48 kHz mono over FLV, five
connects each):

| | default probe | 0.5 s probe |
|---|---|---|
| connect → `live.onAir` | 5.12 to 5.31 s | 0.54 to 0.65 s |
| connect → first audio on Icecast | 5.22 to 5.53 s | 0.76 to 0.94 s |
| publisher ends → `live.onAir` false | 0.05 to 0.14 s | 0.04 to 0.09 s |

The delay from the pusher's audio to Palazzo's output is the same with both, so
the longer probe was not a jitter cushion. Over 10 minutes with 50 ms ± 100 ms
delay and 2 % loss on the live input alone (netem on loopback), both stalled
alike: 1534 and 1548 stalls over 150 ms, 363 and 364 s in total, longest 1.4 s
each, and neither disconnected; connect to ready was 6.6 s and 1.9 s. A smaller
`max_buffer` did not change the start and was left at its default.

Live input changes also arrive as events, so a client never has to wait for a
snapshot (gaulatti/palazzo#70):

- `live.changed` with `{ "onAir": true | false }` is emitted at the poll that
  sees each transition, within about 100 ms of the change. A reading that
  repeats the last one emits nothing. An instance that starts with live input
  already on air emits `{ "onAir": true }` at its first poll.
- `heartbeat` carries `liveOnAir` with the current reading, every ten seconds.

The snapshot's `live.onAir` is unchanged. Both additions are new; existing
events and fields keep their shape, and a consumer that does not know
`live.changed` ignores it.

## Capabilities

`capabilities` in the playback state lists what this Palazzo supports beyond
the base contract. A client relies on a capability only when it is listed.
Today the list is `["next.bumper"]`: a spot announced with the next song
(gaulatti/palazzo#50, see [program-playout.md](program-playout.md)).

## Why a track ended

Every song's end carries the reason it actually ended, bound to that playback
(gaulatti/palazzo#41). `playout.skipped {reason: "replacement"}` means a song
command cut it; `playout.stopped {reason: "operator"}` means a stop or a program
clear cut it; `playout.stopped {reason: "natural_end"}` means it ended by itself.
The event shapes are unchanged.

Before a song command, a stop or a clear cuts what is on air, Palazzo sends
`palazzo.mark_ending replacement|operator`. Liquidsoap then journals a
`track_skipped` event with that reason for the song each deck has on air at
that instant, so a song that started within the last telemetry poll is covered
too. A command that fails afterwards sends `palazzo.mark_ending cancel`, which
withdraws the reasons for the songs still on air. Palazzo holds one reason per
playback request id until that playback's `track_ended` reads it; a song with no
reason ended by itself. At most 64 reasons are held for ends not yet read, the
oldest dropped first.

This replaces a single 30-second slot that any end could consume. With it, a
natural end after a command to an idle station read `replacement` or
`operator`, and the second of two quick cuts, or one deck of an overlap, read
`natural_end`.

## A journalled end is final (gaulatti/palazzo#51)

The playback state never names a track whose `track_ended` the journal recorded.
Liquidsoap clears its playing song in the deck's asynchronous end hook, so a
snapshot taken just after an end can still report that song as playing. Such a
snapshot is read as not playing for `track`, `status` and the position. A track
set by a later journalled start, such as the next song under an overlap, stays
as it is.

Palazzo remembers the last 16 ended playback ids (`ENDED_TRACK_LIMIT`). A new
start of the same id clears it. Before this, on 2026-11-21 at 00:28Z, a state
read right after an end still named the ended song, and Alcantara's engine
adopted it (its half is fixed in gaulatti/alcantara 31df9d6).

## Cue points and position

For a song played with a cue-in and cue-out (see
[program playout](program-playout.md#song-segue-and-loudness)), Liquidsoap
plays only the cut audio. `track.started` is emitted when that audio starts, at
the cue-in, and `track.ended` when it ends, at the cue-out. Each play still
produces exactly one start and one end, so consumers that count plays from
`track.ended` (Alcantara's as-run log) count the same plays as before.

`positionSeconds` is relative to the file, not to the cut. Liquidsoap's
elapsed time starts at 0 at the cue-in, so Palazzo adds the song's cue-in
(0 when the song had none). Palazzo remembers the cue-in for its 64 most recent
song requests. `remainingSeconds` is the time left before the cue-out.

## Cadence and bounded state

Liquidsoap keeps its most recent 128 lifecycle events. Palazzo keeps its most
recent 512 outward events. Song, instant, and combined-output RMS/peak are
sampled through 100 ms engine windows and published at no more than 10 Hz.
`TELEMETRY_LEVEL_HZ` can lower the rate to 1–10 Hz. Position/status publishes at 1 Hz
and heartbeat at approximately 10 seconds. Track metadata is never used as a
Prometheus label.

## Failure semantics

A Telnet disconnect sets `liquidsoap.connected` to `false` and records
`staleSince`. Palazzo retains the last-known track and measurements because a
transport failure is not evidence that audio ended. Palazzo restarts a failed
Liquidsoap child with capped exponential backoff. After reconnect, a fresh
snapshot and the engine journal reconcile lifecycle state. A lower engine
sequence is treated as a restart without fabricating a track-end event.

Each Telnet connection owns its response buffer and transport callbacks. After
a timeout creates a replacement, delayed data, close, error or write callbacks
from the old socket cannot complete or reject the replacement's command. A
successful recovery still counts one Telnet reconnect attempt; ignored stale
callbacks do not trigger another reconnect or change the retry limits.

Each TCP connection attempt has the same `commandTimeoutMs` deadline as a
command response (2 seconds by default). A stalled handshake closes its socket
and consumes one of the existing bounded reconnect attempts. Exhaustion rejects
the command and releases the serialized queue so a subsequent command can
recover. Successful connections clear the handshake timer; established sockets
retain their existing response timeout and reconnect metric.

Telnet response text is decoded incrementally as UTF-8 before line framing, so
artist names and other metadata survive a character split across TCP chunks.
Closing or replacing a connection discards its partial character along with its
response buffer; bytes from different connections are never combined.

Useful metrics:

- `palazzo_build_info{service="palazzo",version="..."}`
- `palazzo_process_*` and `palazzo_nodejs_*` runtime/process families
- `palazzo_telemetry_connected`
- `palazzo_telemetry_sample_age_seconds`
- `palazzo_program_limiter_gain_reduction_db` (gauge, no labels): how far the
  program bus limiter is pulling the output down right now, in dB (gaulatti/palazzo#92).
  It is the level drop across the limiter from the 0.1 s peak meters before and
  after it, so 0 when the limiter is idle. A value that stays high for long
  stretches means the programme is over the ceiling most of the time.
- `palazzo_telemetry_poll_failures_total`
- `palazzo_telnet_reconnects_total`
- `palazzo_liquidsoap_restarts_total`
- `palazzo_track_lifecycle_total{event="started|ended"}`
- `palazzo_media_preflight_total{result,reason}`
- `palazzo_media_preflight_skipped_total{reason="unknown_kind"}`: preflight
  assets of a kind Palazzo does not know, skipped without probing; exposed from 0.
- `palazzo_next_requests_total{result="queued|duplicate|not_ready|invalid|no_current_song"}`:
  next-song announcements by outcome; all series exposed from 0.
- `palazzo_next_withdrawn_total{reason="replaced|withdrawn|flushed|not_ready"}`:
  announced songs dropped before they started; one per `playout.next_withdrawn`.
- `palazzo_song_change_gap_seconds{handoff="announced|bumper|command"}` (histogram,
  buckets 0, 0.25, 0.5, 1, 1.5, 2, 3, 5, 8, 10, 15, 30 s): the silence at each
  song change (gaulatti/palazzo#49), from a song's `track_ended` to the next
  song's `track_started`, both on Liquidsoap's clock. `handoff` says how the
  next song came:
  - `announced`: the song accepted through `PUT /playback/next`, started from
    its deck;
  - `bumper`: the announced song, started after the spot announced with it
    (gaulatti/palazzo#50);
  - `command`: a song command after the end.

  A spot on air is not silence. The time an instant is on air between the end
  and the next start comes from Liquidsoap's `instant_started` and
  `instant_ended` journal entries (see below) and is subtracted, so one number
  means silence. Since gaulatti/palazzo#53 it is subtracted only when a
  snapshot taken while the instant was on air measured the instants bus above
  -50 dBFS (`AUDIBLE_INSTANT_LEVEL`, rms or peak). A spot that is journalled as
  played but silent on the bus counts as the silence it is. An instant Liquidsoap does not journal is still counted as
  silence: until the script journals instants (gaulatti/palazzo#50), a change
  with a spot includes the spot. A song command or a stop drops any
  announcement, so a commanded song is labelled `command` even when it carries
  an announced playback id.
  An announced song that starts under the end of the previous one is a change
  with no gap, counted as 0 at that end. A start more than 30 s after the end
  is not a song change (the filler took the air, or the rotation stopped), so
  it is not counted. The 1.5 s bucket is the audible-silence line of #49:
  `sum(rate(palazzo_song_change_gap_seconds_count[1h])) -
  sum(rate(palazzo_song_change_gap_seconds_bucket{le="1.5"}[1h]))` is the rate
  of changes with an audible gap.
- `palazzo_next_bumper_total{result="played|dropped_unresolved|dropped_late|dropped_failed"}`:
  spots announced with the next song (gaulatti/palazzo#50, see
  [program-playout.md](program-playout.md)) by what became of them. Every
  series is exposed from 0. A song changed after an announced spot is labelled
  `handoff="bumper"` in `palazzo_song_change_gap_seconds`, with the spot's time
  subtracted.
- `palazzo_duplicate_track_marks_total{result="played|ended"}`: track ends a
  song deck ignored as a duplicate track mark (gaulatti/palazzo#75), by what
  Liquidsoap's check 1 s after the mark found (journal `duplicate_mark`,
  `reason`). `played`: the deck still holds the song, its time runs and it
  sounds. `ended`: it did not, and the song was ended as a real end, with its
  own `track_ended`. Every series is exposed from 0; any other reason is
  ignored. A rise in `ended` is a song that would otherwise have been silent
  while reported playing (production 2026-11-28, see
  [program-playout.md](program-playout.md)).
- `palazzo_silent_song_starts_total`: songs Liquidsoap ended because their deck
  was still under -60 dBFS (relative to the song volume) 1 s after the song
  started (journal `start_check`, reason `silent`; any other reason is ignored).
  The song gets its own `track_ended`. Exposed from 0. A rise is a song that
  would otherwise have played silent while reported playing (production
  2026-11-28, see [program-playout.md](program-playout.md)).
- `palazzo_song_command_prepare_total{result="ready|fallback|failed"}`: how each
  song command's preparation ended (gaulatti/palazzo#66, see
  [program-playout.md](program-playout.md#a-song-command-prepares-its-song-gaulattipalazzo66)):
  `ready` (the song was resolved before the cut), `fallback` (not ready within
  the 3 s limit, cut anyway) or `failed` (not resolvable, cut at once). Every
  series is exposed from 0; a rising `fallback` share means commanded songs are
  slow to fetch.
- `palazzo_song_trimmed_seconds{edge="head|tail"}` (histogram, buckets 0.5, 1,
  2, 3, 5, 8, 10 s): the seconds a song's cue points trim from each edge, one
  observation per applied edge (gaulatti/palazzo#53). The tail is measured
  against the announcement's probed file length, else the payload duration,
  and is not observed when neither is known.
- `palazzo_song_cue_ignored_total{edge="head|tail",reason="bound"}`: cue edges
  that were not applied because they would trim more than 10 s. That edge
  plays untrimmed.
- `palazzo_song_change_last_gap_seconds`: the gap at the most recent song
  change. It is absent until the first change after a restart.

Journal entries `instant_started` and `instant_ended` are relayed on SSE as
`instant.started` and `instant.ended` with `{ playbackId, programId,
liquidsoapSequence }` and no URL. A journal entry of a type this Palazzo does
not know is ignored; it never ends the song on air.
- `palazzo_song_request_failures_total{reason="timeout|other"}`: song
  requests Liquidsoap could not resolve. `timeout` means the resolution took
  `SONG_REQUEST_TIMEOUT_MS` (see docs/program-playout.md); `other` is any
  earlier resolution failure. Both series are always exposed, starting at 0.
  Each increment matches one `playout.request_failed` event, taken from the
  Liquidsoap journal and deduplicated by its engine sequence.
- `palazzo_playout_transitions_total{event}`
- `palazzo_song_analysis_dropped_total{group="segue|loudness",result="invalid"}`:
  invalid analysis groups dropped from song commands. Both series are always
  exposed, starting at 0.
- `palazzo_sse_subscribers`
- `palazzo_sse_event_buffer_events` and replay-drop counters
- normalized-route HTTP request and duration counters
- `palazzo_dependency_operations_total{dependency="liquidsoap",operation,result}`
- `palazzo_dependency_retries_total{dependency="liquidsoap",operation}`

Alert on a disconnected bridge or growing sample age. Do not alert on a
last-known active track alone while the bridge is stale.

`operation="startup_hold"` counts playback commands that arrived while the
engine was still starting: `success` waited until it was ready and went on,
`failure` was refused with 503 and never run (it was not ready within 5 s of
the command's arrival, or it exited).

The dependency labels are closed enums. They distinguish successful telemetry
polls, transport failures, parse failures, unexpected process exits, Telnet
connection retries, and child-process restart attempts without carrying error
messages. Palazzo currently spawns Liquidsoap directly and makes no Docker API
calls, so it deliberately exposes no fabricated Docker dependency metric.

## Security boundary

Liquidsoap Telnet has no authentication and binds only to `127.0.0.1` inside
the container. The API and SSE mappings bind to host loopback in Compose and
deployment. `GET /metrics` is available only on that private interface. The
central `gaulatti/prometheus` deployment must join `broadcast-control` and
scrape `http://palazzo:3100/metrics`; central scrape,
dashboard, and alert configuration remain outside this repository.

Metric labels are limited to normalized HTTP method/route/status, fixed
playback event/replay types, fixed dependency operation/result values,
prom-client runtime buckets/kinds/version components, and bounded service/build
identity. Program IDs, instance IDs, playback request IDs, media metadata,
URLs, credentials, and free-form errors never appear in exposition. SSE event
payloads and snapshot events also remove URL-, token-, password-, credential-,
and credential-shaped fields. The private REST state remains the
authoritative debugging surface for current engine metadata.
The prom-client active-handle, active-request, and active-resource type
families are excluded because library-defined async-resource names do not
satisfy that closed-label contract; the remaining Node/process baseline is
retained.

## Runtime compatibility

The container pins the official Liquidsoap 2.4.5 multi-architecture image and
Node 22.22.0 image by immutable digest. Before changing either digest:

1. Run `npm test` and `npm run typecheck`.
2. Generate the script and validate it with the target Liquidsoap
   `liquidsoap --check` command.
3. Build the image for both `linux/amd64` and `linux/arm64`.
4. Play a known finite track and verify request ID, metadata, start, position,
   non-zero levels, end, idle state, SSE replay, and a private metrics
   scrape that parses as Prometheus text.
5. Interrupt the command connection while a track plays and verify Palazzo
   marks telemetry stale without emitting a false `track.ended` event.

The unscoped root playback routes were retired and return a normal 404; the
program-scoped routes are the only playback control and telemetry surface.

## Public now-playing (gaulatti/palazzo#106)

Two root routes are public through nginx: `GET /now-playing.json` and
`GET /now-playing/events` (SSE). Both serve one program,
`PALAZZO_PUBLIC_PROGRAM_ID`, or this instance's `PROGRAM_ID` when unset; any
other program is a 404. The document has the same keys for every `kind`, with
nulls where a key does not apply:

- `song`: `playbackId`, `title`, `artist`, `album`, `coverUrl`, `startedAt`;
- `live`: the live input is on air, every other key null;
- `idle`: nothing on air, every other key null.

It never carries `url`, the signed media URL, or any internal ID but
`playbackId`. The JSON answers `Access-Control-Allow-Origin: *` and
`Cache-Control: no-store`. The SSE stream emits `now-playing` on connect and
on each change, and a `keep-alive` event every 15 s. Everything else under
`/v1/…` stays private.

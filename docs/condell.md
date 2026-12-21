# condell v1 render role (radio)

Palazzo serves the `condell.v1.StreamControl` gRPC service pinned in gaulatti/condell#1 as a **render** service whose
source is this instance's radio automation (gaulatti/palazzo#108). A controller (Alcántara, a fork of it, or the
`condell` CLI) sends an order; Palazzo renders the station to the order's outputs for as long as the order's lease is
renewed. The automation API (songs, instants, fillers, lifecycle under `/v1/programs/:programId`) keeps its own
authentication and is not part of condell.

## Endpoint

| Variable | Default | Meaning |
|---|---|---|
| `CONDELL_GRPC_PORT` | `50051` | HTTP/2 gRPC port of `StreamControl` |
| `CONDELL_GRPC_HOST` | `0.0.0.0` | listen address |
| `CONDELL_TLS_CERT_FILE`, `CONDELL_TLS_KEY_FILE` | unset | set both to enable control actions over TLS; plaintext serves only Capabilities |
| `CONDELL_AUTHORIZER_URL` | unset | `https://host[:port]` (or `http://` on a private network) of an Authorizer: Pompeii, or condell's standalone `condell-authorizer`. Unset: every authorized method fails closed with `UNAVAILABLE authorizer-unavailable` |
| `CONDELL_TEAM_ID` | `0` | `team_id` sent with every `Authorize` call (0 is global scope) |
| `CONDELL_OUTPUT_HOSTS` | unset | rule 6: comma-separated host names an order may send to; unset means no restriction |

The listener starts whether or not `PROGRAM_ID` is set; a listener failure is logged and never stops the station.

## Methods

- `Capabilities` (no auth): contract `condell/v1`, roles `[RENDER]`, `max_streams` 1, output schemes `rtmp`, `rtmps`,
  `icecast`.
- `Apply` (`condell:stream:apply`): a render order with `spec.render.radio_automation` (its `ref` is
  required but opaque: an instance runs one automation, so it is not matched against a name), `lease_seconds` 30..3600 and 1..20 outputs. One stream at a time: a second stream id gets
  `RESOURCE_EXHAUSTED capacity`.
- `Get`, `List` (`condell:stream:read`): the caller's own stream; `List{all_holders}` and another holder's `Get` need
  `condell:stream:admin`.
- `Stop` (`condell:stream:stop`): removes the order's outputs and ends the order.

## Outputs

Each order output is added to the running Liquidsoap through its command server (`palazzo.order_outputs`), beside
the embedded outputs, without a script reload:

- `rtmp://` / `rtmps://` target: `output.url` with `%ffmpeg(format="flv")` and AAC (44.1 kHz stereo, 128 kb/s). The
  publish URL is `<url>/<key>`, the way OBS joins a server and a stream key (Copacabana's `radio` app takes the key
  `<streamId>?key=<PAT>`).
- `icecast://host[:port]/mount` target: `output.icecast` (MP3 at `BITRATE`), logging in as the source user with the
  key as its password.

`key_ref` supports provider `aws-secretsmanager`: Palazzo resolves `secret_id` with the runtime IAM role using
AWS CLI `secretsmanager get-secret-value`. The image installs the AWS CLI (`awscli` in the Dockerfile); the runtime role must grant `GetSecretValue` only for
permitted destination secrets. An empty `field` selects the entire SecretString; otherwise it selects a nonempty
string field from its JSON object. Provider failures return a sanitized `UNAVAILABLE` and do not replace outputs.
References are resolved only after authorization and output-host validation. Keys are never put in process arguments.
All control methods require TLS, including orders using references; a plaintext listener serves only Capabilities. When the lease expires or `Stop` comes, only the
order's outputs are removed; the embedded Icecast and HLS outputs are never restarted. With no order (and after every
restart, since no order state is durable) Palazzo behaves exactly as before: embedded Icecast and HLS only.

## Stream identity

While an order is held its `stream_id` names the stream: the filler store directory, the lifecycle and the program
routes answer for it. Each asynchronous filler operation captures its submission identity: switching orders cannot
move its staged files into another stream's store. Filler preparation state and lifecycle command histories,
sequences, transitions and timestamps are isolated by identity; queued lifecycle commands retain their original
identity across awaits. Metrics remain bounded and never label streams. With no order the stream id is `PROGRAM_ID`, which is now optional: without it and without an
order Palazzo still starts and serves `Capabilities`, and every program route answers 404.

## Anti-seizure rules enforced

1. **No permission, no action.** Every authorized method calls `Authorize(token, permission)`; a refused, invalid or
   revoked token gets `UNAUTHENTICATED` or `PERMISSION_DENIED`; an unreachable Authorizer gets
   `UNAVAILABLE authorizer-unavailable`, while outputs already added keep flowing. Decisions are cached at most 30 s,
   keyed by the token's SHA-256 and the permission.
2. **Holder.** The first accepted `Apply` makes the caller's `principal_id` the holder until the lease expires or a
   `Stop`; another principal gets `FAILED_PRECONDITION stream-claimed` unless it holds `condell:stream:takeover`, and a
   takeover is logged as one.
3. **Fencing.** A lower `generation` gets `stale-generation`; the same generation with an identical order is
   idempotent, with a different order `generation-conflict`. Generations retain exact signed int64 precision.
6. **Outputs guard.** An output host outside `CONDELL_OUTPUT_HOSTS` gets `PERMISSION_DENIED`.

Rules 4 and 5 guard publishing, and a render service has no ingest. Rule 7: every decision is logged as
`condell decision principal=… permission=… stream=… generation=… outcome=…`, never with a token, a key or a URL
carrying one. The generated script never logs a target, and Liquidsoap runs at `settings.log.level := 3`; that its
command server then leaves the `palazzo.order_outputs` payload out of its log is checked at promotion (grep the
Liquidsoap and Palazzo logs for the key after an order), not by the unit tests.

## Metrics

`palazzo_condell_requests_total{rpc,result}`, `palazzo_condell_order_active` and `palazzo_condell_order_outputs` on
`/metrics`. No stream id, principal, URL or key is a label.

## Tests

`test/condell-control.test.js` and `test/condell-conformance.test.js` are unit tests with a fake Authorizer, renderer
and clock. The conformance cases are vendored and pinned in `test/fixtures/condell-v1/` (written from the text of
condell#1 while its kit is still to come) and run in CI with the rest of `npm run test:coverage`. Audio through an
RTMP stand-in (ffprobe), listener continuity across lease expiry and `Stop`, and a log grep for keys are promotion
checks, run against a real Liquidsoap and Icecast, never in CI.

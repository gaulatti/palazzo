# Palazzo

Self-hosted internet radio station controller — REST API to push songs, jingles, and live audio into a Liquidsoap/Icecast stream.

Single Docker container: NestJS + Liquidsoap + Icecast2.

## Quick Start

```bash
cp .env.example .env
docker network create broadcast-control 2>/dev/null || true
docker compose up -d
```

API: `http://localhost:3100` — Stream: `http://localhost:8000/stream`

Listener URLs on Cumulus (`palazzo.gaulatti.com`):

- MP3 (128 kbps): `http://palazzo.gaulatti.com/stream`
- AAC-LC (48 kbps): `http://palazzo.gaulatti.com/stream.aac`
- HLS (AAC in MPEG-TS): `http://palazzo.gaulatti.com/hls/stream.m3u8`

## API

Automation clients should use the private program-scoped surface in
[Program-scoped playout](docs/program-playout.md). It provides atomic
song-plus-intro playout, program-scoped instant/mixer/state/event routes,
durable idempotency, and explicit intro lifecycle reporting.

Push a song: `POST /v1/programs/:programId/playback/song` with the
program-scoped body documented in [Program-scoped playout](docs/program-playout.md).

All endpoints at a glance:

| Method | Path                                                    | Description                                               |
| ------ | ------------------------------------------------------- | --------------------------------------------------------- |
| `GET`  | `/metrics`                                              | Private Prometheus telemetry                              |
| `GET`  | `/v1/programs/:programId/automation`                    | Private automation lifecycle state                        |
| `POST` | `/v1/programs/:programId/automation/start`              | Start the program automation without restarting transport |
| `POST` | `/v1/programs/:programId/automation/stop`               | Clear program material while preserving the Icecast mount |
| `PUT`  | `/v1/programs/:programId/fillers/:version`              | Prepare immutable local radio filler from private Alcantara input |
| `GET`  | `/v1/programs/:programId/fillers/:version`              | Read filler readiness without exposing signed source data |
| `POST` | `/v1/programs/:programId/playback/song`                 | Atomic song plus optional intro                           |
| `POST` | `/v1/programs/:programId/playback/song/stop`            | Stop the song queue. With body `{playbackId}`, stop only that playback when it is on air and nothing newer is pending, or it is the pending command (`stopped` says whether it stopped) |
| `PUT`  | `/v1/programs/:programId/playback/preflight`            | Probe a bounded list of upcoming assets                   |
| `GET`  | `/v1/programs/:programId/playback/preflight`            | Read current ready/quarantined/expired states             |
| `POST` | `/v1/programs/:programId/playback/instant`              | Play a manual instant                                     |
| `POST` | `/v1/programs/:programId/playback/instant/stop`         | Stop all instants                                         |
| `GET`  | `/v1/programs/:programId/playback/state`                | Authoritative current playback snapshot                   |
| `GET`  | `/v1/programs/:programId/playback/events`               | Replay-safe Server-Sent Events                            |
| `GET`  | `/v1/programs/:programId/mixer`                         | Read the applied song, instant, and main mixer state      |
| `PUT`  | `/v1/programs/:programId/mixer`                         | Apply song, instant, and main volume/mute controls        |
| `GET`  | `/v1/programs/:programId/output/audio`                  | Return the configured Icecast audio on the private API    |
| `GET`  | `/proxy-audio?url=`                                     | CORS proxy for audio URLs                                 |

The unscoped root playback routes (`/status`, `/song`, `/song/stop`,
`/instant`, `/instant/stop`, `/mixer`, `/playback/state` and
`/playback/events`) were retired after Alcantara migrated to the
program-scoped contract. They return the framework's normal `404 Not Found`;
there are no redirects or compatibility forwards. Replacements: `/status` has
no equivalent (use the program playback state and automation routes);
every other route maps to the same path under `/v1/programs/:programId`
(`/song` -> `/playback/song`, `/instant` -> `/playback/instant`,
`/playback/*` and `/mixer` unchanged under the program prefix).

`POST .../playback/song` and `POST .../playback/instant` reject a missing, blank, non-string or
newline-containing `url` with `400 Bad Request` before any Liquidsoap command is
sent.

`POST .../playback/instant` requires the caller-supplied authoritative
`playbackId`, and song commands carry their playback IDs in the program-scoped
body. Song metadata and that ID
travel with the Liquidsoap request and reappear in lifecycle,
position, and state telemetry. Level samples are emitted at no more than 10 Hz,
position at 1 Hz, and heartbeats approximately every 10 seconds.

The control API, SSE feed, metrics, and Liquidsoap command socket are private
interfaces. The provided Compose and deployment mappings bind
the API to host loopback and join the private `broadcast-control` network;
publish only Icecast (or route it through a reverse proxy) for listeners.
On Cumulus, nginx exposes the same stream at `palazzo.gaulatti.com` and the
Modo Italiano listener hostname `radio.modoitaliano.fm`; the latter redirects
its root to `/stream` and includes the public CORS header used by radio clients.

Container application logs use Docker's host-local `local` driver, bounded to
three 10 MB files per container. Operators can inspect them with
`docker logs --tail 200 palazzo`; Palazzo does not send application logs to
CloudWatch.

Stopping the container ends the stream quickly and cleanly. Node is PID 1
(the entrypoint `exec`s it), and a PID 1 without a handler ignores SIGTERM, which
once made `docker stop` wait its whole ten second grace period before a SIGKILL.
`src/shutdown.ts` now handles SIGTERM and SIGINT: it closes the application,
which stops Liquidsoap with SIGTERM and waits up to three seconds for it to exit
so it closes its connection to Icecast itself (a listener sees the stream end),
then exits 0. A close that has not finished after six seconds exits 1, so a hung
shutdown cannot outlast Docker's grace. `deploy/cumulus.sh` prints `PALAZZO_STOP`
before it stops the old container and `PALAZZO_READY` when the new one passes its
transport check (polled every 0.5 s); the difference is the window in which the
stream is down, and it is in the deploy job's log.

In production Icecast runs in its own container, `palazzo-icecast`, from the
same image (`PALAZZO_ROLE=icecast`), and the engine container reaches it at
`ICECAST_HOST`. A release replaces the engine only: listeners on `/stream`
stay connected and hear the fallback loop until the new engine connects
(`PALAZZO_ICECAST_KEPT` in the deploy log). `palazzo-icecast` is replaced only
when its configuration or the fallback loop changed (`/app/icecast.rev` in the
image), or when it is missing or stopped; that release prints
`PALAZZO_ICECAST_REPLACED` and disconnects listeners once. `/stream.aac` has
no fallback mount, so its listeners reconnect on every release, and HLS pauses
until the engine is back. Without `ICECAST_HOST` the image runs both in one
container, as `compose.yml` and the deployment candidate do.

For a failed Cumulus deployment, the GitHub Actions job shows SSM remote stdout
and stderr as separate lines and annotates the remote exit code. A missing
deployment token is reported by name without showing its value.

Palazzo boots in `reconciliation-required`: container or process startup never
pretends a prior operator Start/Stop succeeded. Alcantara reconciles it through
the private lifecycle API. Start becomes ready only when Liquidsoap, its
control/telemetry connection, and the Icecast source output are healthy. Stop
flushes both queues and waits for authoritative idle while leaving Liquidsoap
and the 24x7 Icecast mount connected. See
[docs/broadcast-lifecycle.md](docs/broadcast-lifecycle.md).

Full details: [API Reference](wiki/API-Reference)

Telemetry operations and migration guidance:
[docs/playback-telemetry.md](docs/playback-telemetry.md).

## Pull request verification

Local agent review is installed and updated from public Clouseau through the
bastille startup bootstrap. It uses the developer's authenticated Codex or
Claude account and `.clouseau-local.json`; it requires no CI provider keys.
Before creating any PR, agents must run the shared `clouseau` skill, resolve its
findings and rerun after repairs against the final committed change. Publish the
passing signed receipt in the initial ready PR body. `AGENTS.md` owns this rule;
`CLAUDE.md` points Claude Code to it. Never push directly to `main`.
See [local review](https://github.com/gaulatti/clouseau/blob/main/docs/local-review.md).

Every PR runs unit tests with exact 100% line and branch coverage over all
application sources, type-checking, the production dependency audit, workflow
security tests, and real Liquidsoap/Icecast container checks. Run
`npm run test:coverage` locally with Node 22.22.0 and ffmpeg/ffprobe installed.
Native c8 reports include unloaded bootstrap/module files; Clouseau independently
checks the complete source inventory and exact counters.

After those checks pass, a PR carrying an authenticated local review stamp uses
the pinned verifier without AI credentials or an AI rerun. The verifier checks
the enrolled GitHub author, signature, exact source/base, engine and policy,
expiry, literal evidence and calculated scores. Invalid stamps hold approval
without invoking a paid reviewer. Only a protected owner change can enroll or
revoke a workstation key. The enrolled workstation and its privileged processes
are trusted; this is not hardware attestation.

PRs without a stamp retain the separately installed CI reviewer. It assesses purpose, need,
proportionality, technical findings and test integrity. Jev grades its qualified
narrow factors; independent DeepSeek reviews handle the remaining questions.
Passing reviews receive a bot approval and native auto-merge under main's branch
protection. Unresolved product-direction decisions go to gaulatti. Intent
confirmation never waives tests, coverage or integrity. See
[the purpose contract](.github/clouseau.md) and
[Continuous Verification](https://github.com/gaulatti/palazzo/wiki/Continuous-Verification).

Verification and AI review run separately: metadata reassessment does not rebuild
the container, and provider calls wait for real verification to finish. A bot
merge explicitly dispatches the existing deployment workflow for runtime changes;
deployment completion and live stream health remain separate checks.

Protected reviewer installation runs only from the owner-pushed
`policy-install/pr-N` branch at the exact ready PR head, after its matching
`/approve-intent` confirmation. It reuses the PR's independent technical checks
and performs fresh AI assessment before the native approval gate. Manual
dispatch is for verification or reassessment: GitHub excludes dispatched job
checks from required PR checks, so it cannot install the reviewer.

## Documentation

After the `Deploy` workflow succeeds on main, `Maintain deployed wiki` uses
Clouseau to plan every affected page, generate it and independently fact-check
its source citations. It publishes the validated pages together in one non-force
wiki commit. The wiki receipt records the actual deployed source and deployment
run; documentation does not close tickets or claim live service health.

Generation has read-only GitHub access and the model key. Publication has wiki
write access and no model or deployment key. Both stages verify the successful
main deployment again and reject a superseded release; publication also rejects
concurrent human wiki edits. Source is read as text from an explicit public
allowlist. Failed deployments cannot start documentation generation.

For catch-up, the repository owner can dispatch `wiki.yml` with `deployment_run`
set to the latest successful `deploy.yml` run. This generates and publishes docs
for that verified deployed revision without starting a deployment. Repeating an
already documented source is idempotent and makes no model call.


- [Architecture](wiki/Architecture) — System design, data flow, Liquidsoap engine
- [API Reference](wiki/API-Reference) — All endpoints with request/response schemas
- [Configuration](wiki/Configuration) — Environment variables and settings
- [Deployment](wiki/Deployment) — Docker, Compose, CI/CD
- [Development](wiki/Development) — Local setup and project structure

## License

MIT

## Program audio return

Alcántara monitors the encoded output through
`GET /v1/programs/:programId/output/audio`. Palazzo connects only to its own
configured `ICECAST_PORT`/`ICECAST_MOUNT` on loopback, preserving content type
and forwarding bytes incrementally. This private program-scoped endpoint needs
no public listener hostname. Closing the client closes the Icecast connection
without changing broadcast playback. See the wiki API Reference for errors and
monitor metrics.

Production dependency verification uses `npm audit --omit=dev --audit-level=high`.
The Fastify override pins 5.12.5 while keeping NestJS on version 11; remove or
update it only after the adapter resolves a patched version and the HTTP/runtime
gates pass. The unused Dockerode SDK is removed: Palazzo manages its Liquidsoap
child process directly. These dependency corrections preserve metric contracts.

See [automatic Clouseau CI upgrades](docs/automatic-ci-upgrades.md) for the trusted
central source, frozen engine identity, receipt compatibility and diagnostics.

## MCP

See [docs/mcp.md](docs/mcp.md) for the `/mcp` endpoint, its sign-in, tools, write rules and `palazzo_mcp_*` metrics.

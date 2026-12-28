import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
  UnprocessableEntityException,
  ServiceUnavailableException,
} from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { createHash, randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { ChildProcess, execFile, spawn } from "node:child_process";
import { access, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import {
  LIVE_INPUT_GAIN_MAX_DB,
  LIVE_INPUT_GAIN_MIN_DB,
  buildLiquidsoapScript,
  gainDbToLinear,
} from "./liquidsoap-script";
import {
  SILENCE_MIN_SECONDS,
  SILENCE_NOISE_DB,
  cueOutSeconds,
  parseTrailingSilence,
  type TrailingSilence,
} from "./trailing-silence";
import { FillerStoreService } from "./filler-store.service";
import { MediaRelay, type MediaFetchPath } from "./media-relay";
import { LiquidsoapTelnetClient } from "./liquidsoap-telnet.client";
import {
  LiquidsoapLifecycleEvent,
  LiquidsoapSnapshot,
  PlaybackTelemetryService,
} from "./playback-telemetry.service";

/** Longest the app waits for Liquidsoap to exit after SIGTERM when shutting down. */
const LIQUIDSOAP_STOP_WAIT_MS = 3_000;
/** How long after the engine starts the unbound filler versions are verified. */
export const FILLER_VERIFY_DELAY_MS = 15_000;
/**
 * The longest a playback command is held for an engine that is still starting. Past it the command is refused and
 * never run. Kept well under the sender's 10 s command timeout (gaulatti/palazzo#74).
 */
export const ENGINE_START_HOLD_MS = 5_000;
/** An engine still not ready this long after its spawn stops holding commands; the usual checks answer them. */
export const ENGINE_START_WINDOW_MS = 15_000;

const execFileAsync = promisify(execFile);

export interface SongPayload {
  url: string;
  title?: string;
  artist?: string;
  coverUrl?: string;
  playbackRequestId?: string;
}

export interface InstantPayload {
  url: string;
  volume?: number;
  /**
   * A gain in dB for this instant, -24..0 (gaulatti/palazzo#92). It replaces the volume path: the instant plays at
   * 10^(gainDb/20) and volume is ignored. Absent, the instant is annotated exactly as before.
   */
  gainDb?: number;
  playbackRequestId?: string;
  /** The sender's content key for the file (gaulatti/palazzo#64): keys the cue measurement. */
  contentKey?: string;
}

export interface ProgramInstantPayload extends InstantPayload {
  programId: string;
  playbackId: string;
}

/**
 * Seconds a cue point may trim from one edge of a song (gaulatti/palazzo#53;
 * the same bound as Alcantara's, gaulatti/alcantara#234). Catalog on
 * 2026-11-21: tail silence max 8.01 s, head max 9.81 s.
 */
export const CUE_EDGE_BOUND_SECONDS = 10;

/**
 * A sender's content key (gaulatti/palazzo#64): 1 to 200 characters with no line break. Anything else is refused.
 */
/**
 * The live input gain from LIVE_INPUT_GAIN_DB (gaulatti/palazzo#92): unset or empty is 0 dB; otherwise a decimal dB
 * value from LIVE_INPUT_GAIN_MIN_DB to LIVE_INPUT_GAIN_MAX_DB. Anything else throws.
 */
export function parseLiveInputGainDb(raw: string | undefined): number {
  const text = raw?.trim() ?? "";
  if (text === "") return 0;
  const value = Number(text);
  if (
    !/^[-+]?(\d+\.?\d*|\.\d+)$/.test(text) ||
    !Number.isFinite(value) ||
    value < LIVE_INPUT_GAIN_MIN_DB ||
    value > LIVE_INPUT_GAIN_MAX_DB
  ) {
    throw new Error(
      `LIVE_INPUT_GAIN_DB must be a number from ${LIVE_INPUT_GAIN_MIN_DB} to ${LIVE_INPUT_GAIN_MAX_DB}, got "${text}"`,
    );
  }
  return value;
}

export function contentKeyIsValid(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length >= 1 &&
    value.length <= 200 &&
    !/[\r\n]/.test(value)
  );
}

export interface ProgramAsset {
  programId: string;
  playbackId: string;
  url: string;
  /** The sender's content key (gaulatti/palazzo#64): keys the cue measurement of a spot. */
  contentKey?: string;
}

export type ProgramAssetKind = "song" | "intro" | "instant";
export type PreflightFailureReason =
  | "outside_lookahead"
  | "missing"
  | "unreachable"
  | "timeout"
  | "corrupt"
  | "unsupported_media"
  | "invalid_metadata";

export interface ProgramPreflightAsset extends ProgramAsset {
  kind: ProgramAssetKind;
  scheduledAt: string;
}

export interface ProgramPreflightRequest {
  assets: ProgramPreflightAsset[];
}

export interface MediaProbeResult {
  mediaType: "audio";
  format: string;
  codec: string;
  durationSeconds: number;
  sampleRateHz: number;
  channels: number;
  readablePacketBytes: number;
}

export interface PreflightAssetState {
  programId: string;
  playbackId: string;
  kind: ProgramAssetKind;
  scheduledAt: string;
  readiness: "ready" | "quarantined" | "expired";
  reason: "ready" | "expired" | PreflightFailureReason;
  checkedAt: string;
  expiresAt: string;
  reused: boolean;
  media?: MediaProbeResult;
}

/** An asset the preflight did not check, and why. */
export interface PreflightSkippedAsset {
  index: number;
  playbackId: string;
  reason: "unknown_kind";
}

interface StoredPreflightAsset extends PreflightAssetState {
  url: string;
  urlDigest: string;
}

/** Analysis-derived segue points, in seconds, as Alcantara sends them. */
export interface SongSegue {
  cueInSeconds: number;
  cueOutSeconds: number;
  fadeInSeconds: number;
  fadeOutSeconds: number;
  /** Validated and otherwise ignored: overlap is not applied yet. */
  overlapSeconds: number;
}

/** Analysis-derived loudness measurements, as Alcantara sends them. */
export interface SongLoudness {
  integratedLufs: number;
  truePeakDbtp: number;
}

export type SongAnalysisGroup = "segue" | "loudness";

/**
 * The optional album a song command sends (gaulatti/palazzo#106): accepted and stored, never required. Blank is
 * absent; a non-string or one over 200 characters is refused.
 */
export function optionalAlbum(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string" || value.length > 200) {
    throw new BadRequestException("song.album is invalid");
  }
  const album = value.trim();
  return album === "" ? undefined : album;
}

export interface ProgramSongPayload {
  song: ProgramAsset & {
    title?: string;
    artist?: string;
    coverUrl?: string;
    /** The song's album (gaulatti/palazzo#106). Optional; the file's album tag wins on air. */
    album?: string;
    segue?: SongSegue;
    loudness?: SongLoudness;
    duration?: number;
  };
  intro?: ProgramAsset & {
    gain?: number;
    duckGain?: number;
    fadeInSeconds?: number;
    fadeOutSeconds?: number;
  };
  /**
   * On PUT /playback/next only (gaulatti/palazzo#50, capability `next.bumper`): a spot played when the
   * current song ends, before the announced song, which starts at the spot's own end. The spot belongs
   * to the program the request names.
   */
  bumper?: { playbackId: string; url: string };
}

interface PlayoutCommandRecord {
  digest: string;
  fingerprint: string;
  playbackRequestId: string;
  introPlaybackId: string | null;
  acceptedAt: string;
}

export interface MixerPayload {
  mainVolume?: number;
  songVolume?: number;
  instantVolume?: number;
  songMuted?: boolean;
  instantMuted?: boolean;
}

export interface MixerState {
  mainVolume: number;
  songVolume: number;
  instantVolume: number;
  songMuted: boolean;
  instantMuted: boolean;
}

export interface PlaybackRequestAccepted {
  ok: true;
  playbackRequestId: string;
  duplicate?: boolean;
  introPlaybackId?: string | null;
}

/** Playout commands kept for dedupe across restarts (#56). */
export const PLAYOUT_JOURNAL_LIMIT = 256;
// Liquidsoap applies the cue-in and cue-out values it finds in an item's metadata, and an audio file can
// carry them in its own tags. Palazzo sets cue points only for songs (from their analysis), never for an
// instant, a spot or an intro, so any cue value on those comes from the file, not from Palazzo or the
// operator (gaulatti/palazzo#60). An annotation overrides the file's tag and an empty one is ignored, so
// annotating both empty makes the item play whole. Measured on Liquidsoap 2.4.5: a cue-out of 0.5 in the
// file played 0.5 s and a cue-in of 2.5 played 1.5 s of a 4 s clip; with the empty annotations both played
// the whole clip. The song chain is not touched.
export const NO_FILE_CUE = { liq_cue_in: "", liq_cue_out: "" } as const;
/** The longest a manual instant waits for its trailing silence to be measured before it plays whole. */
// The background measurement of a spot or an instant (never on the air path): the relay fetch plus the decode.
const ITEM_TRIM_MEASURE_TIMEOUT_MS = 20_000;
const ITEM_CUE_CACHE_ENTRIES = 256;
// Under this much of the song left, a measured spot is not prepared again: the whole one already resolved plays.
const MIN_RECUE_SECONDS = 1;
// How long a measurement stands. A stored audio object is immutable, so this is long: a spot replays about
// every four songs, well past any short lifetime, and a short one sent every spot out untrimmed. A file
// replaced at the same address is measured again after this, or sooner once evicted from the cache.
const ITEM_CUE_TTL_MS = 24 * 60 * 60_000;

/**
 * How long a song command waits for its song to be ready before it cuts the song on air anyway
 * (gaulatti/palazzo#66). Measured cold fetch-and-decode at a command: 1.0 to 1.4 s (2026-11-21), so 3 s covers it
 * with room, and an operator's play-now or skip never waits longer.
 */
export const COMMAND_PREPARE_LIMIT_SECONDS = 3;

@Injectable()
export class StreamService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(StreamService.name);
  private readonly telnetPort = 14000;
  private readonly startedAt = Date.now();
  private readonly telnet: LiquidsoapTelnetClient;
  private process: ChildProcess | null = null;
  private pollTimer: NodeJS.Timeout | null = null;
  private fillerVerifyTimer: NodeJS.Timeout | null = null;
  /** Where passed script checks are recorded: the engine's cache, which the deploy candidate shares. */
  private checkedScriptDirectory = join(homedir(), ".cache", "liquidsoap");
  /** Set from the engine's spawn until it is ready (control and Icecast); resolves true if it became ready. */
  private engineStarting: Promise<boolean> | null = null;
  private settleEngineStart: ((ready: boolean) => void) | null = null;
  private engineStartTimer: NodeJS.Timeout | null = null;
  private restartTimer: NodeJS.Timeout | null = null;
  private stabilityTimer: NodeJS.Timeout | null = null;
  private restartAttempt = 0;
  private shuttingDown = false;
  private pollInFlight = false;
  private operationTail: Promise<void> = Promise.resolve();
  private readonly playoutCommands = new Map<string, PlayoutCommandRecord>();
  private readonly preflightAssets = new Map<string, StoredPreflightAsset>();
  private readonly playoutJournalPath: string;
  private readonly preflightLookaheadMs: number;
  private readonly preflightBatchSize: number;
  private readonly preflightConcurrency: number;
  private readonly preflightCacheEntries: number;
  private readonly preflightTtlMs: number;
  private readonly preflightTimeoutMs: number;
  /** Liquidsoap's limit to resolve one song request (palazzo#42). */
  private readonly songRequestTimeoutMs: number;
  private readonly targetLufs: number;
  private readonly truePeakCeilingDbtp: number;
  private readonly nextResolveMaxSeconds: number;
  /** True once a next song was announced: song commands and stops then reset the decks first. */
  private decksUsed = false;
  /** Overlap (seconds) of recent songs, by playback request, for the announcement that follows them. */
  private readonly songOverlaps = new Map<string, number>();
  private readonly nextCommands = new Map<
    string,
    { fingerprint: string; playbackRequestId: string }
  >();
  private playoutJournalLoaded = false;
  private now = (): number => Date.now();
  private assetProbe = async (url: string): Promise<MediaProbeResult> => {
    const { stdout } = await execFileAsync(
      "ffprobe",
      [
        "-v",
        "error",
        // The only address ffprobe opens is Palazzo's loopback media relay.
        "-protocol_whitelist",
        "http,tcp",
        "-read_intervals",
        "%+#1",
        "-select_streams",
        "a:0",
        "-show_entries",
        "format=format_name,duration:stream=codec_name,codec_type,sample_rate,channels,duration:packet=size",
        "-show_packets",
        "-of",
        "json",
        url,
      ],
      { timeout: this.preflightTimeoutMs, maxBuffer: 64 * 1024 },
    );
    return parseProbeOutput(stdout);
  };
  /** Trailing digital silence of an item file, measured through the loopback relay (gaulatti/palazzo#55). */
  private trailingSilenceProbe = async (
    url: string,
    timeoutMs: number,
  ): Promise<TrailingSilence> => {
    const { stderr } = await execFileAsync(
      "ffmpeg",
      [
        "-hide_banner",
        // The only address ffmpeg opens is Palazzo's loopback media relay.
        "-protocol_whitelist",
        "http,tcp",
        "-i",
        url,
        "-vn",
        "-af",
        `silencedetect=noise=${SILENCE_NOISE_DB}dB:d=${SILENCE_MIN_SECONDS}`,
        "-f",
        "null",
        "-",
      ],
      { timeout: timeoutMs, maxBuffer: 256 * 1024 },
    );
    return parseTrailingSilence(stderr);
  };
  /** The cue-out measured for a source URL (null: play whole), bounded and oldest first out. */
  // `content` is the fingerprint of the file measured (gaulatti/palazzo#64); null when its answer had none.
  private readonly itemCueOuts = new Map<
    string,
    { cue: number | null; at: number; content: string | null; keyed: boolean }
  >();
  private readonly itemCueMeasuring = new Map<string, Promise<void>>();
  /** The playback id of the latest accepted song command (gaulatti/palazzo#84): the one a scoped stop may name. */
  private latestSongCommand: { id: string; acceptedAt: number } | null = null;
  private mixerState: MixerState = {
    mainVolume: 1,
    songVolume: 1,
    instantVolume: 1,
    songMuted: false,
    instantMuted: false,
  };

  constructor(
    private readonly config: ConfigService,
    readonly telemetry: PlaybackTelemetryService,
    private readonly fillerStore: FillerStoreService,
    private readonly relay: MediaRelay,
  ) {
    this.telnet = new LiquidsoapTelnetClient({
      port: this.telnetPort,
      onReconnect: () => this.telemetry.countReconnect(),
    });
    this.playoutJournalPath =
      this.config.get<string>("PLAYOUT_COMMAND_JOURNAL_PATH")?.trim() ||
      "/var/lib/palazzo/fillers/playout-commands.json";
    this.preflightLookaheadMs =
      boundedInteger(
        this.config.get<string>("PREFLIGHT_LOOKAHEAD_SECONDS"),
        900,
        1,
        86_400,
      ) * 1_000;
    this.preflightBatchSize = boundedInteger(
      this.config.get<string>("PREFLIGHT_BATCH_SIZE"),
      20,
      1,
      100,
    );
    this.preflightConcurrency = boundedInteger(
      this.config.get<string>("PREFLIGHT_CONCURRENCY"),
      2,
      1,
      8,
    );
    this.preflightCacheEntries = boundedInteger(
      this.config.get<string>("PREFLIGHT_CACHE_ENTRIES"),
      128,
      1,
      512,
    );
    this.preflightTtlMs =
      boundedInteger(
        this.config.get<string>("PREFLIGHT_TTL_SECONDS"),
        300,
        1,
        3_600,
      ) * 1_000;
    this.preflightTimeoutMs = boundedInteger(
      this.config.get<string>("PREFLIGHT_TIMEOUT_MS"),
      10_000,
      100,
      30_000,
    );
    // Liquidsoap's own default is 29 s, so the default changes nothing.
    this.songRequestTimeoutMs = boundedInteger(
      this.config.get<string>("SONG_REQUEST_TIMEOUT_MS"),
      29_000,
      5_000,
      120_000,
    );
    this.targetLufs = playoutLevelSetting(
      "PLAYOUT_TARGET_LUFS",
      this.config.get<string>("PLAYOUT_TARGET_LUFS"),
      -16,
      -70,
      0,
    );
    this.truePeakCeilingDbtp = playoutLevelSetting(
      "PLAYOUT_TRUE_PEAK_CEILING_DBTP",
      this.config.get<string>("PLAYOUT_TRUE_PEAK_CEILING_DBTP"),
      -1,
      -20,
      0,
    );
    this.nextResolveMaxSeconds = boundedInteger(
      this.config.get<string>("PLAYOUT_NEXT_RESOLVE_MAX_SECONDS"),
      600,
      1,
      3_600,
    );
  }

  /** Writes the station's script and checks it with the bundled engine; answers its path. */
  private async prepareScript(mount: string): Promise<string> {
    const port = Number(this.config.get<string>("ICECAST_PORT") ?? 8000);
    const password =
      this.config.get<string>("ICECAST_SOURCE_PASSWORD") ?? "hackme";
    const streamName = this.config.get<string>("STREAM_NAME") ?? "Palazzo";
    const genre = this.config.get<string>("STREAM_GENRE") ?? "Various";
    const bitrate = Number(this.config.get<string>("BITRATE") ?? 128);
    const rtmpUrl = this.config.get<string>("RTMP_URL") || undefined;
    // Read once at start: an invalid value throws here, so the station does not start (gaulatti/palazzo#92).
    const liveInputGainDb = parseLiveInputGainDb(
      this.config.get<string>("LIVE_INPUT_GAIN_DB"),
    );

    const script = buildLiquidsoapScript({
      telnetPort: this.telnetPort,
      icecastHost: this.config.get<string>("ICECAST_HOST") || undefined,
      icecastPort: port,
      icecastPassword: password,
      liveSourceAuthUrl: this.config.get<string>("LIVE_SOURCE_AUTH_URL") || undefined,
      mount,
      streamName,
      genre,
      bitrate,
      rtmpUrl,
      liveInputGainDb,
      fillerPlaylistPath: this.fillerStore.activePlaylistPath,
      songRequestTimeoutMs: this.songRequestTimeoutMs,
    });
    const directory = "/tmp/palazzo";
    const scriptPath = join(directory, "stream.liq");
    await mkdir(directory, { recursive: true });
    await writeFile(scriptPath, script, "utf8");

    // Validate the exact environment-specific script with the bundled engine
    // before starting the long-lived process. A start that is off air does not
    // repeat a check this same build already passed for this same script: the
    // deploy candidate runs it just before (gaulatti/palazzo#74).
    const record = this.checkRecordPath(script);
    if (record && (await access(record).then(() => true, () => false))) {
      this.logger.log("script already checked by this build");
      return scriptPath;
    }
    await execFileAsync("liquidsoap", ["--check", scriptPath], {
      timeout: 30_000,
    });
    if (record) {
      await mkdir(this.checkedScriptDirectory, { recursive: true })
        .then(() => writeFile(record, "", "utf8"))
        .catch(() => this.logger.warn("recording the passed script check failed"));
    }
    return scriptPath;
  }

  /** Null for an unidentified build, which always checks. */
  private checkRecordPath(script: string): string | null {
    const build = this.config.get<string>("PALAZZO_BUILD_VERSION")?.trim();
    if (!build || build === "development") return null;
    const digest = createHash("sha256").update(`${build}\0${script}`).digest("hex");
    return join(this.checkedScriptDirectory, `palazzo-checked-${digest}`);
  }

  /** One line per start-up phase, with the time since the process started (gaulatti/palazzo#74). */
  private startupPhase(phase: "script_checked" | "filler_ready" | "engine_spawned"): void {
    this.logger.log({ event: "startup.phase", phase, msSinceProcessStart: Math.round(process.uptime() * 1_000) });
  }

  async onModuleInit(): Promise<void> {
    const mount = this.config.get<string>("ICECAST_MOUNT") ?? "/stream";
    // The script is written and checked while the filler is verified and bound: it needs only the filler playlist's
    // path, and on the station each takes seconds that were off air one after the other (gaulatti/palazzo#74).
    const checked = this.prepareScript(mount).then((path) => {
      this.startupPhase("script_checked");
      return path;
    });
    // Awaited below; without this a failure while the filler binds would be reported as unhandled.
    checked.catch(() => undefined);
    await this.fillerStore.initialize();
    this.startupPhase("filler_ready");
    await this.loadPlayoutJournal();
    await this.telemetry.initialize();
    const scriptPath = await checked;

    this.startLiquidsoap(scriptPath);
    this.startupPhase("engine_spawned");
    // The other filler versions are read once the engine is on air, so their
    // disk reads are not part of the restart (gaulatti/palazzo#74).
    this.fillerVerifyTimer = setTimeout(() => {
      this.fillerStore.verifyPreparedVersions().catch(() => {
        this.logger.error("verifying prepared filler versions failed");
      });
    }, FILLER_VERIFY_DELAY_MS);
    this.fillerVerifyTimer.unref();

    const configuredHz = Number(
      this.config.get<string>("TELEMETRY_LEVEL_HZ") ?? 10,
    );
    const levelHz = Math.max(
      1,
      Math.min(10, Number.isFinite(configuredHz) ? configuredHz : 10),
    );
    this.pollTimer = setInterval(
      () => void this.pollTelemetry(),
      Math.ceil(1_000 / levelHz),
    );
    this.pollTimer.unref();
    void this.pollTelemetry();
    this.logger.log(`Liquidsoap started, mount=${mount}`);
  }

  async onModuleDestroy(): Promise<void> {
    this.shuttingDown = true;
    if (this.pollTimer) clearInterval(this.pollTimer);
    if (this.fillerVerifyTimer) clearTimeout(this.fillerVerifyTimer);
    this.endEngineStart(false);
    if (this.restartTimer) clearTimeout(this.restartTimer);
    if (this.stabilityTimer) clearTimeout(this.stabilityTimer);
    this.telnet.close();
    this.telemetry.shutdown();
    this.telemetry.setLiquidsoapRunning(false);
    await this.stopLiquidsoap();
  }

  /**
   * Asks Liquidsoap to stop (SIGTERM) and waits for it to exit, so it closes
   * its connection to Icecast itself and listeners get an end of stream
   * rather than a reset. If it has not exited within the wait it is killed.
   */
  private async stopLiquidsoap(): Promise<void> {
    const child = this.process;
    if (!child || child.exitCode !== null) return;
    const exited = new Promise<void>((resolve) =>
      child.once("close", () => resolve()),
    );
    child.kill("SIGTERM");
    let timer: NodeJS.Timeout | undefined;
    const timedOut = new Promise<boolean>((resolve) => {
      timer = setTimeout(() => resolve(true), LIQUIDSOAP_STOP_WAIT_MS);
    });
    const late = await Promise.race([exited.then(() => false), timedOut]);
    if (timer) clearTimeout(timer);
    if (late) {
      this.logger.warn(
        `Liquidsoap did not exit within ${LIQUIDSOAP_STOP_WAIT_MS} ms of SIGTERM; killing it`,
      );
      child.kill("SIGKILL");
    }
  }

  getStatus() {
    return {
      mount: this.config.get("ICECAST_MOUNT") ?? "/stream",
      streamName: this.config.get("STREAM_NAME") ?? "Palazzo",
      running: this.process !== null && this.process.exitCode === null,
      uptime: Date.now() - this.startedAt,
      filler: this.fillerStore.getRuntimeState(),
      playback: this.telemetry.getState(),
    };
  }

  async preflightProgramAssets(
    programId: string,
    request: ProgramPreflightRequest,
  ): Promise<{
    programId: string;
    checkedAt: string;
    limits: {
      lookaheadSeconds: number;
      batchSize: number;
      concurrency: number;
      cacheEntries: number;
      cacheWarmBytes: 0;
    };
    assets: PreflightAssetState[];
    skipped?: PreflightSkippedAsset[];
  }> {
    if (!request || !Array.isArray(request.assets)) {
      throw new BadRequestException("assets must be an array");
    }
    const maximum = this.preflightBatchSize;
    if (request.assets.length < 1 || request.assets.length > maximum) {
      throw new BadRequestException(
        `assets must contain between 1 and ${maximum} items`,
      );
    }
    // An asset of a kind Palazzo does not know is skipped and reported, not a
    // reason to refuse the whole preflight (gaulatti/ariston#217). It is still
    // validated for program binding and URL safety, and it is never probed.
    const assets: ProgramPreflightAsset[] = [];
    const skipped: PreflightSkippedAsset[] = [];
    request.assets.forEach((asset, index) => {
      const checked = this.validatePreflightAsset(
        programId,
        asset,
        `assets[${index}]`,
      );
      if (checked) {
        assets.push(checked);
        return;
      }
      this.telemetry.observePreflightSkipped("unknown_kind");
      skipped.push({
        index,
        playbackId: asset.playbackId,
        reason: "unknown_kind",
      });
    });
    const results = new Array<PreflightAssetState>(assets.length);
    let cursor = 0;
    const worker = async (): Promise<void> => {
      while (cursor < assets.length) {
        const index = cursor;
        cursor += 1;
        this.telemetry.reportPlayout("queued", {
          programId,
          playbackId: assets[index].playbackId,
          kind: assets[index].kind,
          scheduledAt: assets[index].scheduledAt,
        });
        results[index] = await this.preflightOne(assets[index]);
      }
    };
    await Promise.all(
      Array.from(
        { length: Math.min(this.preflightConcurrency, assets.length) },
        () => worker(),
      ),
    );
    return {
      programId,
      checkedAt: new Date(this.now()).toISOString(),
      limits: {
        lookaheadSeconds: this.preflightLookaheadMs / 1_000,
        batchSize: this.preflightBatchSize,
        concurrency: this.preflightConcurrency,
        cacheEntries: this.preflightCacheEntries,
        // Palazzo deliberately caches readiness metadata, not signed media.
        cacheWarmBytes: 0,
      },
      assets: results,
      ...(skipped.length ? { skipped } : {}),
    };
  }

  getProgramPreflight(programId: string): {
    programId: string;
    checkedAt: string;
    assets: PreflightAssetState[];
  } {
    const now = this.now();
    const assets = [...this.preflightAssets.values()]
      .filter((asset) => asset.programId === programId)
      .map((asset) => {
        if (Date.parse(asset.expiresAt) <= now) {
          return this.publicPreflightState({
            ...asset,
            readiness: "expired",
            reason: "expired",
            reused: false,
          });
        }
        return this.publicPreflightState(asset);
      })
      .sort((left, right) => left.scheduledAt.localeCompare(right.scheduledAt));
    return {
      programId,
      checkedAt: new Date(now).toISOString(),
      assets,
    };
  }

  async playSong(data: SongPayload): Promise<PlaybackRequestAccepted> {
    return this.serializeOperation(async () => {
      const playbackRequestId = data.playbackRequestId?.trim() || randomUUID();
      const target = await this.relayed(
        data.url,
        "song",
        this.songRequestTimeoutMs,
      );
      const uri = this.annotatedUri(target, {
        palazzo_request_id: playbackRequestId,
        palazzo_url: data.url,
        title: data.title ?? "",
        artist: data.artist ?? "",
        cover_url: data.coverUrl ?? "",
      });
      try {
        await this.markEnding("replacement");
        await this.resetDecksIfUsed();
        await this.telnet.send("songs.flush_and_skip");
        await this.telnet.send(`songs.push ${uri}`);
      } catch (error) {
        await this.cancelEnding();
        throw error;
      }
      this.latestSongCommand = {
        id: playbackRequestId,
        acceptedAt: Date.now(),
      };
      this.logger.log({
        event: "song.request.accepted",
        playbackRequestId,
        title: data.title ?? null,
        artist: data.artist ?? null,
        coverUrl: data.coverUrl ?? null,
      });
      return { ok: true, playbackRequestId };
    });
  }

  async playProgramSong(
    programId: string,
    idempotencyKey: string | undefined,
    data: ProgramSongPayload,
  ): Promise<PlaybackRequestAccepted> {
    return this.serializeOperation(async () => {
      await this.loadPlayoutJournal();
      const key = idempotencyKey?.trim() ?? "";
      if (!key || key.length > 200) {
        this.telemetry.observePairedCommand("rejected", "idempotency");
        throw new BadRequestException("a bounded Idempotency-Key is required");
      }
      const song = this.validateProgramAsset(programId, data?.song, "song");
      const album = optionalAlbum(data.song.album);
      if (album) this.telemetry.rememberCommandAlbum(song.playbackId, album);
      const introPayload = data?.intro;
      const intro = introPayload
        ? this.validateProgramAsset(programId, introPayload, "intro")
        : undefined;
      const introGain = intro
        ? this.optionalProgramGain(introPayload?.gain, "intro.gain", 1)
        : 1;
      const duckGain = intro
        ? this.optionalProgramGain(
            introPayload?.duckGain,
            "intro.duckGain",
            0.35,
          )
        : 1;
      const fadeIn = intro
        ? this.optionalDuration(
            introPayload?.fadeInSeconds,
            "intro.fadeInSeconds",
          )
        : 0;
      const fadeOut = intro
        ? this.optionalDuration(
            introPayload?.fadeOutSeconds,
            "intro.fadeOutSeconds",
          )
        : 0;
      const fingerprint = JSON.stringify(canonicalValue(data));
      const digest = this.commandDigest(key);
      const prior = this.playoutCommands.get(digest);
      if (prior) {
        if (prior.fingerprint !== fingerprint) {
          this.telemetry.observePairedCommand("rejected", "key_reuse");
          throw new BadRequestException(
            "idempotency key was already used for another playout",
          );
        }
        this.telemetry.observePairedCommand("deduplicated", "duplicate");
        return {
          ok: true,
          playbackRequestId: prior.playbackRequestId,
          introPlaybackId: prior.introPlaybackId,
          duplicate: true,
        };
      }

      const scheduledAt = new Date(this.now()).toISOString();
      this.telemetry.reportPlayout("queued", {
        programId,
        playbackId: song.playbackId,
        kind: "song",
        scheduledAt,
      });
      const songReadiness = await this.preflightOne({
        ...song,
        kind: "song",
        scheduledAt,
      });
      if (songReadiness.readiness !== "ready") {
        this.telemetry.observePairedCommand("rejected", "song_unavailable");
        throw new BadRequestException("song asset is not ready");
      }
      if (intro) {
        this.telemetry.reportPlayout("queued", {
          programId,
          playbackId: intro.playbackId,
          kind: "intro",
          scheduledAt,
        });
        const introReadiness = await this.preflightOne({
          ...intro,
          kind: "intro",
          scheduledAt,
        });
        if (introReadiness.readiness !== "ready") {
          this.telemetry.observeIntroLifecycle("failed", "asset_unavailable");
          this.telemetry.reportIntroFailure({
            playbackId: intro.playbackId,
            parentPlaybackId: song.playbackId,
            programId,
            playbackRequestId: song.playbackId,
            reason: "asset_unavailable",
          });
          this.telemetry.reportPlayout("fallback", {
            programId,
            playbackId: song.playbackId,
            failedPlaybackId: intro.playbackId,
            policy: "song_only",
            reason: introReadiness.reason,
          });
          intro.url = "";
        }
      }

      const songUri = this.annotatedUri(
        await this.relayed(song.url, "song", this.songRequestTimeoutMs),
        {
          palazzo_request_id: song.playbackId,
          palazzo_playback_id: song.playbackId,
          palazzo_program_id: programId,
          palazzo_url: song.url,
          title: data.song.title ?? "",
          artist: data.song.artist ?? "",
          cover_url: data.song.coverUrl ?? "",
          ...this.songAnalysisAnnotations(song.playbackId, data.song),
        },
      );
      const playableIntro = intro?.url ? intro : undefined;
      const introTarget = playableIntro
        ? await this.relayed(
            playableIntro.url,
            "intro",
            this.songRequestTimeoutMs,
          )
        : "";
      const record: PlayoutCommandRecord = {
        digest,
        fingerprint,
        playbackRequestId: song.playbackId,
        introPlaybackId: playableIntro?.playbackId ?? null,
        acceptedAt: new Date().toISOString(),
      };
      // Reserve the key durably before touching Liquidsoap. A crash can
      // therefore lose a command, but can never replay audible material.
      this.playoutCommands.set(digest, record);
      if (this.playoutCommands.size > PLAYOUT_JOURNAL_LIMIT) {
        const oldest = this.playoutCommands.keys().next().value as
          | string
          | undefined;
        if (oldest) {
          this.playoutCommands.delete(oldest);
          // #56: the oldest reservation leaves the journal here; count it.
          this.telemetry.observePlayoutJournal(this.playoutCommands.size, 1);
        }
      }
      await this.persistPlayoutJournal();
      try {
        await this.markEnding("replacement");
        // The decks are reset at the cut, inside palazzo.command_song, once the new song is ready
        // (gaulatti/palazzo#66): resetting them here would end an announced song on air before it.
        this.telemetry.forgetAnnouncement();
        await this.telnet.send("intros.flush_and_skip");
        await this.telnet.send(
          `var.set palazzo_intro_duck_gain = ${playableIntro ? duckGain : 1}`,
        );
        await this.telnet.send(
          `palazzo.arm_intro ${playableIntro ? song.playbackId : ""}`,
        );
        if (playableIntro) {
          const introUri = this.annotatedUri(introTarget, {
            palazzo_request_id: song.playbackId,
            palazzo_playback_id: playableIntro.playbackId,
            palazzo_parent_playback_id: song.playbackId,
            palazzo_program_id: programId,
            palazzo_url: playableIntro.url,
            palazzo_kind: "intro",
            ...NO_FILE_CUE,
            liq_amplify: String(introGain),
            palazzo_fade_in: String(fadeIn),
            palazzo_fade_out: String(fadeOut),
          });
          await this.telnet.send(`intros.push ${introUri}`);
        }
        // The song on air keeps playing while the commanded song is resolved; the cut follows, at most
        // COMMAND_PREPARE_LIMIT_SECONDS later (gaulatti/palazzo#66).
        const prepared = await this.telnet.send(
          `palazzo.command_song ${decimal(COMMAND_PREPARE_LIMIT_SECONDS)} ${songUri}`,
        );
        if (prepared.trim() !== "ok") {
          throw new Error("palazzo.command_song refused the command");
        }
      } catch {
        await this.cancelEnding();
        await this.telnet.send("intros.flush_and_skip").catch(() => undefined);
        await this.telnet.send("palazzo.arm_intro ").catch(() => undefined);
        this.playoutCommands.delete(digest);
        await this.persistPlayoutJournal().catch((error: unknown) => {
          // #56: the rejection stands; a journal that could not be written is
          // an error to see, not to swallow.
          this.logger.error(
            `Playout command journal could not be written after an engine rejection (${error instanceof Error ? error.name : "error"})`,
          );
        });
        this.telemetry.observePairedCommand("rejected", "engine_failure");
        throw new BadRequestException("playout engine rejected the command");
      }

      this.telemetry.observePairedCommand("accepted", "none");
      this.latestSongCommand = { id: song.playbackId, acceptedAt: Date.now() };
      this.logger.log({
        event: "song_intro.request.accepted",
        playbackRequestId: song.playbackId,
        introPlaybackId: playableIntro?.playbackId ?? null,
        programId,
      });
      return {
        ok: true,
        playbackRequestId: song.playbackId,
        introPlaybackId: playableIntro?.playbackId ?? null,
      };
    });
  }

  /**
   * Whether a scoped stop for `playbackId` may stop something (gaulatti/palazzo#84, the rule the desk relies on):
   * 1. it is the pending song command (the latest accepted, not on air, accepted after the song on air started or
   *    with nothing on air, and not older than the time it may take to prepare and start); or
   * 2. it is the song on air and no command is pending (a song Palazzo started itself has no command).
   * Anything else is stale or unknown and stops nothing.
   */
  private stopTargets(playbackId: string): boolean {
    const onAir = this.telemetry.currentSong();
    const pending = this.pendingSongCommand(onAir);
    if (pending !== null) return pending === playbackId;
    return onAir?.playbackRequestId === playbackId;
  }

  /** The latest song command still starting, or null (gaulatti/palazzo#84). */
  private pendingSongCommand(
    onAir: { playbackRequestId: string; startedAt: string } | null,
  ): string | null {
    const latest = this.latestSongCommand;
    if (!latest) return null;
    if (onAir && onAir.playbackRequestId === latest.id) return null;
    if (onAir && latest.acceptedAt <= Date.parse(onAir.startedAt)) return null;
    const bound =
      COMMAND_PREPARE_LIMIT_SECONDS * 1_000 + this.songRequestTimeoutMs + 2_000;
    if (Date.now() - latest.acceptedAt >= bound) return null;
    return latest.id;
  }

  /**
   * Stops the song. With a playbackId (gaulatti/palazzo#69, #84) only that playback is stopped, and only when it is the
   * pending song command or the song on air with nothing newer pending; anything else changes nothing and answers false.
   * Without one, the song on air is stopped, as before.
   */
  async stopSong(playbackId?: string): Promise<boolean> {
    return this.serializeOperation(async () => {
      // The id must be the latest accepted song command's and the song on air: a song command prepares the next one
      // while the current one plays, so the song on air alone would let a stop for it cancel that next one (gaulatti/palazzo#84).
      if (playbackId !== undefined && !this.stopTargets(playbackId))
        return false;
      try {
        await this.markEnding("operator");
        await this.resetDecksIfUsed();
        await this.telnet.send("songs.flush_and_skip");
        return true;
      } catch (error) {
        await this.cancelEnding();
        throw error;
      }
    });
  }

  async playInstant(data: InstantPayload): Promise<PlaybackRequestAccepted> {
    return this.serializeOperation(async () => {
      const playbackRequestId = data.playbackRequestId?.trim() || randomUUID();
      const target = await this.relayed(
        data.url,
        "instant",
        this.songRequestTimeoutMs,
        this.contentWatch("instant", data.url, data.contentKey),
      );
      const uri = this.annotatedUri(target, {
        palazzo_request_id: playbackRequestId,
        palazzo_url: data.url,
        palazzo_kind: "instant",
        ...this.itemCue("instant", data.url, data.contentKey),
        ...(data.gainDb !== undefined
          ? { liq_amplify: String(gainDbToLinear(this.instantGainDb(data.gainDb))) }
          : data.volume === undefined
            ? {}
            : { liq_amplify: String(this.normalizeGain(data.volume, "volume")) }),
      });
      await this.telnet.send(`instants.push ${uri}`);
      this.logger.log({
        event: "instant.request.accepted",
        playbackRequestId,
      });
      return { ok: true, playbackRequestId };
    });
  }

  async stopAllInstants(): Promise<void> {
    await this.serializeOperation(async () => {
      await this.telnet.send("instants.skip").catch(() => undefined);
    });
  }

  /**
   * Sets the condell order's outputs in the running engine (gaulatti/palazzo#108-1); `payload` is the JSON that
   * `palazzo.order_outputs` reads. It carries target keys, so it is never logged here or by the telnet client.
   */
  sendOrderOutputs(payload: string): Promise<string> {
    return this.telnet.send(`palazzo.order_outputs ${payload}`);
  }

  async clearProgramMaterial(): Promise<void> {
    await this.serializeOperation(async () => {
      // A clear must still clear when the reason cannot be journalled.
      await this.markEnding("operator").catch(() => undefined);
      await this.resetDecksIfUsed().catch(() => undefined);
      const results = await Promise.allSettled([
        this.telnet.send("songs.flush_and_skip"),
        this.telnet.send("instants.flush_and_skip"),
        this.telnet.send("intros.flush_and_skip"),
      ]);
      const failure = results.find(
        (result): result is PromiseRejectedResult =>
          result.status === "rejected",
      );
      if (failure) {
        await this.cancelEnding();
        throw failure.reason;
      }
    });
  }

  getMixer(): MixerState {
    return { ...this.mixerState };
  }

  async updateMixer(data: MixerPayload): Promise<MixerState> {
    const next: MixerState = {
      mainVolume: this.optionalGain(
        data.mainVolume,
        "mainVolume",
        this.mixerState.mainVolume,
      ),
      songVolume: this.optionalGain(
        data.songVolume,
        "songVolume",
        this.mixerState.songVolume,
      ),
      instantVolume: this.optionalGain(
        data.instantVolume,
        "instantVolume",
        this.mixerState.instantVolume,
      ),
      songMuted: this.optionalBoolean(
        data.songMuted,
        "songMuted",
        this.mixerState.songMuted,
      ),
      instantMuted: this.optionalBoolean(
        data.instantMuted,
        "instantMuted",
        this.mixerState.instantMuted,
      ),
    };

    await this.serializeOperation(async () => {
      await this.telnet.send(
        `var.set palazzo_main_volume = ${next.mainVolume}`,
      );
      await this.telnet.send(
        `var.set palazzo_song_volume = ${next.songMuted ? 0 : next.songVolume}`,
      );
      await this.telnet.send(
        `var.set palazzo_instant_volume = ${next.instantMuted ? 0 : next.instantVolume}`,
      );
      this.mixerState = next;
    });
    return this.getMixer();
  }

  private optionalGain(
    value: unknown,
    field: string,
    fallback: number,
  ): number {
    return value === undefined ? fallback : this.normalizeGain(value, field);
  }

  private optionalProgramGain(
    value: unknown,
    field: string,
    fallback: number,
  ): number {
    return value === undefined ? fallback : this.normalizeGain(value, field);
  }

  private optionalDuration(value: unknown, field: string): number {
    if (value === undefined) return 0.25;
    if (
      typeof value !== "number" ||
      !Number.isFinite(value) ||
      value < 0 ||
      value > 5
    ) {
      throw new BadRequestException(
        `${field} must be a number between 0 and 5 seconds`,
      );
    }
    return value;
  }

  private instantGainDb(value: unknown): number {
    if (
      typeof value !== "number" ||
      !Number.isFinite(value) ||
      value < -24 ||
      value > 0
    ) {
      throw new BadRequestException("gainDb must be a number between -24 and 0");
    }
    return value;
  }

  private normalizeGain(value: unknown, field: string): number {
    if (
      typeof value !== "number" ||
      !Number.isFinite(value) ||
      value < 0 ||
      value > 1
    ) {
      throw new BadRequestException(
        `${field} must be a number between 0 and 1`,
      );
    }
    return value;
  }

  private optionalBoolean(
    value: unknown,
    field: string,
    fallback: boolean,
  ): boolean {
    if (value === undefined) return fallback;
    if (typeof value !== "boolean") {
      throw new BadRequestException(`${field} must be a boolean`);
    }
    return value;
  }

  private startLiquidsoap(scriptPath: string): void {
    const child = spawn("liquidsoap", [scriptPath], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    this.process = child;
    this.telemetry.setLiquidsoapRunning(true);
    this.endEngineStart(false);
    this.engineStarting = new Promise((resolve) => {
      this.settleEngineStart = resolve;
    });
    this.engineStartTimer = setTimeout(() => this.endEngineStart(false), ENGINE_START_WINDOW_MS);
    this.engineStartTimer.unref();
    child.stdout?.on("data", (data: Buffer) =>
      this.logger.debug(data.toString().trim()),
    );
    child.stderr?.on("data", (data: Buffer) =>
      this.logger.debug(data.toString().trim()),
    );
    child.on("error", (error) =>
      this.logger.error(`Liquidsoap process error: ${error.message}`),
    );
    child.once("close", (code) => {
      if (this.process === child) {
        this.process = null;
        this.endEngineStart(false);
      }
      this.telemetry.setLiquidsoapRunning(false);
      this.telemetry.markDisconnected();
      this.telemetry.observeDependency(
        "process_exit",
        this.shuttingDown ? "success" : "failure",
      );
      this.logger.warn(`Liquidsoap exited with code ${code}`);
      if (this.shuttingDown) return;

      const delayMs = Math.min(100 * 2 ** this.restartAttempt, 2_000);
      this.restartAttempt += 1;
      this.telemetry.countProcessRestart();
      this.restartTimer = setTimeout(() => {
        this.restartTimer = null;
        this.startLiquidsoap(scriptPath);
      }, delayMs);
      this.restartTimer.unref();
    });

    if (this.stabilityTimer) clearTimeout(this.stabilityTimer);
    this.stabilityTimer = setTimeout(() => {
      if (this.process === child && child.exitCode === null) {
        this.restartAttempt = 0;
      }
    }, 5_000);
    this.stabilityTimer.unref();
  }

  private async pollTelemetry(): Promise<void> {
    if (this.pollInFlight) return;
    this.pollInFlight = true;
    try {
      const [snapshotResponse, eventsResponse] = await Promise.all([
        this.telnet.send("palazzo.snapshot"),
        this.telnet.send("palazzo.events"),
      ]);
      const snapshot = JSON.parse(snapshotResponse) as LiquidsoapSnapshot;
      const events = JSON.parse(eventsResponse) as LiquidsoapLifecycleEvent[];
      this.telemetry.apply(snapshot, events);
      this.telemetry.observeDependency("telemetry_poll", "success");
      // Ready as the playback gates mean it: control connected and Icecast connected.
      const playback = this.telemetry.getState();
      if (playback.liquidsoap.connected && playback.icecast.connected) this.endEngineStart(true);
    } catch (error) {
      if (error instanceof SyntaxError) {
        this.telemetry.markParseFailure();
        this.telemetry.observeDependency("telemetry_poll", "parse_failure");
      } else {
        this.telemetry.observeDependency("telemetry_poll", "failure");
      }
      this.telemetry.markDisconnected();
      this.logger.debug(
        `Liquidsoap telemetry poll failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    } finally {
      this.pollInFlight = false;
    }
  }

  private async preflightOne(
    asset: ProgramPreflightAsset,
  ): Promise<PreflightAssetState> {
    const now = this.now();
    const urlDigest = createHash("sha256").update(asset.url).digest("hex");
    const cacheKey = `${asset.programId}\u0000${asset.kind}\u0000${asset.playbackId}`;
    const cached = this.preflightAssets.get(cacheKey);
    if (
      cached &&
      cached.urlDigest === urlDigest &&
      cached.readiness !== "expired" &&
      Date.parse(cached.expiresAt) > now
    ) {
      const reused = { ...cached, reused: true };
      this.preflightAssets.delete(cacheKey);
      this.preflightAssets.set(cacheKey, cached);
      if (cached.readiness === "ready") {
        this.telemetry.reportPreflight("reused", "cache_hit", {
          programId: asset.programId,
          playbackId: asset.playbackId,
          kind: asset.kind,
          checkedAt: cached.checkedAt,
          expiresAt: cached.expiresAt,
        });
      } else {
        this.telemetry.reportPreflight(
          "failed",
          cached.reason as PreflightFailureReason,
          {
            programId: asset.programId,
            playbackId: asset.playbackId,
            kind: asset.kind,
            checkedAt: cached.checkedAt,
            expiresAt: cached.expiresAt,
          },
        );
      }
      return this.publicPreflightState(reused);
    }

    let checkedAt = new Date(now).toISOString();
    let expiresAt = new Date(now + this.preflightTtlMs).toISOString();
    const scheduledAt = Date.parse(asset.scheduledAt);
    if (
      scheduledAt < now - 30_000 ||
      scheduledAt > now + this.preflightLookaheadMs
    ) {
      const state: StoredPreflightAsset = {
        ...asset,
        urlDigest,
        readiness: "quarantined",
        reason: "outside_lookahead",
        checkedAt,
        expiresAt,
        reused: false,
      };
      this.storePreflight(cacheKey, state);
      this.telemetry.reportPreflight("failed", "outside_lookahead", state);
      return this.publicPreflightState(state);
    }

    try {
      const media = await this.assetProbe(
        await this.relayed(asset.url, "preflight", this.preflightTimeoutMs),
      );
      validateProbeResult(media);
      const completedAt = this.now();
      checkedAt = new Date(completedAt).toISOString();
      expiresAt = new Date(completedAt + this.preflightTtlMs).toISOString();
      const state: StoredPreflightAsset = {
        ...asset,
        urlDigest,
        readiness: "ready",
        reason: "ready",
        checkedAt,
        expiresAt,
        reused: false,
        media,
      };
      this.storePreflight(cacheKey, state);
      this.telemetry.reportPreflight("ready", "none", state);
      return this.publicPreflightState(state);
    } catch (error) {
      const reason = classifyProbeFailure(error);
      const completedAt = this.now();
      checkedAt = new Date(completedAt).toISOString();
      expiresAt = new Date(completedAt + this.preflightTtlMs).toISOString();
      const state: StoredPreflightAsset = {
        ...asset,
        urlDigest,
        readiness: "quarantined",
        reason,
        checkedAt,
        expiresAt,
        reused: false,
      };
      this.storePreflight(cacheKey, state);
      this.telemetry.reportPreflight("failed", reason, state);
      return this.publicPreflightState(state);
    }
  }

  private storePreflight(key: string, state: StoredPreflightAsset): void {
    this.preflightAssets.delete(key);
    this.preflightAssets.set(key, state);
    while (this.preflightAssets.size > this.preflightCacheEntries) {
      // An over-capacity map is nonempty; every key is a scoped asset identity.
      const oldest = this.preflightAssets.keys().next().value!;
      this.preflightAssets.delete(oldest);
    }
  }

  private publicPreflightState(
    state: StoredPreflightAsset,
  ): PreflightAssetState {
    const { urlDigest: _urlDigest, url: _url, ...publicState } = state;
    return publicState;
  }

  /**
   * The validated asset, or null for a well-formed asset whose `kind` Palazzo
   * does not know. A missing or non-string kind is still invalid.
   */
  private validatePreflightAsset(
    programId: string,
    value: ProgramPreflightAsset | undefined,
    field: string,
  ): ProgramPreflightAsset | null {
    const asset = this.validateProgramAsset(programId, value, field);
    if (!value || typeof value.kind !== "string" || !value.kind.trim()) {
      throw new BadRequestException(`${field}.kind is invalid`);
    }
    if (!["song", "intro", "instant"].includes(value.kind)) return null;
    if (
      typeof value.scheduledAt !== "string" ||
      !value.scheduledAt.trim() ||
      !Number.isFinite(Date.parse(value.scheduledAt))
    ) {
      throw new BadRequestException(`${field}.scheduledAt is invalid`);
    }
    return {
      ...asset,
      kind: value.kind,
      scheduledAt: new Date(value.scheduledAt).toISOString(),
    };
  }

  /**
   * Announces the song that follows the current one (gaulatti/palazzo#40). Palazzo probes it, resolves
   * it in the background within the current song's remaining time (capped by
   * PLAYOUT_NEXT_RESOLVE_MAX_SECONDS) and starts it itself at the current song's end (its cue-out when it
   * was sent cue points, since Liquidsoap plays a song from cue-in to cue-out) minus its overlap.
   */
  async announceNext(
    programId: string,
    idempotencyKey: string | undefined,
    data: ProgramSongPayload,
  ): Promise<{
    ok: true;
    playbackRequestId: string;
    state: "queued";
    duplicate?: true;
  }> {
    return this.serializeOperation(async () => {
      const key = idempotencyKey?.trim() ?? "";
      let song: ProgramAsset;
      let album: string | undefined;
      let bumper: ProgramAsset | null = null;
      try {
        if (!key || key.length > 200) throw new Error("idempotency");
        if (!data || typeof data !== "object" || data.intro !== undefined) {
          throw new Error("intro");
        }
        song = this.validateProgramAsset(programId, data.song, "song");
        album = optionalAlbum(data.song.album);
        if (/\s/.test(song.playbackId)) throw new Error("playbackId");
        if (data.bumper !== undefined) {
          if (!data.bumper || typeof data.bumper !== "object") {
            throw new Error("bumper");
          }
          bumper = this.validateProgramAsset(
            programId,
            { ...data.bumper, programId },
            "bumper",
          );
          if (
            /\s/.test(bumper.playbackId) ||
            bumper.playbackId === song.playbackId
          ) {
            throw new Error("bumper");
          }
        }
      } catch {
        this.telemetry.observeNextRequest("invalid");
        throw new BadRequestException({ ok: false, reason: "invalid" });
      }
      if (album) this.telemetry.rememberCommandAlbum(song.playbackId, album);
      const fingerprint = JSON.stringify(canonicalValue(data));
      const digest = this.commandDigest(key);
      const prior = this.nextCommands.get(digest);
      if (prior) {
        if (prior.fingerprint !== fingerprint) {
          this.telemetry.observeNextRequest("invalid");
          throw new BadRequestException({ ok: false, reason: "invalid" });
        }
        this.telemetry.observeNextRequest("duplicate");
        return {
          ok: true,
          playbackRequestId: prior.playbackRequestId,
          state: "queued",
          duplicate: true,
        };
      }
      const current = this.telemetry.currentSong();
      if (!current) {
        this.telemetry.observeNextRequest("no_current_song");
        throw new ConflictException({ ok: false, reason: "no_current_song" });
      }
      const readiness = await this.preflightOne({
        ...song,
        kind: "song",
        scheduledAt: new Date(this.now()).toISOString(),
      });
      if (readiness.readiness !== "ready") {
        this.telemetry.observeNextRequest("not_ready");
        throw new UnprocessableEntityException({
          ok: false,
          reason: "not_ready",
        });
      }
      const overlap = this.songOverlaps.get(current.playbackRequestId) ?? 0;
      const annotations = this.songAnalysisAnnotations(
        song.playbackId,
        data.song,
        readiness.media?.durationSeconds,
      );
      if (overlap > 0) {
        // Entering under an overlap, the song rises over at least MIN_OVERLAP_FADE_IN_SECONDS so the
        // overlap limiter can hold the sum of both songs under the true-peak ceiling (measured).
        annotations.liq_fade_in = decimal(
          Math.max(
            Number(annotations.liq_fade_in ?? 0),
            MIN_OVERLAP_FADE_IN_SECONDS,
          ),
        );
      }
      const remaining = current.remainingSeconds;
      const limit = Math.min(
        this.nextResolveMaxSeconds,
        remaining !== null && remaining > 0
          ? remaining
          : this.nextResolveMaxSeconds,
      );
      const uri = this.annotatedUri(
        await this.relayed(song.url, "next", limit * 1000),
        {
          palazzo_request_id: song.playbackId,
          palazzo_playback_id: song.playbackId,
          palazzo_program_id: programId,
          palazzo_url: song.url,
          title: data.song.title ?? "",
          artist: data.song.artist ?? "",
          cover_url: data.song.coverUrl ?? "",
          ...annotations,
        },
      );
      this.decksUsed = true;
      const answer = await this.telnet.send(
        `palazzo.prepare_next ${song.playbackId} ${decimal(limit)} ${decimal(overlap)} ${uri}`,
      );
      if (answer.trim() !== "ok") {
        this.telemetry.observeNextRequest("not_ready");
        throw new UnprocessableEntityException({
          ok: false,
          reason: "not_ready",
        });
      }
      // The spot is resolved alongside the song. A spot Palazzo cannot hand to Liquidsoap never fails the
      // announcement: the song plays at the end as without one, and the drop is counted.
      let withBumper = false;
      if (bumper) {
        // A spot measured before (kept ITEM_CUE_TTL_MS) is cued out now. One not measured yet is prepared
        // whole at once, so it is never held or dropped, and measured now, minutes before the song ends:
        // once measured it is prepared again with its cue-out and that one goes on air (recueBumper).
        const known = this.knownItemCue(bumper.url, bumper.contentKey);
        let annotated = false;
        try {
          const bumperUri = this.annotatedUri(
            await this.relayed(
              bumper.url,
              "instant",
              limit * 1000,
              this.contentWatch("spot", bumper.url, bumper.contentKey),
            ),
            this.bumperMetadata(
              bumper,
              known ? cueAnnotations(known.cue) : { ...NO_FILE_CUE },
            ),
          );
          annotated = true;
          withBumper =
            (
              await this.telnet.send(
                `palazzo.prepare_bumper ${bumper.playbackId} ${decimal(limit)} ${bumperUri}`,
              )
            ).trim() === "ok";
        } catch {
          withBumper = false;
        }
        if (!withBumper) this.telemetry.observeBumper("dropped_unresolved");
        if (known) {
          this.telemetry.observeItemTrim(
            "spot",
            known.cue === null ? "whole" : "trimmed",
          );
        } else if (withBumper) {
          this.recueBumper(bumper, limit);
        } else if (annotated) {
          this.telemetry.observeItemTrim("spot", "unmeasured");
          void this.measureItemCue("spot", bumper.url, bumper.contentKey);
        }
      }
      this.nextCommands.set(digest, {
        fingerprint,
        playbackRequestId: song.playbackId,
      });
      if (this.nextCommands.size > 64) {
        const oldest = this.nextCommands.keys().next().value as string;
        this.nextCommands.delete(oldest);
      }
      this.telemetry.observeNextRequest("queued");
      this.telemetry.reportNextQueued(programId, song.playbackId, withBumper);
      return { ok: true, playbackRequestId: song.playbackId, state: "queued" };
    });
  }

  /** Withdraws the announced next song, if one is queued and has not started. */
  async withdrawNext(): Promise<{ ok: true; withdrawn: boolean }> {
    return this.serializeOperation(async () => {
      if (!this.decksUsed) return { ok: true, withdrawn: false };
      const answer = await this.telnet.send("palazzo.withdraw_next withdrawn");
      return { ok: true, withdrawn: answer.trim() === "withdrawn" };
    });
  }

  /**
   * Before a song command or a stop cuts what is on air: Liquidsoap journals the reason for each deck's song
   * at that instant (gaulatti/palazzo#41), so the reason is bound to that playback, including one that
   * started within the last telemetry poll.
   */
  private async markEnding(reason: "replacement" | "operator"): Promise<void> {
    await this.telnet.send(`palazzo.mark_ending ${reason}`);
  }

  /** After a failed song command or stop: the songs still on air will end for their own reasons. */
  private async cancelEnding(): Promise<void> {
    await this.telnet.send("palazzo.mark_ending cancel").catch(() => undefined);
  }

  /** Before a song command or a stop, once announcements were used: back to the single song deck. */
  private async resetDecksIfUsed(): Promise<void> {
    // A song command or a stop drops any announcement: the song it starts is a command, even when it carries
    // the playback id of a song that was announced and never started (gaulatti/palazzo#49).
    this.telemetry.forgetAnnouncement();
    if (this.decksUsed) await this.telnet.send("palazzo.reset_decks");
  }

  private rememberOverlap(playbackRequestId: string, seconds: number): void {
    this.songOverlaps.delete(playbackRequestId);
    this.songOverlaps.set(playbackRequestId, seconds);
    if (this.songOverlaps.size > 64) {
      const oldest = this.songOverlaps.keys().next().value as string;
      this.songOverlaps.delete(oldest);
    }
  }

  /**
   * Liquidsoap annotations for a song's valid analysis groups. An invalid
   * group is dropped and counted; the song is never refused because of it.
   * Without either group this returns nothing, so the request is unchanged.
   */
  /**
   * Annotations from a song's analysis. Liquidsoap 2.4's request.create applies
   * liq_cue_in / liq_cue_out itself (cue_cut is built into request
   * resolution), so the song plays from cue-in to cue-out and its end, its
   * remaining time and every position hook are on the trimmed clock
   * (gaulatti/palazzo#53). Each edge is bounded on its own: an edge that would
   * trim more than CUE_EDGE_BOUND_SECONDS is not annotated, so that edge plays
   * untrimmed, and it is counted. The tail is bounded against the file's own
   * probed length when known (`fileDurationSeconds`, an announcement), else
   * the payload's duration; with neither, the tail is applied as sent, which
   * Alcantara bounds before sending (gaulatti/alcantara#234). liq_fade_in and
   * liq_fade_out are applied by the song deck as a linear fade gain.
   */
  private songAnalysisAnnotations(
    playbackRequestId: string,
    song: ProgramSongPayload["song"],
    fileDurationSeconds?: number,
  ): Record<string, string> {
    const annotations: Record<string, string> = {};
    if (song.segue !== undefined) {
      const segue = validSongSegue(song.segue, song.duration);
      if (segue) {
        const duration = fileDurationSeconds ?? song.duration;
        const head = segue.cueInSeconds;
        const tail =
          duration !== undefined ? duration - segue.cueOutSeconds : undefined;
        if (head > CUE_EDGE_BOUND_SECONDS) {
          this.telemetry.observeCueIgnored("head");
          this.telemetry.rememberSongCueIn(playbackRequestId, 0);
        } else {
          annotations.liq_cue_in = decimal(head);
          this.telemetry.rememberSongCueIn(playbackRequestId, head);
          if (head > 0) this.telemetry.observeSongTrim("head", head);
        }
        if (tail !== undefined && tail > CUE_EDGE_BOUND_SECONDS) {
          this.telemetry.observeCueIgnored("tail");
        } else {
          annotations.liq_cue_out = decimal(segue.cueOutSeconds);
          if (tail !== undefined && tail > 0)
            this.telemetry.observeSongTrim("tail", tail);
        }
        annotations.liq_fade_in = decimal(segue.fadeInSeconds);
        annotations.liq_fade_out = decimal(segue.fadeOutSeconds);
        this.rememberOverlap(playbackRequestId, segue.overlapSeconds);
      } else {
        this.telemetry.observeSongAnalysisDropped("segue");
      }
    }
    if (song.loudness !== undefined) {
      const loudness = validSongLoudness(song.loudness);
      if (loudness) {
        annotations.liq_amplify = decimal(
          loudnessGain(loudness, this.targetLufs, this.truePeakCeilingDbtp),
        );
      } else {
        this.telemetry.observeSongAnalysisDropped("loudness");
      }
    }
    return annotations;
  }

  /** palazzo_media_fetch_total, from the media relay. */
  renderMediaMetrics(): string {
    return this.relay.renderMetrics();
  }

  /**
   * The loopback relay address that reads `url` under the outbound check
   * (gaulatti/palazzo#45). Liquidsoap and ffprobe are only ever given this;
   * the original URL stays in the palazzo_url annotation for events.
   */
  private relayed(
    url: string,
    path: MediaFetchPath,
    ttlMs: number,
    onUpstream: ((fingerprint: string | null) => void) | null = null,
  ): Promise<string> {
    this.assertMediaUrl(url);
    return this.relay.issue(url.trim(), path, ttlMs, onUpstream);
  }

  private assertMediaUrl(url: string): void {
    if (typeof url !== "string" || !url.trim()) {
      throw new BadRequestException("url must be a non-empty string");
    }
    if (/\r|\n/.test(url)) {
      throw new BadRequestException("Audio URL cannot contain newlines");
    }
  }

  /**
   * The cue annotations of a spot or an instant (gaulatti/palazzo#55): the file's own cue tags are ignored
   * (empty cue-in, gaulatti/palazzo#60) and the item is cued out at its last audio, the trailing digital silence,
   * at most MAX_TRIM_SECONDS of it. Nothing here waits: a measured item (cached for ITEM_CUE_TTL_MS) is cued out;
   * an item not measured yet plays whole and is measured in the background for its next play, so no play and
   * no queued stream operation ever waits for the relay or for ffmpeg. A spot announced with the next song
   * is the exception that needs no next play: see recueBumper.
   */
  private itemCue(
    kind: "spot" | "instant",
    sourceUrl: string,
    contentKey?: string,
  ): Record<string, string> {
    const known = this.knownItemCue(sourceUrl, contentKey);
    if (known) {
      this.telemetry.observeItemTrim(
        kind,
        known.cue === null ? "whole" : "trimmed",
      );
      return cueAnnotations(known.cue);
    }
    this.telemetry.observeItemTrim(kind, "unmeasured");
    void this.measureItemCue(kind, sourceUrl, contentKey);
    return { ...NO_FILE_CUE };
  }

  /**
   * The measurement standing for an item, if any (null cue: it plays whole). A measurement of a file that had a
   * content fingerprint stands while the plays report the same content (gaulatti/palazzo#64); one without a
   * fingerprint keeps the address key and its lifetime.
   */
  private knownItemCue(
    sourceUrl: string,
    contentKey?: string,
  ): { cue: number | null } | undefined {
    const known = this.itemCueOuts.get(this.cueKey(sourceUrl, contentKey));
    if (!known) return undefined;
    // A content key names the bytes: its measurement stands for as long as the key does (gaulatti/palazzo#64).
    if (known.keyed || known.content !== null) return known;
    return Date.now() - known.at < ITEM_CUE_TTL_MS ? known : undefined;
  }

  /**
   * Watches the content a play's own fetch reports (gaulatti/palazzo#64). Different content drops the measurement,
   * so the next play measures the file again. It runs when the relay reads the file, after the play was annotated,
   * so the play that found the change still uses the measurement it was given.
   */
  private contentObserver(
    sourceUrl: string,
  ): (fingerprint: string | null) => void {
    // The key is computed only when the relay reads the file, so an invalid URL is refused by the relay first.
    return (fingerprint) => {
      const key = this.itemCueKey(sourceUrl);
      const known = this.itemCueOuts.get(key);
      if (!known || known.content === fingerprint) return;
      this.itemCueOuts.delete(key);
      this.logger.log({ event: "item.trim.content_changed" });
    };
  }

  /**
   * The fingerprint watch for one relayed play (gaulatti/palazzo#64). A keyed play observes the same content
   * check as an address play, so a key whose bytes changed is counted as digest_mismatch and dropped; keyed
   * entries never expire on their own.
   */
  private contentWatch(
    kind: "spot" | "instant",
    sourceUrl: string,
    contentKey?: string,
  ): (fingerprint: string | null) => void {
    return contentKey !== undefined
      ? this.keyedContentObserver(kind, sourceUrl, contentKey)
      : this.contentObserver(sourceUrl);
  }

  private keyedContentObserver(
    kind: "spot" | "instant",
    sourceUrl: string,
    contentKey: string,
  ): (fingerprint: string | null) => void {
    return (fingerprint) => {
      const key = this.cueKey(sourceUrl, contentKey);
      const known = this.itemCueOuts.get(key);
      if (!known || known.content === null || known.content === fingerprint) return;
      this.itemCueOuts.delete(key);
      this.telemetry.observeItemTrim(kind, "digest_mismatch");
      this.logger.log({ event: "item.trim.digest_mismatch", kind });
    };
  }

  private bumperMetadata(
    bumper: ProgramAsset,
    cue: Record<string, string>,
  ): Record<string, string> {
    return {
      palazzo_request_id: bumper.playbackId,
      palazzo_url: bumper.url,
      palazzo_kind: "instant",
      ...cue,
      // An announced spot starts just before the song's end, while the song is still on air; it
      // is titled with the station name all the same (gaulatti/palazzo#54).
      palazzo_spot: "true",
    };
  }

  /**
   * An announced spot prepared whole because it was not measured yet: it is measured now, while the current
   * song still plays, and once measured with a trailing silence the same spot is handed to Liquidsoap again
   * with its cue-out (palazzo.recue_bumper). Liquidsoap puts that one on air instead of the whole one if it
   * resolves before the spot is pushed; otherwise the whole one plays as it would have. Nothing here holds
   * or drops the spot: a measurement not done within ITEM_TRIM_MEASURE_TIMEOUT_MS (or the song's remaining
   * time) is not used for this play, and the measurement it finishes still serves the next.
   */
  private recueBumper(bumper: ProgramAsset, limitSeconds: number): void {
    const startedAt = Date.now();
    let timer: NodeJS.Timeout | undefined;
    const timedOut = new Promise<false>((resolve) => {
      timer = setTimeout(
        () => resolve(false),
        Math.min(ITEM_TRIM_MEASURE_TIMEOUT_MS, limitSeconds * 1000),
      );
      timer.unref();
    });
    const measured = this.measureItemCue(
      "spot",
      bumper.url,
      bumper.contentKey,
    ).then(() => true);
    void Promise.race([measured, timedOut]).then(async (done) => {
      clearTimeout(timer);
      const known = done
        ? this.knownItemCue(bumper.url, bumper.contentKey)
        : undefined;
      if (!known) {
        this.telemetry.observeItemTrim("spot", "unmeasured");
        return;
      }
      if (known.cue === null) {
        this.telemetry.observeItemTrim("spot", "whole");
        return;
      }
      const cue = known.cue;
      const left = limitSeconds - (Date.now() - startedAt) / 1000;
      const recued =
        left >= MIN_RECUE_SECONDS &&
        (await this.serializeOperation(async () => {
          const uri = this.annotatedUri(
            await this.relayed(
              bumper.url,
              "instant",
              left * 1000,
              this.contentWatch("spot", bumper.url, bumper.contentKey),
            ),
            this.bumperMetadata(bumper, cueAnnotations(cue)),
          );
          const answer = await this.telnet.send(
            `palazzo.recue_bumper ${bumper.playbackId} ${decimal(left)} ${uri}`,
          );
          return answer.trim() === "ok";
        }).catch(() => false));
      this.telemetry.observeItemTrim("spot", recued ? "trimmed" : "unmeasured");
    });
  }

  /** The cue cache key: the sender's content key when it has one, else the address without its query (gaulatti/palazzo#64). */
  private cueKey(sourceUrl: string, contentKey?: string): string {
    return contentKey !== undefined
      ? `key:${contentKey}`
      : this.itemCueKey(sourceUrl);
  }

  // The item's address without its query: a signed address changes on every request, the object does not.
  private itemCueKey(sourceUrl: string): string {
    const url = sourceUrl.trim();
    try {
      const parsed = new URL(url);
      return `${parsed.origin}${parsed.pathname}`;
    } catch {
      return url;
    }
  }

  /** Measures one item once at a time; resolves when done (and never rejects). */
  private measureItemCue(
    kind: "spot" | "instant",
    sourceUrl: string,
    contentKey?: string,
  ): Promise<void> {
    const key = this.cueKey(sourceUrl, contentKey);
    const running = this.itemCueMeasuring.get(key);
    if (running) return running;
    const task = (async () => {
      try {
        let content: string | null = null;
        const target = await this.relayed(
          sourceUrl.trim(),
          "instant",
          ITEM_TRIM_MEASURE_TIMEOUT_MS,
          (fingerprint) => {
            content = fingerprint;
          },
        );
        const cue = cueOutSeconds(
          await this.trailingSilenceProbe(target, ITEM_TRIM_MEASURE_TIMEOUT_MS),
        );
        this.itemCueOuts.delete(key);
        if (this.itemCueOuts.size >= ITEM_CUE_CACHE_ENTRIES) {
          // The map is full, so it has a first key: the oldest measurement goes.
          this.itemCueOuts.delete(
            this.itemCueOuts.keys().next().value as string,
          );
        }
        this.itemCueOuts.set(key, {
          cue,
          at: Date.now(),
          content,
          keyed: contentKey !== undefined,
        });
      } catch (error) {
        this.telemetry.observeItemTrim(kind, "failed");
        this.logger.warn({
          event: "item.trim.measure_failed",
          kind,
          error: error instanceof Error ? error.name : "unknown",
        });
      } finally {
        this.itemCueMeasuring.delete(key);
      }
    })();
    this.itemCueMeasuring.set(key, task);
    return task;
  }

  private annotatedUri(url: string, metadata: Record<string, string>): string {
    this.assertMediaUrl(url);
    const annotations = Object.entries(metadata)
      .map(([key, value]) => `${key}="${this.annotationValue(value)}"`)
      .join(",");
    return `annotate:${annotations}:${url}`;
  }

  private annotationValue(value: string): string {
    return value
      .replace(/\\/g, "\\\\")
      .replace(/"/g, '\\"')
      .replace(/\r/g, "\\r")
      .replace(/\n/g, "\\n");
  }

  private validateProgramAsset(
    programId: string,
    value: ProgramAsset | undefined,
    field: string,
  ): ProgramAsset {
    if (!value || typeof value !== "object") {
      throw new BadRequestException(`${field} is required`);
    }
    for (const key of ["programId", "playbackId", "url"] as const) {
      const entry = value[key];
      if (
        typeof entry !== "string" ||
        !entry.trim() ||
        entry.length > (key === "url" ? 4096 : 200)
      ) {
        throw new BadRequestException(`${field}.${key} is invalid`);
      }
    }
    if (value.programId !== programId) {
      throw new BadRequestException(`${field} belongs to another program`);
    }
    let parsed: URL;
    try {
      parsed = new URL(value.url);
    } catch {
      throw new BadRequestException(`${field}.url must be an absolute URL`);
    }
    if (!["http:", "https:"].includes(parsed.protocol)) {
      throw new BadRequestException(`${field}.url protocol is not allowed`);
    }
    if (
      value.contentKey !== undefined &&
      !contentKeyIsValid(value.contentKey)
    ) {
      throw new BadRequestException(`${field}.contentKey is invalid`);
    }
    return { ...value, url: value.url.trim() };
  }

  private commandDigest(key: string): string {
    return createHash("sha256").update(key).digest("hex");
  }

  private async loadPlayoutJournal(): Promise<void> {
    if (this.playoutJournalLoaded) return;
    this.playoutJournalLoaded = true;
    try {
      const records = JSON.parse(
        await readFile(this.playoutJournalPath, "utf8"),
      ) as PlayoutCommandRecord[];
      for (const record of records.slice(-PLAYOUT_JOURNAL_LIMIT)) {
        if (record?.digest && record?.fingerprint) {
          this.playoutCommands.set(record.digest, record);
        }
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        throw new Error("playout command journal is unavailable");
      }
    }
  }

  private async persistPlayoutJournal(): Promise<void> {
    const all = [...this.playoutCommands.values()];
    const records = all.slice(-PLAYOUT_JOURNAL_LIMIT);
    this.telemetry.observePlayoutJournal(
      records.length,
      all.length - records.length,
    );
    const directory = dirname(this.playoutJournalPath);
    const temporary = `${this.playoutJournalPath}.tmp`;
    await mkdir(directory, { recursive: true });
    await writeFile(temporary, JSON.stringify(records), { mode: 0o600 });
    await rename(temporary, this.playoutJournalPath);
  }

  private endEngineStart(ready: boolean): void {
    if (this.engineStartTimer) clearTimeout(this.engineStartTimer);
    this.engineStartTimer = null;
    this.settleEngineStart?.(ready);
    this.settleEngineStart = null;
    this.engineStarting = null;
  }

  /**
   * Waits for an engine that is still starting, and answers at once otherwise. A route calls this before its
   * readiness checks, which refuse while the engine starts (gaulatti/palazzo#74). The bound runs from the call:
   * the engine is ready within it, or the command is refused with 503 and dropped, so it can never play late.
   */
  engineReady(): Promise<void> {
    const starting = this.engineStarting;
    if (!starting) return Promise.resolve();
    return this.heldForEngine(starting, async () => undefined)();
  }

  /**
   * A command that arrives while the engine is still starting waits for it instead of failing on a closed command
   * port, which cost a restart the sender's retry delay (gaulatti/palazzo#74). The bound runs from the command's
   * arrival, queueing included: it runs once within it, or it is refused and dropped, so it can never play late.
   */
  private heldForEngine<T>(starting: Promise<boolean>, operation: () => Promise<T>): () => Promise<T> {
    const arrived = Date.now();
    let timer: NodeJS.Timeout | undefined;
    const expired = new Promise<boolean>((resolve) => {
      timer = setTimeout(() => resolve(false), ENGINE_START_HOLD_MS);
      timer.unref();
    });
    const ready = Promise.race([starting, expired]).finally(() => clearTimeout(timer));
    return async () => {
      if (!(await ready) || Date.now() - arrived >= ENGINE_START_HOLD_MS) {
        this.telemetry.observeDependency("startup_hold", "failure");
        throw new ServiceUnavailableException("the playout engine is still starting");
      }
      this.telemetry.observeDependency("startup_hold", "success");
      return operation();
    };
  }

  private serializeOperation<T>(command: () => Promise<T>): Promise<T> {
    const operation = this.engineStarting ? this.heldForEngine(this.engineStarting, command) : command;
    const result = this.operationTail.then(operation, operation);
    this.operationTail = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }
}

function canonicalValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalValue);
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value)
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([key, entry]) => [key, canonicalValue(entry)]),
    );
  }
  return value;
}

/** Reads a playout level setting, failing startup on an invalid value. */
function playoutLevelSetting(
  name: string,
  configured: string | undefined,
  fallback: number,
  minimum: number,
  maximum: number,
): number {
  if (configured === undefined || configured.trim() === "") return fallback;
  const parsed = Number(configured);
  if (!Number.isFinite(parsed) || parsed < minimum || parsed > maximum) {
    throw new Error(
      `${name} must be a number between ${minimum} and ${maximum}`,
    );
  }
  return parsed;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function finiteFields<K extends string>(
  value: unknown,
  keys: readonly K[],
): Record<K, number> | null {
  if (!isRecord(value)) return null;
  const fields = {} as Record<K, number>;
  for (const key of keys) {
    const entry = value[key];
    if (typeof entry !== "number" || !Number.isFinite(entry)) return null;
    fields[key] = entry;
  }
  return fields;
}

/**
 * The segue group when it is within bounds: all finite, 0 <= cueIn < cueOut,
 * cueOut <= duration when a duration is given, fades >= 0, and
 * 0 <= overlap <= cueOut - cueIn. Otherwise null.
 */
export function validSongSegue(
  value: unknown,
  duration?: unknown,
): SongSegue | null {
  const segue = finiteFields(value, [
    "cueInSeconds",
    "cueOutSeconds",
    "fadeInSeconds",
    "fadeOutSeconds",
    "overlapSeconds",
  ] as const);
  if (!segue) return null;
  if (segue.cueInSeconds < 0 || segue.cueInSeconds >= segue.cueOutSeconds) {
    return null;
  }
  if (
    duration !== undefined &&
    (typeof duration !== "number" ||
      !Number.isFinite(duration) ||
      segue.cueOutSeconds > duration)
  ) {
    return null;
  }
  if (segue.fadeInSeconds < 0 || segue.fadeOutSeconds < 0) return null;
  if (
    segue.overlapSeconds < 0 ||
    segue.overlapSeconds > segue.cueOutSeconds - segue.cueInSeconds
  ) {
    return null;
  }
  return segue;
}

/**
 * The loudness group when it is within bounds: both finite,
 * -70 <= integratedLufs <= 0 and truePeakDbtp <= +6. Otherwise null.
 */
export function validSongLoudness(value: unknown): SongLoudness | null {
  const loudness = finiteFields(value, [
    "integratedLufs",
    "truePeakDbtp",
  ] as const);
  if (!loudness) return null;
  if (loudness.integratedLufs < -70 || loudness.integratedLufs > 0) {
    return null;
  }
  if (loudness.truePeakDbtp > 6) return null;
  return loudness;
}

/**
 * Linear gain that brings the song to the target loudness, capped so that
 * its true peak plus the gain stays at or below the ceiling.
 */
export function loudnessGain(
  loudness: SongLoudness,
  targetLufs: number,
  ceilingDbtp: number,
): number {
  const gainDb = Math.min(
    targetLufs - loudness.integratedLufs,
    ceilingDbtp - loudness.truePeakDbtp,
  );
  return 10 ** (gainDb / 20);
}

/** Shortest rise of a song that enters under an overlap (gaulatti/palazzo#40, measured). */
const MIN_OVERLAP_FADE_IN_SECONDS = 0.25;

/** A plain decimal string (never exponent notation), to six places. */
function cueAnnotations(cue: number | null): Record<string, string> {
  return { liq_cue_in: "", liq_cue_out: cue === null ? "" : String(cue) };
}

function decimal(value: number): string {
  return String(Number(value.toFixed(6)));
}

function boundedInteger(
  configured: string | undefined,
  fallback: number,
  minimum: number,
  maximum: number,
): number {
  const parsed = Number(configured ?? fallback);
  if (!Number.isInteger(parsed)) return fallback;
  return Math.max(minimum, Math.min(maximum, parsed));
}

function parseProbeOutput(stdout: string): MediaProbeResult {
  let parsed: {
    format?: { format_name?: unknown; duration?: unknown };
    streams?: Array<{
      codec_name?: unknown;
      codec_type?: unknown;
      sample_rate?: unknown;
      channels?: unknown;
      duration?: unknown;
    }>;
    packets?: Array<{ size?: unknown }>;
  };
  try {
    parsed = JSON.parse(stdout);
  } catch {
    throw new PreflightProbeError("corrupt");
  }
  const stream = parsed.streams?.find((entry) => entry.codec_type === "audio");
  if (!stream) throw new PreflightProbeError("unsupported_media");
  const duration = Number(parsed.format?.duration ?? stream.duration);
  const sampleRate = Number(stream.sample_rate);
  const channels = Number(stream.channels);
  const packetBytes = Number(parsed.packets?.[0]?.size);
  const result: MediaProbeResult = {
    mediaType: "audio",
    format:
      typeof parsed.format?.format_name === "string"
        ? parsed.format.format_name
        : "unknown",
    codec: typeof stream.codec_name === "string" ? stream.codec_name : "",
    durationSeconds: duration,
    sampleRateHz: sampleRate,
    channels,
    readablePacketBytes: packetBytes,
  };
  validateProbeResult(result);
  return result;
}

function validateProbeResult(result: MediaProbeResult): void {
  if (
    !result ||
    result.mediaType !== "audio" ||
    !result.codec ||
    !Number.isFinite(result.durationSeconds) ||
    result.durationSeconds <= 0 ||
    !Number.isInteger(result.sampleRateHz) ||
    result.sampleRateHz <= 0 ||
    !Number.isInteger(result.channels) ||
    result.channels <= 0 ||
    !Number.isInteger(result.readablePacketBytes) ||
    result.readablePacketBytes <= 0
  ) {
    throw new PreflightProbeError("invalid_metadata");
  }
}

class PreflightProbeError extends Error {
  constructor(readonly reason: PreflightFailureReason) {
    super(reason);
  }
}

function classifyProbeFailure(error: unknown): PreflightFailureReason {
  if (error instanceof PreflightProbeError) return error.reason;
  const nodeError = error as NodeJS.ErrnoException & {
    killed?: boolean;
    signal?: string;
    stderr?: string;
  };
  const detail = `${nodeError.code ?? ""} ${nodeError.message ?? ""} ${
    nodeError.stderr ?? ""
  }`.toLowerCase();
  if (
    nodeError.killed ||
    nodeError.signal === "SIGTERM" ||
    /timed?\s*out|timeout|etimedout/.test(detail)
  ) {
    return "timeout";
  }
  if (/404|not found|enoent|no such file/.test(detail)) return "missing";
  if (/invalid data|moov atom|could not find codec parameters/.test(detail)) {
    return "corrupt";
  }
  if (/unsupported|unknown format|no audio/.test(detail)) {
    return "unsupported_media";
  }
  return "unreachable";
}

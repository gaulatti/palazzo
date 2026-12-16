import {
  Controller,
  Get,
  Header,
  MessageEvent,
  NotFoundException,
  Sse,
} from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import {
  Observable,
  distinctUntilChanged,
  interval,
  map,
  merge,
} from "rxjs";
import { StreamService } from "./stream.service";
import { BroadcastLifecycleService } from "./broadcast-lifecycle.service";
import type { PlaybackState } from "./playback-telemetry.service";

/** Seconds of silence on the SSE stream before a keep-alive event (gaulatti/palazzo#106). */
export const NOW_PLAYING_KEEP_ALIVE_MS = 15_000;

/**
 * The public now-playing document (gaulatti/palazzo#106). Every key is present for every kind; a key that does not
 * apply is null. `playbackId` is the only internal identifier exposed; there is no `url`.
 */
export interface NowPlayingPayload {
  kind: "song" | "live" | "idle";
  playbackId: string | null;
  title: string | null;
  artist: string | null;
  album: string | null;
  coverUrl: string | null;
  startedAt: string | null;
}

/** The public document for a playback state: a song on air, else the live input, else idle. */
export function nowPlayingPayload(
  state: Pick<PlaybackState, "track" | "live">,
  album: string | null,
): NowPlayingPayload {
  const track = state.track;
  if (track) {
    return {
      kind: "song",
      playbackId: track.playbackRequestId,
      title: track.title,
      artist: track.artist,
      album,
      coverUrl: track.coverUrl,
      startedAt: track.startedAt,
    };
  }
  return {
    kind: state.live.onAir ? "live" : "idle",
    playbackId: null,
    title: null,
    artist: null,
    album: null,
    coverUrl: null,
    startedAt: null,
  };
}

function sameNowPlaying(a: NowPlayingPayload, b: NowPlayingPayload): boolean {
  return (
    a.kind === b.kind &&
    a.playbackId === b.playbackId &&
    a.title === b.title &&
    a.artist === b.artist &&
    a.album === b.album &&
    a.coverUrl === b.coverUrl &&
    a.startedAt === b.startedAt
  );
}

/**
 * The public now-playing routes (gaulatti/palazzo#106). Only these two routes are exposed through nginx; the rest of
 * the API stays private. They serve one program: PALAZZO_PUBLIC_PROGRAM_ID, or this instance's program when unset.
 */
@Controller()
export class NowPlayingController {
  /** Keep-alive period of the SSE stream. A property so tests can shorten it. */
  keepAliveMs = NOW_PLAYING_KEEP_ALIVE_MS;

  constructor(
    private readonly streamService: StreamService,
    private readonly lifecycle: BroadcastLifecycleService,
    private readonly config: ConfigService,
  ) {}

  @Get("now-playing.json")
  @Header("Access-Control-Allow-Origin", "*")
  @Header("Cache-Control", "no-store")
  nowPlaying(): NowPlayingPayload {
    this.assertPublicProgram();
    return this.current();
  }

  /**
   * Emits the document on connect and again whenever it changes, so a song change reaches the client at the poll
   * that sees it. A `keep-alive` event goes out on a timer so proxies keep the connection open.
   */
  @Sse("now-playing/events")
  @Header("Access-Control-Allow-Origin", "*")
  nowPlayingEvents(): Observable<MessageEvent> {
    this.assertPublicProgram();
    const changes = this.streamService.telemetry.subscribe().pipe(
      map(() => this.current()),
      distinctUntilChanged(sameNowPlaying),
      map((payload): MessageEvent => ({ type: "now-playing", data: payload })),
    );
    const keepAlive = interval(this.keepAliveMs).pipe(
      map((): MessageEvent => ({ type: "keep-alive", data: "" })),
    );
    return merge(changes, keepAlive);
  }

  private current(): NowPlayingPayload {
    const telemetry = this.streamService.telemetry;
    return nowPlayingPayload(telemetry.getState(), telemetry.currentAlbum());
  }

  private assertPublicProgram(): void {
    const publicProgramId =
      this.config.get<string>("PALAZZO_PUBLIC_PROGRAM_ID")?.trim() ||
      this.lifecycle.programId;
    if (publicProgramId !== this.lifecycle.programId) {
      throw new NotFoundException();
    }
  }
}

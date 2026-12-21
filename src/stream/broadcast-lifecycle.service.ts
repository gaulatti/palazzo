import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createHash } from 'node:crypto';
import { PlaybackTelemetryService } from './playback-telemetry.service';
import { StreamService } from './stream.service';
import { FillerStoreService } from './filler-store.service';
import { StreamIdentity } from './condell-identity';

type RequestedState = 'reconciliation-required' | 'running' | 'stopped';
type ActualState =
  | 'reconciliation-required'
  | 'starting'
  | 'ready'
  | 'stopping'
  | 'stopped'
  | 'degraded'
  | 'failed';
type CommandAction = 'start' | 'stop';

interface CommandRecord {
  id: string;
  action: CommandAction;
  sequence: number;
  result: string;
  status: number;
  acceptedAt: string;
  fillerVersion: string | null;
}

@Injectable()
export class BroadcastLifecycleService {
  readonly instanceId: string;

  private readonly logger = new Logger(BroadcastLifecycleService.name);
  private readonly transitionTimeoutMs: number;
  private readonly bootedAt = new Date().toISOString();
  private readonly states = new Map<string, ReturnType<BroadcastLifecycleService['newState']>>();
  private commandTail: Promise<void> = Promise.resolve();
  private newState() {
    return {
      requestedState: 'reconciliation-required' as RequestedState,
      actualState: 'reconciliation-required' as ActualState,
      transition: null as 'starting' | 'stopping' | null,
      lastSequence: 0, lastCommand: null as CommandRecord | null,
      commands: new Map<string, CommandRecord>(),
      timestamps: { requestedAt: null as string | null, transitionStartedAt: null as string | null,
        readyAt: null as string | null, stoppedAt: null as string | null },
    };
  }
  private state() {
    const id = this.programId;
    let state = this.states.get(id);
    if (!state) { state = this.newState(); this.states.set(id, state); }
    return state;
  }
  private get requestedState() { return this.state().requestedState; }
  private set requestedState(value: ReturnType<BroadcastLifecycleService["newState"]>["requestedState"]) { this.state().requestedState = value; }
  private get actualState() { return this.state().actualState; }
  private set actualState(value: ReturnType<BroadcastLifecycleService["newState"]>["actualState"]) { this.state().actualState = value; }
  private get transition() { return this.state().transition; }
  private set transition(value: ReturnType<BroadcastLifecycleService["newState"]>["transition"]) { this.state().transition = value; }
  private get lastSequence() { return this.state().lastSequence; }
  private set lastSequence(value: ReturnType<BroadcastLifecycleService["newState"]>["lastSequence"]) { this.state().lastSequence = value; }
  private get lastCommand() { return this.state().lastCommand; }
  private set lastCommand(value: ReturnType<BroadcastLifecycleService["newState"]>["lastCommand"]) { this.state().lastCommand = value; }
  private get commands() { return this.state().commands; }
  private get timestamps() { return this.state().timestamps; }

  constructor(
    config: ConfigService,
    private readonly stream: StreamService,
    private readonly telemetry: PlaybackTelemetryService,
    private readonly fillerStore: FillerStoreService,
    private readonly identity: StreamIdentity = new StreamIdentity(config),
  ) {
    this.instanceId =
      config.get<string>('PALAZZO_INSTANCE_ID')?.trim() || 'palazzo';
    const configuredTimeout = Number(
      config.get<string>('LIFECYCLE_TRANSITION_TIMEOUT_MS') ?? 5_000,
    );
    if (!Number.isInteger(configuredTimeout) || configuredTimeout < 1) {
      throw new Error(
        'LIFECYCLE_TRANSITION_TIMEOUT_MS must be a positive integer',
      );
    }
    this.transitionTimeoutMs = configuredTimeout;
  }

  /**
   * The stream this lifecycle belongs to (gaulatti/palazzo#108-2): the held condell order's stream id, else
   * PROGRAM_ID, else '' (no stream: every program route answers 404).
   */
  get programId(): string {
    return this.identity.current() ?? '';
  }

  assertProgram(programId: string): void {
    if (!this.programId || programId !== this.programId) {
      throw new NotFoundException('program not found');
    }
  }

  getState() {
    const playback = this.telemetry.getState();
    const dependencies = {
      liquidsoap: playback.liquidsoap.running,
      control: playback.liquidsoap.connected,
      icecast: playback.icecast.connected,
    };
    const healthy =
      dependencies.liquidsoap && dependencies.control && dependencies.icecast;
    if (!this.transition && this.actualState !== 'failed') {
      if (this.requestedState === 'reconciliation-required') {
        this.actualState = healthy ? 'reconciliation-required' : 'degraded';
      } else if (this.requestedState === 'running') {
        this.actualState = healthy ? 'ready' : 'degraded';
      } else {
        this.actualState = healthy ? 'stopped' : 'degraded';
      }
    }
    return {
      schemaVersion: 1,
      programId: this.programId || null,
      instanceId: this.instanceId,
      requestedState: this.requestedState,
      actualState: this.actualState,
      readiness: this.actualState === 'ready' && healthy,
      filler: {
        activeVersion: this.fillerStore.getActiveVersion(),
        ready: this.fillerStore.getActiveVersion() !== null,
        boundBy: this.fillerStore.getBoundBy(),
      },
      transition: this.transition,
      dependencies,
      playback,
      lastSequence: this.lastSequence,
      lastCommand: this.lastCommand,
      timestamps: {
        bootedAt: this.bootedAt,
        ...this.timestamps,
        updatedAt: new Date().toISOString(),
      },
    };
  }

  requireReady(): void {
    const state = this.getState();
    if (!state.readiness) {
      throw new ConflictException({
        error: 'automation is not ready',
        lifecycle: state,
      });
    }
  }

  /**
   * Prometheus gauge for gaulatti/palazzo#46: automation is requested running
   * while no validated filler is bound, so a failed song is silence.
   */
  renderMetrics(): string {
    const unbound =
      this.requestedState === 'running' &&
      this.fillerStore.getActiveVersion() === null;
    return [
      '# HELP palazzo_filler_unbound_while_running Whether automation is requested running while no validated filler version is bound.',
      '# TYPE palazzo_filler_unbound_while_running gauge',
      `palazzo_filler_unbound_while_running ${unbound ? 1 : 0}`,
      '',
    ].join('\n');
  }

  startFromPlaybackCommand(): void {
    const state = this.getState();
    const reconciled = !state.readiness;
    if (reconciled) {
      if (
        this.transition ||
        !state.dependencies.liquidsoap ||
        !state.dependencies.control ||
        !state.dependencies.icecast
      ) {
        throw new ConflictException({
          error: 'automation is not ready',
          lifecycle: state,
        });
      }
      const stamp = new Date().toISOString();
      this.requestedState = 'running';
      this.actualState = 'ready';
      this.timestamps.requestedAt = stamp;
      this.timestamps.readyAt = stamp;
    }
    this.recordRunning();
    this.bindMissingFiller(reconciled);
  }

  /**
   * Remembers across a restart that the program was running, so the next boot
   * binds a filler (see FillerStoreService.initialize). Not awaited and never
   * thrown: a song start does not wait on it.
   */
  private recordRunning(): void {
    this.fillerStore.recordRunning().catch(() => {
      this.logger.error('recording that automation is running failed');
    });
  }

  /**
   * A running program with no filler bound falls to silence when a song
   * fails. Bind the newest valid prepared version when the command flipped
   * the state to running, and again on later commands once a version has been
   * prepared. The bind is started and not awaited: a song start never waits
   * on it, and its failure is logged, never thrown.
   */
  private bindMissingFiller(reconciled: boolean): void {
    if (this.fillerStore.getActiveVersion() !== null) return;
    if (this.fillerStore.getRuntimeState().preparedVersions === 0) {
      if (reconciled)
        this.logger.warn('automation running with no prepared filler to bind');
      return;
    }
    this.fillerStore.bindFallback().then(
      (bound) => {
        if (!bound && reconciled) {
          this.logger.warn(
            'automation running with no valid prepared filler to bind',
          );
        }
      },
      () => {
        this.logger.error('binding a prepared filler failed; none is bound');
      },
    );
  }

  start(
    key: string | undefined,
    sequenceText: string | undefined,
    fillerVersion: string | undefined,
  ) {
    return this.enqueue(() =>
      this.execute('start', key, sequenceText, fillerVersion?.trim() || null),
    );
  }

  stop(key: string | undefined, sequenceText: string | undefined) {
    return this.enqueue(() => this.execute('stop', key, sequenceText, null));
  }

  private async execute(
    action: CommandAction,
    key: string | undefined,
    sequenceText: string | undefined,
    fillerVersion: string | null,
  ) {
    const commandKey = key?.trim() ?? '';
    const sequence = Number(sequenceText);
    if (!commandKey || commandKey.length > 200) {
      throw new BadRequestException('a bounded Idempotency-Key is required');
    }
    if (!Number.isInteger(sequence) || sequence < 1) {
      throw new BadRequestException(
        'X-Command-Sequence must be a positive integer',
      );
    }

    const digest = createHash('sha256').update(commandKey).digest('hex');
    const prior = this.commands.get(digest);
    if (prior) {
      if (
        prior.action !== action ||
        prior.sequence !== sequence ||
        prior.fillerVersion !== fillerVersion
      ) {
        throw new ConflictException(
          'idempotency key was already used for another command',
        );
      }
      const state = {
        ...this.getState(),
        commandResult: { ...prior, duplicate: true },
      };
      if (prior.status >= 500) throw new ServiceUnavailableException(state);
      return state;
    }
    if (sequence <= this.lastSequence) {
      throw new ConflictException({
        error: 'command sequence is not newer than the last accepted command',
        lastAcceptedSequence: this.lastSequence,
      });
    }

    if (action === 'start') {
      if (!fillerVersion) {
        throw new BadRequestException('X-Filler-Version is required');
      }
      const activeVersion = this.fillerStore.getActiveVersion();
      if (
        this.requestedState === 'running' &&
        activeVersion &&
        activeVersion !== fillerVersion &&
        this.fillerStore.getBoundBy() !== 'fallback'
      ) {
        throw new ConflictException(
          'active session filler version is immutable',
        );
      }
      await this.fillerStore.activate(fillerVersion);
    }

    const stamp = new Date().toISOString();
    this.requestedState = action === 'start' ? 'running' : 'stopped';
    this.actualState = action === 'start' ? 'starting' : 'stopping';
    this.transition = action === 'start' ? 'starting' : 'stopping';
    this.timestamps.requestedAt = stamp;
    this.timestamps.transitionStartedAt = stamp;

    if (action === 'start') {
      const ready = await this.waitFor(() => this.dependenciesReady());
      this.transition = null;
      if (!ready) {
        await this.fillerStore.deactivate();
        return this.finishFailure(
          digest,
          action,
          sequence,
          'dependencies-not-ready',
          fillerVersion,
        );
      }
      this.actualState = 'ready';
      this.timestamps.readyAt = new Date().toISOString();
      this.recordRunning();
      return this.finish(digest, action, sequence, 'ready', 200, fillerVersion);
    }

    try {
      await this.stream.clearProgramMaterial();
      await this.fillerStore.deactivate();
      const idle = await this.waitFor(() => this.playbackIdle());
      this.transition = null;
      if (!idle) {
        return this.finishFailure(
          digest,
          action,
          sequence,
          'playback-did-not-reach-idle',
          null,
        );
      }
      this.actualState = this.dependenciesReady() ? 'stopped' : 'degraded';
      this.timestamps.stoppedAt = new Date().toISOString();
      return this.finish(digest, action, sequence, 'stopped', 200, null);
    } catch {
      this.transition = null;
      return this.finishFailure(
        digest,
        action,
        sequence,
        'queue-clear-failed',
        null,
      );
    }
  }

  private finishFailure(
    digest: string,
    action: CommandAction,
    sequence: number,
    result: string,
    fillerVersion: string | null,
  ): never {
    this.actualState = 'failed';
    const state = this.finish(
      digest,
      action,
      sequence,
      result,
      503,
      fillerVersion,
    );
    throw new ServiceUnavailableException(state);
  }

  private finish(
    digest: string,
    action: CommandAction,
    sequence: number,
    result: string,
    status: number,
    fillerVersion: string | null,
  ) {
    const record: CommandRecord = {
      id: digest.slice(0, 16),
      action,
      sequence,
      result,
      status,
      acceptedAt: new Date().toISOString(),
      fillerVersion,
    };
    this.lastSequence = sequence;
    this.lastCommand = record;
    this.commands.set(digest, record);
    if (this.commands.size > 256) {
      const oldest = this.commands.keys().next().value as string | undefined;
      if (oldest) this.commands.delete(oldest);
    }
    return { ...this.getState(), commandResult: record };
  }

  private dependenciesReady(): boolean {
    const state = this.telemetry.getState();
    return (
      state.liquidsoap.running &&
      state.liquidsoap.connected &&
      state.icecast.connected
    );
  }

  private playbackIdle(): boolean {
    const state = this.telemetry.getState();
    return state.status === 'idle' && state.levels.instant.peak === 0;
  }

  private async waitFor(predicate: () => boolean): Promise<boolean> {
    const deadline = Date.now() + this.transitionTimeoutMs;
    while (Date.now() < deadline) {
      if (predicate()) return true;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    return predicate();
  }

  private enqueue<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.commandTail.then(this.identity.capture(operation));
    this.commandTail = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }
}

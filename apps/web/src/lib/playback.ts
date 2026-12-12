import { errorInfo } from './errors';
import type {
  PlaybackEventInput,
  PlaybackEventType,
  PlaybackProgressInput,
  PlaybackSessionInfo,
} from './graphql';

/** The BFF calls the player makes; implemented with Apollo Client in the player component. */
export interface PlaybackApi {
  start(titleId: string, deviceId: string): Promise<PlaybackSessionInfo>;
  registerDevice(deviceId: string, name: string): Promise<void>;
  heartbeat(sessionId: string, progress: PlaybackProgressInput): Promise<void>;
  event(sessionId: string, input: PlaybackEventInput): Promise<void>;
  stop(sessionId: string, progress: PlaybackProgressInput): Promise<void>;
}

export interface Timers {
  setInterval(callback: () => void, ms: number): ReturnType<typeof setInterval>;
  clearInterval(handle: ReturnType<typeof setInterval>): void;
}

export interface PlaybackOptions {
  titleId: string;
  deviceId: string;
  deviceName: string;
  /** Where the video is now, read from the <video> element. */
  position: () => { positionSec: number; durationSec?: number };
  /** The session ended for good (expired, taken over, signed out): stop the video. */
  onSessionLost: (error: unknown) => void;
  timers?: Timers;
}

/** Codes after which heartbeats cannot recover the session. */
const SESSION_LOST_CODES = new Set([
  'SESSION_EXPIRED',
  'UNAUTHENTICATED',
  'SESSION_TITLE_MISMATCH',
]);

/**
 * The playback protocol, free of React and the DOM:
 *   start (registering this device on first use) -> heartbeat every N seconds,
 *   which keeps the stream slot and saves progress -> stop, which frees the slot.
 * Missing a heartbeat is fine: the slot lives for three intervals, so the next one recovers.
 */
export class PlaybackController {
  private session: PlaybackSessionInfo | null = null;
  private timer: ReturnType<typeof setInterval> | undefined;
  private cancelled = false;
  private readonly timers: Timers;

  constructor(
    private readonly api: PlaybackApi,
    private readonly options: PlaybackOptions,
  ) {
    this.timers = options.timers ?? {
      setInterval: (callback, ms) => setInterval(callback, ms),
      clearInterval: (handle) => {
        clearInterval(handle);
      },
    };
  }

  get sessionId(): string | null {
    return this.session?.sessionId ?? null;
  }

  /**
   * Start a session. Returns null when the player was closed while starting
   * (the session is then released straight away).
   */
  async start(): Promise<PlaybackSessionInfo | null> {
    const { titleId, deviceId, deviceName } = this.options;
    let session: PlaybackSessionInfo;
    try {
      session = await this.api.start(titleId, deviceId);
    } catch (error) {
      if (errorInfo(error).code !== 'DEVICE_NOT_REGISTERED') throw error;
      // First playback on this browser: register it, then try once more.
      await this.api.registerDevice(deviceId, deviceName);
      session = await this.api.start(titleId, deviceId);
    }

    if (this.cancelled) {
      await this.api.stop(session.sessionId, this.progress()).catch(() => undefined);
      return null;
    }
    this.session = session;
    this.timer = this.timers.setInterval(() => {
      void this.heartbeat();
    }, session.heartbeatIntervalSec * 1000);
    return session;
  }

  /** Telemetry is best effort: a failed report never interrupts playback. */
  report(type: PlaybackEventType, extra: Omit<PlaybackEventInput, 'type' | 'titleId'> = {}): void {
    if (!this.session) return;
    this.api
      // progress() carries the titleId and the current position.
      .event(this.session.sessionId, { type, ...this.progress(), ...extra })
      .catch(() => undefined);
  }

  /** Stop and save the final position. Safe to call more than once. */
  async stop(): Promise<void> {
    const session = this.halt();
    if (session) await this.api.stop(session.sessionId, this.progress()).catch(() => undefined);
  }

  /**
   * For `pagehide`: the page is going away, so async calls may never finish.
   * `send` must hand the request to the browser synchronously (navigator.sendBeacon).
   */
  stopWithBeacon(send: (sessionId: string, progress: PlaybackProgressInput) => void): void {
    const session = this.halt();
    if (session) send(session.sessionId, this.progress());
  }

  private async heartbeat(): Promise<void> {
    if (!this.session) return;
    try {
      await this.api.heartbeat(this.session.sessionId, this.progress());
    } catch (error) {
      if (SESSION_LOST_CODES.has(errorInfo(error).code)) {
        this.halt();
        this.options.onSessionLost(error);
      }
      // Anything else (a network blip) is retried by the next heartbeat.
    }
  }

  private halt(): PlaybackSessionInfo | null {
    this.cancelled = true;
    if (this.timer !== undefined) this.timers.clearInterval(this.timer);
    this.timer = undefined;
    const session = this.session;
    this.session = null;
    return session;
  }

  private progress(): PlaybackProgressInput {
    const { positionSec, durationSec } = this.options.position();
    return {
      titleId: this.options.titleId,
      positionSec: Math.max(0, Math.floor(positionSec)),
      ...(durationSec !== undefined && Number.isFinite(durationSec) && durationSec >= 1
        ? { durationSec: Math.floor(durationSec) }
        : {}),
    };
  }
}

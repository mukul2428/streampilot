import { CombinedGraphQLErrors } from '@apollo/client';
import type { PlaybackSessionInfo } from './graphql';
import { PlaybackController, type PlaybackApi, type Timers } from './playback';

const SESSION: PlaybackSessionInfo = {
  sessionId: 'session-1',
  manifestUrl: 'https://streams.test/main.m3u8',
  resumePositionSec: 0,
  heartbeatIntervalSec: 30,
};

const graphqlError = (code: string) =>
  new CombinedGraphQLErrors({ errors: [{ message: code, extensions: { code } }] });

/** Timers driven by the test: tick() runs the interval callback once. */
function manualTimers() {
  let callback: (() => void) | undefined;
  const timers: Timers = {
    setInterval: (cb) => {
      callback = cb;
      return 1 as unknown as ReturnType<typeof setInterval>;
    },
    clearInterval: () => {
      callback = undefined;
    },
  };
  return {
    timers,
    tick: async () => {
      callback?.();
      await new Promise((resolve) => setImmediate(resolve));
    },
    get running() {
      return callback !== undefined;
    },
  };
}

function fakeApi(): jest.Mocked<PlaybackApi> {
  return {
    start: jest.fn().mockResolvedValue(SESSION),
    registerDevice: jest.fn().mockResolvedValue(undefined),
    heartbeat: jest.fn().mockResolvedValue(undefined),
    event: jest.fn().mockResolvedValue(undefined),
    stop: jest.fn().mockResolvedValue(undefined),
  };
}

describe('PlaybackController', () => {
  let api: jest.Mocked<PlaybackApi>;
  let clock: ReturnType<typeof manualTimers>;
  let position: { positionSec: number; durationSec?: number };
  let onSessionLost: jest.Mock;

  const controller = () =>
    new PlaybackController(api, {
      titleId: 'title-1',
      deviceId: 'web-device-1',
      deviceName: 'Chrome on macOS',
      position: () => position,
      onSessionLost,
      timers: clock.timers,
    });

  beforeEach(() => {
    api = fakeApi();
    clock = manualTimers();
    position = { positionSec: 0, durationSec: Number.NaN };
    onSessionLost = jest.fn();
  });

  it('starts a session and sends heartbeats with the current position', async () => {
    const player = controller();
    await expect(player.start()).resolves.toEqual(SESSION);

    position = { positionSec: 61.7, durationSec: 6000.4 };
    await clock.tick();
    expect(api.heartbeat).toHaveBeenCalledWith('session-1', {
      titleId: 'title-1',
      positionSec: 61,
      durationSec: 6000,
    });
  });

  it('registers the device on first playback, then retries once', async () => {
    api.start.mockRejectedValueOnce(graphqlError('DEVICE_NOT_REGISTERED'));
    await expect(controller().start()).resolves.toEqual(SESSION);
    expect(api.registerDevice).toHaveBeenCalledWith('web-device-1', 'Chrome on macOS');
    expect(api.start).toHaveBeenCalledTimes(2);
  });

  it('passes other start errors to the caller', async () => {
    api.start.mockRejectedValueOnce(graphqlError('CONCURRENCY_LIMIT_REACHED'));
    await expect(controller().start()).rejects.toThrow('CONCURRENCY_LIMIT_REACHED');
    expect(api.registerDevice).not.toHaveBeenCalled();
  });

  it('stops heartbeats and reports when the session is lost', async () => {
    const player = controller();
    await player.start();
    api.heartbeat.mockRejectedValueOnce(graphqlError('SESSION_EXPIRED'));
    await clock.tick();
    expect(onSessionLost).toHaveBeenCalledTimes(1);
    expect(clock.running).toBe(false);
  });

  it('keeps going after a transient heartbeat failure', async () => {
    const player = controller();
    await player.start();
    api.heartbeat.mockRejectedValueOnce(new Error('network down'));
    await clock.tick();
    expect(onSessionLost).not.toHaveBeenCalled();
    expect(clock.running).toBe(true);
  });

  it('stops once, saving the final position', async () => {
    const player = controller();
    await player.start();
    position = { positionSec: 300 };
    await player.stop();
    await player.stop();
    expect(api.stop).toHaveBeenCalledTimes(1);
    expect(api.stop).toHaveBeenCalledWith('session-1', { titleId: 'title-1', positionSec: 300 });
    expect(clock.running).toBe(false);
  });

  it('releases a session that finished starting after the player closed', async () => {
    let finishStart: (session: PlaybackSessionInfo) => void = () => undefined;
    api.start.mockReturnValueOnce(new Promise((resolve) => (finishStart = resolve)));
    const player = controller();
    const starting = player.start();
    await player.stop();
    finishStart(SESSION);
    await expect(starting).resolves.toBeNull();
    expect(api.stop).toHaveBeenCalledWith('session-1', expect.anything());
    expect(clock.running).toBe(false);
  });

  it('reports telemetry without letting failures escape', async () => {
    const player = controller();
    player.report('BUFFERING', { bufferingMs: 10 }); // before start: ignored
    expect(api.event).not.toHaveBeenCalled();

    await player.start();
    api.event.mockRejectedValueOnce(new Error('telemetry down'));
    player.report('BUFFERING', { bufferingMs: 900 });
    await new Promise((resolve) => setImmediate(resolve));
    expect(api.event).toHaveBeenCalledWith(
      'session-1',
      expect.objectContaining({ type: 'BUFFERING', titleId: 'title-1', bufferingMs: 900 }),
    );
  });

  it('hands the stop to a beacon when the page is closing', async () => {
    const player = controller();
    await player.start();
    const send = jest.fn();
    player.stopWithBeacon(send);
    player.stopWithBeacon(send);
    expect(send).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith('session-1', { titleId: 'title-1', positionSec: 0 });
    expect(player.sessionId).toBeNull();
  });
});

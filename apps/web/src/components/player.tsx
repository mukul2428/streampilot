'use client';

import type { ApolloClient } from '@apollo/client';
import { useApolloClient } from '@apollo/client/react';
import type Hls from 'hls.js';
import { Loader2 } from 'lucide-react';
import Link from 'next/link';
import { useEffect, useRef, useState } from 'react';
import { deviceName } from '@/lib/device';
import { problemFrom, type Problem } from '@/lib/errors';
import {
  PLAYBACK_HEARTBEAT,
  REGISTER_DEVICE,
  REPORT_PLAYBACK_EVENT,
  START_PLAYBACK,
  STOP_PLAYBACK,
  STOP_PLAYBACK_SOURCE,
  type PlaybackProgressInput,
} from '@/lib/graphql';
import { PlaybackController, type PlaybackApi } from '@/lib/playback';
import { buttonVariants } from './ui/button';

/** The BFF mutations the playback controller needs, sent through Apollo Client. */
function apolloPlaybackApi(client: ApolloClient): PlaybackApi {
  return {
    async start(titleId, deviceId) {
      const { data } = await client.mutate({
        mutation: START_PLAYBACK,
        variables: { titleId, deviceId },
      });
      if (!data) throw new Error('No playback session returned');
      return data.startPlayback;
    },
    async registerDevice(deviceId, name) {
      await client.mutate({
        mutation: REGISTER_DEVICE,
        variables: { input: { deviceId, type: 'WEB', name } },
      });
    },
    async heartbeat(sessionId, input) {
      await client.mutate({ mutation: PLAYBACK_HEARTBEAT, variables: { sessionId, input } });
    },
    async event(sessionId, input) {
      await client.mutate({ mutation: REPORT_PLAYBACK_EVENT, variables: { sessionId, input } });
    },
    async stop(sessionId, input) {
      await client.mutate({ mutation: STOP_PLAYBACK, variables: { sessionId, input } });
    },
  };
}

/** Stop a session while the tab closes: sendBeacon outlives the page; fetch may not. */
function sendStopBeacon(sessionId: string, input: PlaybackProgressInput): void {
  const body = JSON.stringify({ query: STOP_PLAYBACK_SOURCE, variables: { sessionId, input } });
  navigator.sendBeacon('/api/graphql', new Blob([body], { type: 'application/json' }));
}

interface PlayerProps {
  titleId: string;
  deviceId: string;
}

/**
 * HLS player: hls.js where Media Source Extensions exist, native HLS otherwise (Safari, iOS).
 * Entitlement and the concurrent-stream limit are enforced by the backend when the
 * session starts; this component shows why playback was refused.
 */
export function Player({ titleId, deviceId }: PlayerProps) {
  const client = useApolloClient();
  const videoRef = useRef<HTMLVideoElement>(null);
  const [starting, setStarting] = useState(true);
  const [problem, setProblem] = useState<Problem | null>(null);

  useEffect(() => {
    const video = videoRef.current;
    if (!video) return;
    let disposed = false;
    // A function, not the variable: `disposed` changes in the cleanup while begin() awaits.
    const isDisposed = () => disposed;
    let hls: Hls | undefined;

    const fail = (error: unknown) => {
      if (disposed) return;
      video.pause();
      hls?.stopLoad();
      setStarting(false);
      setProblem(problemFrom(error));
    };

    const controller = new PlaybackController(apolloPlaybackApi(client), {
      titleId,
      deviceId,
      deviceName: deviceName(navigator.userAgent),
      position: () => ({ positionSec: video.currentTime, durationSec: video.duration }),
      onSessionLost: fail,
    });

    // Telemetry from the video element.
    let bufferingSince: number | null = null;
    const onWaiting = () => {
      bufferingSince = performance.now();
    };
    const onPlaying = () => {
      if (bufferingSince === null) return;
      controller.report('BUFFERING', {
        bufferingMs: Math.round(performance.now() - bufferingSince),
      });
      bufferingSince = null;
    };
    const onEnded = () => {
      controller.report('COMPLETE');
    };
    const onPageHide = () => {
      controller.stopWithBeacon(sendStopBeacon);
    };
    video.addEventListener('waiting', onWaiting);
    video.addEventListener('playing', onPlaying);
    video.addEventListener('ended', onEnded);
    window.addEventListener('pagehide', onPageHide);

    async function begin(target: HTMLVideoElement) {
      const session = await controller.start();
      if (!session || isDisposed()) return;

      target.addEventListener(
        'loadedmetadata',
        () => {
          if (session.resumePositionSec > 0) target.currentTime = session.resumePositionSec;
        },
        { once: true },
      );

      // Loaded on demand: hls.js is large and only this page needs it.
      const { default: HlsPlayer } = await import('hls.js');
      if (isDisposed()) return;
      if (HlsPlayer.isSupported()) {
        const player = new HlsPlayer();
        hls = player;
        player.on(HlsPlayer.Events.LEVEL_SWITCHED, (_event, data) => {
          const level = player.levels[data.level];
          if (level)
            controller.report('BITRATE_CHANGE', { bitrateKbps: Math.round(level.bitrate / 1000) });
        });
        player.on(HlsPlayer.Events.ERROR, (_event, data) => {
          if (!data.fatal) return;
          controller.report('ERROR', { errorCode: data.details });
          if (data.type === HlsPlayer.ErrorTypes.NETWORK_ERROR) player.startLoad();
          else if (data.type === HlsPlayer.ErrorTypes.MEDIA_ERROR) player.recoverMediaError();
          else fail(new Error(`The video could not be played (${data.details})`));
        });
        player.loadSource(session.manifestUrl);
        player.attachMedia(target);
      } else if (target.canPlayType('application/vnd.apple.mpegurl')) {
        target.src = session.manifestUrl;
      } else {
        throw new Error('This browser cannot play HLS video');
      }

      setStarting(false);
      // Autoplay can be blocked until the user interacts; the controls still work.
      target.play().catch(() => undefined);
    }

    begin(video).catch(fail);

    return () => {
      disposed = true;
      video.removeEventListener('waiting', onWaiting);
      video.removeEventListener('playing', onPlaying);
      video.removeEventListener('ended', onEnded);
      window.removeEventListener('pagehide', onPageHide);
      hls?.destroy();
      void controller.stop();
    };
  }, [client, titleId, deviceId]);

  return (
    <div className="relative aspect-video w-full overflow-hidden rounded-lg bg-black">
      <video ref={videoRef} className="size-full" controls playsInline />
      {starting && !problem && (
        <div className="absolute inset-0 flex items-center justify-center bg-black/60">
          <Loader2 className="size-10 animate-spin text-zinc-300" aria-label="Starting playback" />
        </div>
      )}
      {problem && (
        <div
          role="alert"
          className="absolute inset-0 flex items-center justify-center bg-black/85 p-6"
        >
          <div className="max-w-md space-y-3 text-center">
            <h2 className="text-xl font-semibold">{problem.title}</h2>
            <p className="text-zinc-300">{problem.message}</p>
            {problem.action && (
              <Link href={problem.action.href} className={buttonVariants({ variant: 'primary' })}>
                {problem.action.label}
              </Link>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

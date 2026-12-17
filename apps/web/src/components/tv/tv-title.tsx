'use client';

import { ArrowLeft, Play } from 'lucide-react';
import Image from 'next/image';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useMemo } from 'react';
import type { TvTitleDetails } from '@/lib/graphql';
import { cn, formatDuration } from '@/lib/utils';
import { TvFacts } from './tv-facts';
import { TvHint } from './tv-hint';
import { TvPoster } from './tv-poster';
import { useTvNavigation } from './use-tv-navigation';

const BUTTON =
  'flex items-center gap-3 rounded-lg bg-zinc-800 px-8 py-4 text-xl font-semibold outline-none transition focus:scale-105 focus:bg-zinc-100 focus:text-zinc-950';

/** A title on the TV: actions, then episodes (series), then "More like this". */
export function TvTitle({ title }: { title: TvTitleDetails }) {
  const router = useRouter();
  const playable = title.type !== 'SERIES' && title.entitlement.entitled;
  // Episodes inherit the series' rights.
  const episodes = title.entitlement.entitled ? title.episodes : [];

  const rows = useMemo(
    () => [playable ? 2 : 1, episodes.length, title.similar.length],
    [playable, episodes.length, title.similar.length],
  );
  const { itemProps } = useTvNavigation(rows, () => {
    router.push('/tv');
  });
  const facts = [formatDuration(title.durationSec), title.genres.slice(0, 3).join(' · ')].filter(
    Boolean,
  );

  return (
    <div className="relative isolate min-h-screen px-16 pt-16 pb-24">
      {title.backdrop && (
        <Image src={title.backdrop.url} alt="" fill className="-z-10 object-cover opacity-30" />
      )}
      <div className="absolute inset-0 -z-10 bg-gradient-to-r from-black via-black/80 to-transparent" />

      <div className="max-w-4xl space-y-6">
        <h1 className="text-6xl font-bold tracking-tight">{title.name}</h1>
        <TvFacts title={title} />
        {facts.length > 0 && <p className="text-lg text-zinc-400">{facts.join(' · ')}</p>}
        <p className="text-xl leading-relaxed text-zinc-200">{title.fullSynopsis}</p>

        <div className="flex gap-4 pt-2">
          {playable && (
            <Link href={`/tv/watch/${title.slug}`} className={BUTTON} {...itemProps(0, 0)}>
              <Play className="size-6" aria-hidden /> Play
            </Link>
          )}
          <Link href="/tv" className={BUTTON} {...itemProps(0, playable ? 1 : 0)}>
            <ArrowLeft className="size-6" aria-hidden /> Back
          </Link>
        </div>
      </div>

      {episodes.length > 0 && (
        <section aria-label="Episodes" className="mt-12">
          <h2 className="mb-3 text-2xl font-semibold">Episodes</h2>
          <div className="no-scrollbar flex gap-4 overflow-x-auto py-3">
            {episodes.map((episode, index) => (
              <Link
                key={episode.id}
                href={`/tv/watch/${episode.slug}`}
                className={cn(BUTTON, 'shrink-0 flex-col items-start gap-1 text-left')}
                {...itemProps(1, index)}
              >
                <span className="text-sm text-zinc-400">
                  S{episode.seasonNumber ?? 1} · E{episode.episodeNumber ?? index + 1}
                </span>
                <span className="max-w-64 truncate">{episode.name}</span>
              </Link>
            ))}
          </div>
        </section>
      )}

      {title.similar.length > 0 && (
        <section aria-label="More like this" className="mt-12">
          <h2 className="mb-3 text-2xl font-semibold">More like this</h2>
          <div className="no-scrollbar flex gap-6 overflow-x-auto py-5">
            {title.similar.map((similar, index) => (
              <Link
                key={similar.id}
                href={`/tv/title/${similar.slug}`}
                aria-label={similar.name}
                className="group scroll-mt-14 scroll-mb-16 outline-none"
                {...itemProps(2, index)}
              >
                <TvPoster title={similar} />
              </Link>
            ))}
          </div>
        </section>
      )}
      <TvHint />
    </div>
  );
}

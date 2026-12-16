import { Play } from 'lucide-react';
import type { Metadata } from 'next';
import Image from 'next/image';
import Link from 'next/link';
import { notFound } from 'next/navigation';
import { EntitlementBadge } from '@/components/entitlement-badge';
import { Rail } from '@/components/rail';
import { TitleCard } from '@/components/title-card';
import { Badge } from '@/components/ui/badge';
import { buttonVariants } from '@/components/ui/button';
import { fetchPage } from '@/lib/apollo/server';
import { TITLE_PAGE, type Episode, type TitleDetails } from '@/lib/graphql';
import { formatDuration } from '@/lib/utils';

async function loadTitle(slug: string): Promise<TitleDetails> {
  const { title } = await fetchPage(TITLE_PAGE, { slug });
  if (!title) notFound();
  return title;
}

// Both calls share one Apollo cache per request, so the BFF is queried once.
export async function generateMetadata(props: PageProps<'/title/[slug]'>): Promise<Metadata> {
  const { slug } = await props.params;
  const title = await loadTitle(slug);
  return { title: title.name, description: title.synopsis };
}

function groupBySeason(episodes: Episode[]): Map<number, Episode[]> {
  const seasons = new Map<number, Episode[]>();
  for (const episode of episodes) {
    const season = episode.seasonNumber ?? 1;
    seasons.set(season, [...(seasons.get(season) ?? []), episode]);
  }
  return seasons;
}

export default async function TitlePage(props: PageProps<'/title/[slug]'>) {
  const { slug } = await props.params;
  const title = await loadTitle(slug);
  const facts = [
    title.releaseYear?.toString(),
    title.maturityRating.replaceAll('_', ' '),
    formatDuration(title.durationSec),
    title.type === 'SERIES' ? `${title.seasons.length} season(s)` : undefined,
  ].filter(Boolean);
  const playable = title.type !== 'SERIES' && title.entitlement.entitled;

  return (
    <article className="space-y-10">
      <section className="relative -mx-4 -mt-8 overflow-hidden px-4 pt-8 pb-10 sm:rounded-b-xl">
        {title.backdrop && (
          <Image
            src={title.backdrop.url}
            alt=""
            fill
            preload
            className="-z-10 object-cover opacity-30"
          />
        )}
        <div className="absolute inset-0 -z-10 bg-gradient-to-t from-zinc-950 via-zinc-950/70 to-transparent" />
        <div className="flex flex-col gap-8 sm:flex-row">
          {title.poster && (
            <Image
              src={title.poster.url}
              alt={title.name}
              width={title.poster.width}
              height={title.poster.height}
              className="w-48 shrink-0 self-start rounded-lg shadow-2xl"
            />
          )}
          <div className="max-w-2xl space-y-4">
            {title.series && (
              <Link
                href={`/title/${title.series.slug}`}
                className="text-sm text-brand hover:underline"
              >
                {title.series.name}
              </Link>
            )}
            <h1 className="text-4xl font-bold tracking-tight">{title.name}</h1>
            <p className="text-sm text-zinc-400">{facts.join(' · ')}</p>
            <div className="flex flex-wrap gap-2">
              <EntitlementBadge entitlement={title.entitlement} />
              {title.genres.map((genre) => (
                <Badge key={genre}>{genre}</Badge>
              ))}
            </div>
            <p className="text-zinc-200">{title.synopsis}</p>
            {playable && (
              <Link href={`/watch/${title.slug}`} className={buttonVariants({ size: 'lg' })}>
                <Play className="size-5" aria-hidden /> Play
              </Link>
            )}
            {!title.entitlement.entitled && (
              <p className="text-sm text-zinc-400">
                {title.entitlement.reason === 'UNAVAILABLE'
                  ? "We can't check your plan right now. Please try again in a minute."
                  : 'Your plan does not include this title. Upgrade to watch it.'}
              </p>
            )}
            {title.cast.length > 0 && (
              <p className="text-sm text-zinc-400">
                <span className="text-zinc-300">Cast: </span>
                {title.cast.map((member) => member.name).join(', ')}
              </p>
            )}
          </div>
        </div>
      </section>

      {title.type === 'SERIES' &&
        [...groupBySeason(title.episodes)].map(([season, episodes]) => (
          <section key={season} className="space-y-3">
            <h2 className="text-xl font-semibold">Season {season}</h2>
            <ol className="divide-y divide-zinc-800 rounded-lg ring-1 ring-zinc-800">
              {episodes.map((episode) => (
                <li key={episode.id} className="flex items-center gap-4 p-4">
                  <span className="w-8 text-center text-lg text-zinc-500">
                    {episode.episodeNumber}
                  </span>
                  <div className="min-w-0 flex-1">
                    <Link href={`/title/${episode.slug}`} className="font-medium hover:underline">
                      {episode.name}
                    </Link>
                    <p className="truncate text-sm text-zinc-400">{episode.synopsis}</p>
                  </div>
                  <span className="hidden text-sm text-zinc-500 sm:inline">
                    {formatDuration(episode.durationSec)}
                  </span>
                  {title.entitlement.entitled && (
                    <Link
                      href={`/watch/${episode.slug}`}
                      className={buttonVariants({ variant: 'secondary', size: 'sm' })}
                      aria-label={`Play ${episode.name}`}
                    >
                      <Play className="size-4" aria-hidden />
                    </Link>
                  )}
                </li>
              ))}
            </ol>
          </section>
        ))}

      {title.similar.length > 0 && (
        <Rail title="More like this">
          {title.similar.map((similar) => (
            <TitleCard key={similar.id} title={similar} />
          ))}
        </Rail>
      )}
    </article>
  );
}

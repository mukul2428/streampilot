import type { Metadata } from 'next';
import { notFound, redirect } from 'next/navigation';
import { Player } from '@/components/player';
import { TvBackKey } from '@/components/tv/tv-back-key';
import { fetchPage } from '@/lib/apollo/server';
import { currentDeviceId } from '@/lib/device-server';
import { WATCH_PAGE } from '@/lib/graphql';
import { getSessionInfo } from '@/lib/session';

export const metadata: Metadata = { title: 'Watch' };

/** Playback on the TV screens: the same player as the web, full width, Back to the title. */
export default async function TvWatchPage(props: PageProps<'/tv/watch/[slug]'>) {
  const { slug } = await props.params;
  const session = await getSessionInfo();
  if (!session) redirect(`/signin?callbackUrl=/tv/watch/${slug}`);

  const { title } = await fetchPage(WATCH_PAGE, { slug }, { device: 'SMART_TV' });
  if (!title) notFound();
  if (title.type === 'SERIES') redirect(`/tv/title/${title.slug}`);

  const deviceId = await currentDeviceId(session.userId);
  if (!deviceId) {
    return (
      <p role="alert" className="py-40 text-center text-2xl text-zinc-300">
        Playback needs cookies to identify this device. Allow cookies for this site and reload.
      </p>
    );
  }

  const backHref = `/tv/title/${title.series?.slug ?? title.slug}`;
  return (
    <div className="space-y-6 px-16 py-10">
      <TvBackKey href={backHref} />
      <div className="flex items-baseline justify-between gap-6">
        <h1 className="truncate text-3xl font-semibold">
          {title.series ? `${title.series.name} · ${title.name}` : title.name}
        </h1>
        <span className="shrink-0 text-sm text-zinc-400">Esc goes back</span>
      </div>
      <Player titleId={title.id} deviceId={deviceId} />
    </div>
  );
}

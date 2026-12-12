import { ArrowLeft } from 'lucide-react';
import type { Metadata } from 'next';
import Link from 'next/link';
import { notFound, redirect } from 'next/navigation';
import { Player } from '@/components/player';
import { fetchPage } from '@/lib/apollo/server';
import { currentDeviceId } from '@/lib/device-server';
import { WATCH_PAGE } from '@/lib/graphql';
import { getSessionInfo } from '@/lib/session';

export const metadata: Metadata = { title: 'Watch' };

export default async function WatchPage(props: PageProps<'/watch/[slug]'>) {
  const { slug } = await props.params;
  const session = await getSessionInfo();
  if (!session) redirect(`/signin?callbackUrl=/watch/${slug}`);

  const { title } = await fetchPage(WATCH_PAGE, { slug });
  if (!title) notFound();
  // A series is not playable itself: pick an episode on its page.
  if (title.type === 'SERIES') redirect(`/title/${title.slug}`);

  // The proxy sets the device cookie on the first visit, so it is only missing when
  // the browser refuses cookies.
  const deviceId = await currentDeviceId(session.userId);
  if (!deviceId) {
    return (
      <p role="alert" className="py-20 text-center text-zinc-300">
        Playback needs cookies to identify this device. Allow cookies for this site and reload.
      </p>
    );
  }

  const backHref = `/title/${title.series?.slug ?? title.slug}`;
  const heading =
    title.type === 'EPISODE' && title.series
      ? `${title.series.name} · S${String(title.seasonNumber)} E${String(title.episodeNumber)} · ${title.name}`
      : title.name;

  return (
    <div className="space-y-4">
      <div className="flex items-center gap-3">
        <Link
          href={backHref}
          className="rounded-md p-2 text-zinc-400 hover:bg-zinc-800 hover:text-zinc-100"
          aria-label="Back"
        >
          <ArrowLeft className="size-5" aria-hidden />
        </Link>
        <h1 className="truncate text-xl font-semibold">{heading}</h1>
      </div>
      <Player titleId={title.id} deviceId={deviceId} />
    </div>
  );
}

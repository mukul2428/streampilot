import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { TvTitle } from '@/components/tv/tv-title';
import { fetchPage } from '@/lib/apollo/server';
import { TV_TITLE, type TvTitleDetails } from '@/lib/graphql';

async function loadTitle(slug: string): Promise<TvTitleDetails> {
  const { title } = await fetchPage(TV_TITLE, { slug }, { device: 'SMART_TV' });
  if (!title) notFound();
  return title;
}

// Both calls share one Apollo cache per request, so the BFF is queried once.
export async function generateMetadata(props: PageProps<'/tv/title/[slug]'>): Promise<Metadata> {
  const { slug } = await props.params;
  return { title: (await loadTitle(slug)).name };
}

export default async function TvTitlePage(props: PageProps<'/tv/title/[slug]'>) {
  const { slug } = await props.params;
  return <TvTitle title={await loadTitle(slug)} />;
}

import { TvHome } from '@/components/tv/tv-home';
import { fetchPage } from '@/lib/apollo/server';
import { TV_HOME } from '@/lib/graphql';

/** TV home: the rails the BFF picks for a SMART_TV, with TV artwork and short synopses. */
export default async function TvHomePage() {
  const { home } = await fetchPage(TV_HOME, {}, { device: 'SMART_TV' });
  return <TvHome rails={home.filter((rail) => rail.items.edges.length > 0)} />;
}

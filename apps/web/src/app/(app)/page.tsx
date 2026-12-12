import { Rail } from '@/components/rail';
import { TitleCard } from '@/components/title-card';
import { fetchPage } from '@/lib/apollo/server';
import { HOME_PAGE } from '@/lib/graphql';

/** Home: continue watching, then the rails the BFF picked for a WEB device. */
export default async function HomePage() {
  const { continueWatching, home } = await fetchPage(HOME_PAGE, {});

  return (
    <div className="space-y-10">
      {continueWatching.length > 0 && (
        <Rail title="Continue watching">
          {continueWatching.map(({ title, progress }) => (
            <TitleCard
              key={title.id}
              title={title}
              progress={progress}
              href={`/watch/${title.slug}`}
            />
          ))}
        </Rail>
      )}
      {home.map((rail) => (
        <Rail key={rail.id} title={rail.name}>
          {rail.items.edges.map(({ node }) => (
            <TitleCard key={node.id} title={node} />
          ))}
        </Rail>
      ))}
    </div>
  );
}

import type { Metadata } from 'next';
import { TitleCard } from '@/components/title-card';
import { fetchPage } from '@/lib/apollo/server';
import { SEARCH_PAGE } from '@/lib/graphql';

export const metadata: Metadata = { title: 'Search' };

export default async function SearchPage(props: PageProps<'/search'>) {
  const { q } = await props.searchParams;
  const query = (typeof q === 'string' ? q : '').trim().slice(0, 100);

  if (!query) {
    return <p className="text-zinc-400">Type a title, actor or genre in the search box.</p>;
  }

  const { search } = await fetchPage(SEARCH_PAGE, { query });
  return (
    <div className="space-y-6">
      <h1 className="text-2xl font-semibold">
        {search.totalCount} result{search.totalCount === 1 ? '' : 's'} for “{search.query}”
      </h1>
      {search.items.length === 0 ? (
        <p className="text-zinc-400">Nothing matched. Try fewer or different words.</p>
      ) : (
        <div className="grid grid-cols-[repeat(auto-fill,minmax(9rem,1fr))] gap-4">
          {search.items.map((title) => (
            <TitleCard key={title.id} title={title} />
          ))}
        </div>
      )}
    </div>
  );
}

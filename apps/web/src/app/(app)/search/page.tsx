import { Sparkles } from 'lucide-react';
import type { Metadata } from 'next';
import Link from 'next/link';
import { TitleCard } from '@/components/title-card';
import { fetchPage } from '@/lib/apollo/server';
import { SEARCH_PAGE, SEMANTIC_SEARCH_PAGE } from '@/lib/graphql';
import { parseSearchParams, type SearchMode } from '@/lib/utils';

export const metadata: Metadata = { title: 'Search' };

function ModeSwitch({ query, mode }: { query: string; mode: SearchMode }) {
  const other: SearchMode = mode === 'semantic' ? 'keyword' : 'semantic';
  const params = new URLSearchParams({ q: query, ...(other === 'keyword' ? { mode: other } : {}) });
  return (
    <Link href={`/search?${params.toString()}`} className="text-sm text-brand hover:underline">
      {other === 'keyword' ? 'Search by exact words instead' : 'Search by meaning instead'}
    </Link>
  );
}

async function SemanticResults({ query }: { query: string }) {
  const { semanticSearch: hits } = await fetchPage(SEMANTIC_SEARCH_PAGE, { query });
  if (hits.length === 0) {
    return <p className="text-zinc-400">Nothing matched. Try describing it differently.</p>;
  }
  return (
    <ol className="grid grid-cols-[repeat(auto-fill,minmax(9rem,1fr))] gap-x-4 gap-y-6">
      {hits.map((hit) => (
        <li key={hit.title.id} className="space-y-1">
          <TitleCard title={hit.title} />
          <p className="flex gap-1 text-xs text-zinc-400" title="Why this matched">
            <Sparkles className="mt-0.5 size-3 shrink-0 text-brand" aria-hidden />
            <span>
              <span className="sr-only">Why this matched: </span>
              {hit.why}
            </span>
          </p>
        </li>
      ))}
    </ol>
  );
}

async function KeywordResults({ query }: { query: string }) {
  const { search } = await fetchPage(SEARCH_PAGE, { query });
  if (search.items.length === 0) {
    return <p className="text-zinc-400">Nothing matched. Try fewer or different words.</p>;
  }
  return (
    <div className="grid grid-cols-[repeat(auto-fill,minmax(9rem,1fr))] gap-4">
      {search.items.map((title) => (
        <TitleCard key={title.id} title={title} />
      ))}
    </div>
  );
}

export default async function SearchPage(props: PageProps<'/search'>) {
  const searchParams = await props.searchParams;
  const { query, mode } = parseSearchParams(searchParams.q, searchParams.mode);

  if (!query) {
    return (
      <p className="text-zinc-400">
        Describe what you feel like watching, e.g. “a tense heist thriller” or “feel-good family
        movie”, or type a title.
      </p>
    );
  }

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h1 className="text-2xl font-semibold">
          {mode === 'semantic' ? 'Best matches' : 'Titles matching'} for “{query}”
        </h1>
        <ModeSwitch query={query} mode={mode} />
      </div>
      {mode === 'semantic' ? <SemanticResults query={query} /> : <KeywordResults query={query} />}
    </div>
  );
}

'use client';

import Image from 'next/image';
import Link from 'next/link';
import { useMemo } from 'react';
import type { TvRail } from '@/lib/graphql';
import { TvFacts } from './tv-facts';
import { TvHint } from './tv-hint';
import { TvPoster } from './tv-poster';
import { useTvNavigation } from './use-tv-navigation';

/**
 * The TV home: a hero for the focused title above rows of posters. Everything here came in
 * one query sent as a SMART_TV: TV-sized artwork, the short synopsis, at most 6 rails.
 */
export function TvHome({ rails }: { rails: TvRail[] }) {
  const rowLengths = useMemo(() => rails.map((rail) => rail.items.edges.length), [rails]);
  const { row, column, itemProps } = useTvNavigation(rowLengths);
  const focused = rails[row]?.items.edges[column]?.node;

  return (
    <div className="flex h-screen flex-col overflow-hidden">
      <section className="relative isolate h-[42vh] shrink-0 px-16 pt-12" aria-live="polite">
        {focused?.backdrop && (
          <Image
            key={focused.id}
            src={focused.backdrop.url}
            alt=""
            fill
            className="-z-10 object-cover opacity-50"
          />
        )}
        <div className="absolute inset-0 -z-10 bg-gradient-to-r from-black via-black/70 to-transparent" />
        <div className="absolute inset-0 -z-10 bg-gradient-to-t from-black to-transparent" />
        {focused && (
          <div className="max-w-3xl space-y-4">
            <h1 className="text-6xl font-bold tracking-tight">{focused.name}</h1>
            <TvFacts title={focused} />
            <p className="line-clamp-3 text-xl text-zinc-200">{focused.synopsis}</p>
          </div>
        )}
      </section>

      <div className="no-scrollbar flex-1 space-y-8 overflow-y-auto pb-24">
        {rails.map((rail, railIndex) => (
          <section key={rail.id} aria-label={rail.name}>
            <h2 className="mb-2 px-16 text-2xl font-semibold text-zinc-200">{rail.name}</h2>
            <div className="no-scrollbar flex gap-6 overflow-x-auto px-16 py-5">
              {rail.items.edges.map(({ node }, itemIndex) => (
                <Link
                  key={node.id}
                  href={`/tv/title/${node.slug}`}
                  aria-label={node.name}
                  // The margins keep the rail's heading in view when focus scrolls to it.
                  className="group scroll-mt-14 scroll-mb-16 outline-none"
                  {...itemProps(railIndex, itemIndex)}
                >
                  <TvPoster title={node} />
                </Link>
              ))}
            </div>
          </section>
        ))}
      </div>
      <TvHint />
    </div>
  );
}

import { EntitlementBadge } from '@/components/entitlement-badge';
import type { TvTitleCard } from '@/lib/graphql';

/** Year, rating and what the viewer's plan allows, in a line. */
export function TvFacts({ title }: { title: TvTitleCard }) {
  return (
    <div className="flex flex-wrap items-center gap-3 text-lg text-zinc-300">
      {title.releaseYear !== null && <span>{title.releaseYear}</span>}
      <span className="rounded border border-zinc-500 px-2 text-sm">
        {title.maturityRating.replaceAll('_', ' ')}
      </span>
      {title.type === 'SERIES' && <span>Series</span>}
      <EntitlementBadge entitlement={title.entitlement} />
    </div>
  );
}

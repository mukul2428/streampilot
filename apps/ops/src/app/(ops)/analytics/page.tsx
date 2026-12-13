import type { Metadata } from 'next';
import Link from 'next/link';
import { bffQuery } from '@/lib/bff';
import { formatChange, formatCount, formatPercent } from '@/lib/format';
import { cn } from '@/lib/utils';

export const metadata: Metadata = { title: 'Playback analytics' };

interface ErrorsData {
  topPlaybackErrors: {
    days: number;
    from: string;
    to: string;
    totalStarts: number;
    totalErrors: number;
    items: {
      code: string;
      count: number;
      previousCount: number;
      titles: { titleId: string; name: string; count: number }[];
    }[];
  };
}

const WINDOWS = [1, 7, 30];

/**
 * Playback quality from the telemetry pipeline (player -> playback service -> Kafka ->
 * catalog consumer -> daily stats): error rate and the errors that hurt most.
 */
export default async function AnalyticsPage(props: PageProps<'/analytics'>) {
  const { days: daysParam } = await props.searchParams;
  const days = WINDOWS.includes(Number(daysParam)) ? Number(daysParam) : 7;
  const { topPlaybackErrors: stats } = await bffQuery<ErrorsData>(
    `query Errors($days: Int!) {
      topPlaybackErrors(days: $days, first: 10) {
        days from to totalStarts totalErrors
        items { code count previousCount titles { titleId name count } }
      }
    }`,
    { days },
  );
  const errorRate = stats.totalStarts === 0 ? 0 : stats.totalErrors / stats.totalStarts;

  return (
    <div className="space-y-6">
      <div className="flex items-center gap-4">
        <h1 className="text-2xl font-semibold">Playback analytics</h1>
        <nav className="ml-auto flex gap-1 text-sm" aria-label="Time window">
          {WINDOWS.map((window) => (
            <Link
              key={window}
              href={`/analytics?days=${window}`}
              className={cn(
                'rounded-md px-3 py-1.5',
                window === days ? 'bg-zinc-800 text-zinc-100' : 'text-zinc-400 hover:bg-zinc-900',
              )}
            >
              {window === 1 ? '24 hours' : `${window} days`}
            </Link>
          ))}
        </nav>
      </div>
      <p className="text-sm text-zinc-400">
        {stats.from} to {stats.to} (UTC)
      </p>
      <section className="grid grid-cols-3 gap-4">
        {[
          ['Playback starts', formatCount(stats.totalStarts)],
          ['Errors', formatCount(stats.totalErrors)],
          ['Error rate', formatPercent(errorRate, 2)],
        ].map(([label, value]) => (
          <div key={label} className="rounded-lg bg-zinc-900 p-4 ring-1 ring-zinc-800">
            <p className="text-sm text-zinc-400">{label}</p>
            <p className="mt-1 text-2xl font-semibold tabular-nums">{value}</p>
          </div>
        ))}
      </section>
      <section className="space-y-2">
        <h2 className="text-lg font-semibold">Top errors</h2>
        {stats.items.length === 0 ? (
          <p className="text-sm text-zinc-400">No playback errors in this window.</p>
        ) : (
          <table className="w-full text-sm">
            <thead className="text-left text-zinc-400">
              <tr>
                <th className="py-2">Code</th>
                <th className="text-right">Count</th>
                <th className="text-right">vs previous</th>
                <th className="pl-6">Most affected titles</th>
              </tr>
            </thead>
            <tbody>
              {stats.items.map((item) => (
                <tr key={item.code} className="border-t border-zinc-800">
                  <td className="py-2 font-mono">{item.code}</td>
                  <td className="text-right tabular-nums">{formatCount(item.count)}</td>
                  <td className="text-right tabular-nums text-zinc-400">
                    {formatChange(item.count, item.previousCount)}
                  </td>
                  <td className="pl-6 text-zinc-300">
                    {item.titles.map((t) => `${t.name} (${t.count})`).join(', ')}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </section>
    </div>
  );
}

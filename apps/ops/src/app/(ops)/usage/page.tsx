import type { Metadata } from 'next';
import Link from 'next/link';
import { bffQuery } from '@/lib/bff';
import { formatCount, formatPercent, formatUsd } from '@/lib/format';
import { cn } from '@/lib/utils';

export const metadata: Metadata = { title: 'AI usage' };

interface UsageData {
  aiUsage: {
    days: number;
    totalCostUsd: number;
    totalSavedUsd: number;
    cacheHitRate: number;
    rows: {
      agent: string;
      operation: string;
      provider: string;
      model: string;
      calls: number;
      cacheHits: number;
      inputTokens: number;
      outputTokens: number;
      costUsd: number;
      savedUsd: number;
      avgLatencyMs: number;
    }[];
    guardrails: { stage: string; rule: string; action: string; events: number }[];
  };
}

const QUERY = `query Usage($days: Int!) {
  aiUsage(days: $days) {
    days totalCostUsd totalSavedUsd cacheHitRate
    rows { agent operation provider model calls cacheHits inputTokens outputTokens costUsd savedUsd avgLatencyMs }
    guardrails { stage rule action events }
  }
}`;

const WINDOWS = [1, 7, 30];

function Stat({ label, value, hint }: { label: string; value: string; hint?: string }) {
  return (
    <div className="rounded-lg bg-zinc-900 p-4 ring-1 ring-zinc-800">
      <p className="text-sm text-zinc-400">{label}</p>
      <p className="mt-1 text-2xl font-semibold tabular-nums">{value}</p>
      {hint && <p className="mt-1 text-xs text-zinc-500">{hint}</p>}
    </div>
  );
}

/** Model calls, cost, semantic-cache savings and guardrail events (spec 8.2, 8.5). */
export default async function UsagePage(props: PageProps<'/usage'>) {
  const { days: daysParam } = await props.searchParams;
  const days = WINDOWS.includes(Number(daysParam)) ? Number(daysParam) : 7;
  const { aiUsage: usage } = await bffQuery<UsageData>(QUERY, { days });
  const calls = usage.rows.reduce((sum, row) => sum + row.calls, 0);
  const blocked = usage.guardrails
    .filter((g) => g.action === 'blocked')
    .reduce((sum, g) => sum + g.events, 0);

  return (
    <div className="space-y-8">
      <div className="flex items-center gap-4">
        <h1 className="text-2xl font-semibold">AI usage</h1>
        <nav className="ml-auto flex gap-1 text-sm" aria-label="Time window">
          {WINDOWS.map((window) => (
            <Link
              key={window}
              href={`/usage?days=${window}`}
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

      <section className="grid grid-cols-2 gap-4 md:grid-cols-4">
        <Stat label="Model calls" value={formatCount(calls)} />
        <Stat label="Cost" value={formatUsd(usage.totalCostUsd)} hint="Local models cost $0" />
        <Stat
          label="Semantic cache"
          value={formatPercent(usage.cacheHitRate)}
          hint={`${formatUsd(usage.totalSavedUsd)} saved`}
        />
        <Stat label="Blocked by guardrails" value={formatCount(blocked)} />
      </section>

      <section className="space-y-3">
        <h2 className="text-lg font-semibold">By feature and model</h2>
        <div className="overflow-x-auto rounded-lg ring-1 ring-zinc-800">
          <table className="w-full text-sm">
            <thead className="bg-zinc-900 text-left text-zinc-400">
              <tr>
                {[
                  'Feature',
                  'Model',
                  'Calls',
                  'Cache hits',
                  'Tokens in / out',
                  'Cost',
                  'Avg latency',
                ].map((heading) => (
                  <th key={heading} className="px-3 py-2 font-medium">
                    {heading}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody className="divide-y divide-zinc-800">
              {usage.rows.map((row) => (
                <tr key={`${row.agent}-${row.operation}-${row.model}`}>
                  <td className="px-3 py-2">
                    {row.agent} <span className="text-zinc-500">{row.operation}</span>
                  </td>
                  <td className="px-3 py-2 text-zinc-300">
                    {row.provider}:{row.model}
                  </td>
                  <td className="px-3 py-2 tabular-nums">{formatCount(row.calls)}</td>
                  <td className="px-3 py-2 tabular-nums">{formatCount(row.cacheHits)}</td>
                  <td className="px-3 py-2 tabular-nums">
                    {formatCount(row.inputTokens)} / {formatCount(row.outputTokens)}
                  </td>
                  <td className="px-3 py-2 tabular-nums">{formatUsd(row.costUsd)}</td>
                  <td className="px-3 py-2 tabular-nums">{formatCount(row.avgLatencyMs)} ms</td>
                </tr>
              ))}
              {usage.rows.length === 0 && (
                <tr>
                  <td colSpan={7} className="px-3 py-6 text-center text-zinc-500">
                    No model calls in this window.
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </section>

      <section className="space-y-3">
        <h2 className="text-lg font-semibold">Guardrail events</h2>
        {usage.guardrails.length === 0 ? (
          <p className="text-sm text-zinc-500">No guardrail fired in this window.</p>
        ) : (
          <ul className="grid gap-2 md:grid-cols-2">
            {usage.guardrails.map((event) => (
              <li
                key={`${event.stage}-${event.rule}-${event.action}`}
                className="flex items-center justify-between rounded-md bg-zinc-900 px-3 py-2 text-sm ring-1 ring-zinc-800"
              >
                <span>
                  <span className="text-zinc-500">{event.stage}</span> {event.rule}{' '}
                  <span
                    className={cn(
                      'rounded px-1.5 py-0.5 text-xs',
                      event.action === 'blocked'
                        ? 'bg-red-950 text-red-300'
                        : 'bg-zinc-800 text-zinc-300',
                    )}
                  >
                    {event.action}
                  </span>
                </span>
                <span className="tabular-nums">{formatCount(event.events)}</span>
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  );
}

import { type SeedTitle } from './catalog';
import { SeededRandom } from './random';

/**
 * Synthetic playback analytics, used until the telemetry pipeline writes real numbers
 * (Phase 4). Deterministic for a given end date, with a realistic shape: a few popular
 * titles and a long tail, weekend peaks, and a handful of "problem" titles whose
 * MANIFEST_TIMEOUT errors spike over the last days, so ops questions have real answers.
 */

export const PLAYBACK_ERROR_CODES = [
  'MANIFEST_TIMEOUT',
  'SEGMENT_NOT_FOUND',
  'DRM_LICENSE_FAILED',
  'DECODER_ERROR',
  'NETWORK_DROPPED',
  'ENTITLEMENT_DENIED',
] as const;
export type PlaybackErrorCode = (typeof PLAYBACK_ERROR_CODES)[number];

export interface SeedDailyStats {
  titleId: string;
  date: Date;
  starts: number;
  completes: number;
  errors: number;
  avgBitrateKbps: number;
  avgStartupMs: number;
  rebufferRatio: number;
}

export interface SeedErrorStats {
  titleId: string;
  date: Date;
  errorCode: PlaybackErrorCode;
  count: number;
}

export interface AnalyticsSeed {
  daily: SeedDailyStats[];
  errors: SeedErrorStats[];
  /** Titles with the injected error spike (for tests and the demo script). */
  problemTitleIds: string[];
}

const DAY_MS = 86_400_000;
const PROBLEM_TITLES = 3;
/**
 * As long as the 3-day window of "which errors went up in the last 3 days?". A longer spike
 * would also fill the window before it, and weekend traffic in that window could then hide
 * the rise.
 */
const SPIKE_DAYS = 3;
// Usual share of each error code among a title's errors.
const ERROR_MIX: [PlaybackErrorCode, number][] = [
  ['NETWORK_DROPPED', 0.35],
  ['SEGMENT_NOT_FOUND', 0.2],
  ['MANIFEST_TIMEOUT', 0.15],
  ['DECODER_ERROR', 0.12],
  ['DRM_LICENSE_FAILED', 0.1],
  ['ENTITLEMENT_DENIED', 0.08],
];

/** Midnight UTC of the given day. */
export function utcDay(date: Date): Date {
  return new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
}

export function buildPlaybackAnalytics(
  titles: readonly SeedTitle[],
  options: { endDate: Date; days?: number; seed?: number },
): AnalyticsSeed {
  const days = options.days ?? 30;
  const end = utcDay(options.endDate);
  const random = new SeededRandom(options.seed ?? 7);
  const playable = titles.filter((t) => t.status === 'PUBLISHED' && t.type !== 'EPISODE');
  // Popularity follows a power law over a shuffled order: a few hits, a long tail.
  const ranked = random.sample(playable, playable.length);
  const problems = new Set(ranked.slice(5, 5 + PROBLEM_TITLES).map((t) => t.id));

  const daily: SeedDailyStats[] = [];
  const errors: SeedErrorStats[] = [];
  ranked.forEach((title, rank) => {
    const base = 4000 / Math.pow(rank + 1, 0.8);
    const completion = 0.45 + random.next() * 0.4;
    const errorRate = 0.003 + random.next() * 0.012;
    const startupMs = 700 + random.int(0, 900);
    for (let back = days - 1; back >= 0; back -= 1) {
      const date = new Date(end.getTime() - back * DAY_MS);
      const weekend = [0, 6].includes(date.getUTCDay()) ? 1.35 : 1;
      const starts = Math.max(1, Math.round(base * weekend * (0.8 + random.next() * 0.4)));
      const spiking = problems.has(title.id) && back < SPIKE_DAYS;
      const rate = spiking ? errorRate + 0.06 + random.next() * 0.04 : errorRate;
      const errorCount = Math.round(starts * rate);
      daily.push({
        titleId: title.id,
        date,
        starts,
        completes: Math.round(starts * completion * (spiking ? 0.7 : 1)),
        errors: errorCount,
        avgBitrateKbps: 2800 + random.int(0, 2400),
        avgStartupMs: spiking ? startupMs * 3 : startupMs + random.int(-100, 100),
        rebufferRatio: Number(((spiking ? 0.04 : 0.004) + random.next() * 0.01).toFixed(4)),
      });
      errors.push(...splitErrors(title.id, date, errorCount, spiking));
    }
  });
  return { daily, errors, problemTitleIds: [...problems] };
}

function splitErrors(
  titleId: string,
  date: Date,
  total: number,
  spiking: boolean,
): SeedErrorStats[] {
  if (total === 0) return [];
  const mix: [PlaybackErrorCode, number][] = spiking
    ? [
        ['MANIFEST_TIMEOUT', 0.8],
        ['NETWORK_DROPPED', 0.2],
      ]
    : ERROR_MIX;
  const rows: SeedErrorStats[] = [];
  let left = total;
  mix.forEach(([errorCode, share], index) => {
    const count = index === mix.length - 1 ? left : Math.min(left, Math.round(total * share));
    left -= count;
    if (count > 0) rows.push({ titleId, date, errorCode, count });
  });
  return rows;
}

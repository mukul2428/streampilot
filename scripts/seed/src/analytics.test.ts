import { buildPlaybackAnalytics, PLAYBACK_ERROR_CODES, utcDay } from './analytics';
import { buildCatalog } from './catalog';

describe('buildPlaybackAnalytics', () => {
  const { titles } = buildCatalog();
  const endDate = new Date('2026-12-13T15:30:00Z');
  const seed = buildPlaybackAnalytics(titles, { endDate, days: 30 });

  it('is deterministic for an end date', () => {
    expect(buildPlaybackAnalytics(titles, { endDate, days: 30 })).toEqual(seed);
  });

  it('covers every published movie and series for each day, ending at the end date', () => {
    const playable = titles.filter((t) => t.status === 'PUBLISHED' && t.type !== 'EPISODE');
    expect(seed.daily).toHaveLength(playable.length * 30);
    const dates = seed.daily.map((row) => row.date.getTime());
    expect(Math.max(...dates)).toBe(utcDay(endDate).getTime());
    expect(Math.min(...dates)).toBe(utcDay(endDate).getTime() - 29 * 86_400_000);
  });

  it('keeps the error breakdown consistent with the daily totals', () => {
    const byKey = new Map<string, number>();
    for (const row of seed.errors) {
      expect(PLAYBACK_ERROR_CODES).toContain(row.errorCode);
      const key = `${row.titleId}|${row.date.toISOString()}`;
      byKey.set(key, (byKey.get(key) ?? 0) + row.count);
    }
    for (const row of seed.daily) {
      expect(byKey.get(`${row.titleId}|${row.date.toISOString()}`) ?? 0).toBe(row.errors);
      expect(row.completes).toBeLessThanOrEqual(row.starts);
    }
  });

  it('makes MANIFEST_TIMEOUT spike on the problem titles in the last days', () => {
    expect(seed.problemTitleIds).toHaveLength(3);
    const lastDay = utcDay(endDate).getTime();
    const recent = seed.errors.filter(
      (row) => row.date.getTime() === lastDay && row.errorCode === 'MANIFEST_TIMEOUT',
    );
    const top = [...recent].sort((a, b) => b.count - a.count).slice(0, 3);
    expect(top.map((row) => row.titleId).sort()).toEqual([...seed.problemTitleIds].sort());
  });
});

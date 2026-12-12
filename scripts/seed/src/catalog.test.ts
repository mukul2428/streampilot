import { buildCatalog, MOVIE_COUNT, SERIES_COUNT } from './catalog';
import { SeededRandom, slugify, stableUuid } from './random';
import { DEMO_USERS, demoTitleGrants } from './users';

describe('buildCatalog', () => {
  const catalog = buildCatalog();

  it('is deterministic', () => {
    expect(buildCatalog()).toEqual(catalog);
    expect(buildCatalog(7).titles[0]?.name).not.toBe(catalog.titles[0]?.name);
  });

  it('has ~200 movies and series plus their episodes', () => {
    const byType = (type: string) => catalog.titles.filter((title) => title.type === type);
    expect(byType('MOVIE')).toHaveLength(MOVIE_COUNT);
    expect(byType('SERIES')).toHaveLength(SERIES_COUNT);
    expect(byType('EPISODE').length).toBeGreaterThanOrEqual(SERIES_COUNT * 6);
  });

  it('has unique ids and slugs, and every episode points at a series', () => {
    const ids = new Set(catalog.titles.map((title) => title.id));
    const slugs = new Set(catalog.titles.map((title) => title.slug));
    expect(ids.size).toBe(catalog.titles.length);
    expect(slugs.size).toBe(catalog.titles.length);

    const series = new Set(catalog.titles.filter((t) => t.type === 'SERIES').map((t) => t.id));
    for (const episode of catalog.titles.filter((title) => title.type === 'EPISODE')) {
      expect(series.has(episode.parentId ?? '')).toBe(true);
    }
  });

  it('keeps a few titles unpublished, and only published titles in rails', () => {
    const unpublished = catalog.titles.filter((title) => title.status !== 'PUBLISHED');
    expect(unpublished.length).toBeGreaterThan(0);
    const byId = new Map(catalog.titles.map((title) => [title.id, title]));
    for (const collection of catalog.collections) {
      expect(collection.titleIds.length).toBeGreaterThan(0);
      for (const id of collection.titleIds) {
        expect(byId.get(id)?.status).toBe('PUBLISHED');
        expect(byId.get(id)?.type).not.toBe('EPISODE');
      }
    }
  });

  it('has device-specific rails', () => {
    const mobileOnly = catalog.collections.find((c) => c.slug === 'quick-watches');
    expect(mobileOnly?.deviceTargets).toEqual(['MOBILE']);
  });

  it('grants the FREE demo user a few promo titles', () => {
    const grants = demoTitleGrants(catalog);
    const free = DEMO_USERS.find((user) => user.username === 'free');
    expect(grants).toHaveLength(8);
    expect(grants.every((grant) => grant.userId === free?.userId)).toBe(true);
  });
});

describe('helpers', () => {
  it('makes stable, well-formed UUIDs', () => {
    expect(stableUuid('title:x')).toBe(stableUuid('title:x'));
    expect(stableUuid('title:x')).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    );
  });

  it('slugifies', () => {
    expect(slugify("Critics' Picks — 2026!")).toBe('critics-picks-2026');
  });

  it('samples without repeats and refuses empty picks', () => {
    const random = new SeededRandom(1);
    const sample = random.sample([1, 2, 3, 4, 5], 3);
    expect(new Set(sample).size).toBe(3);
    expect(() => random.pick([])).toThrow('empty list');
  });
});

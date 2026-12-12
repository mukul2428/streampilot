import { SeededRandom, slugify, stableUuid } from './random';

export type TitleType = 'MOVIE' | 'SERIES' | 'EPISODE';
export type MaturityRating = 'U' | 'UA7' | 'UA13' | 'UA16' | 'A';
export type TitleStatus =
  'DRAFT' | 'ENRICHING' | 'IN_REVIEW' | 'PUBLISHED' | 'REJECTED' | 'ARCHIVED';
export type DeviceType = 'WEB' | 'MOBILE' | 'SMART_TV' | 'STB';

export interface SeedTitle {
  id: string;
  slug: string;
  type: TitleType;
  parentId: string | null;
  seasonNumber: number | null;
  episodeNumber: number | null;
  name: string;
  synopsis: string;
  shortSynopsis: string;
  releaseYear: number;
  durationSec: number | null;
  maturityRating: MaturityRating;
  languages: string[];
  genres: string[];
  moods: string[];
  tags: string[];
  cast: { name: string; role: string }[];
  posterUrl: string;
  backdropUrl: string;
  mediaKey: string | null;
  status: TitleStatus;
  publishedAt: Date | null;
}

export interface SeedCollection {
  id: string;
  slug: string;
  name: string;
  sortOrder: number;
  titleIds: string[];
  deviceTargets: DeviceType[];
}

export interface CatalogSeed {
  titles: SeedTitle[];
  collections: SeedCollection[];
}

/**
 * Names of the public HLS test streams seeded titles play (media key `sample:<name>`).
 * The playback service owns the name → URL mapping; real uploads (Phase 4) use S3 keys.
 */
export const SAMPLE_STREAM_KEYS = [
  'big-buck-bunny',
  'tears-of-steel',
  'angel-one',
  'mux-test',
  'tears-of-steel-usp',
] as const;

const GENRES = [
  'Drama',
  'Comedy',
  'Thriller',
  'Action',
  'Sci-Fi',
  'Romance',
  'Documentary',
  'Animation',
  'Crime',
  'Fantasy',
  'Horror',
  'Family',
  'Mystery',
  'Adventure',
] as const;

const MOODS = [
  'feel-good',
  'dark',
  'suspenseful',
  'heartwarming',
  'thought-provoking',
  'funny',
  'romantic',
  'inspiring',
  'tense',
  'nostalgic',
  'mind-bending',
  'uplifting',
] as const;

const TAGS = [
  'friendship',
  'based on a true story',
  'coming of age',
  'heist',
  'time travel',
  'small town',
  'road trip',
  'family secrets',
  'underdog',
  'space',
  'revenge',
  'sports',
  'music',
  'courtroom',
  'survival',
  'artificial intelligence',
  'cricket',
  'monsoon',
  'wedding',
  'detective',
] as const;

const LANGUAGES = ['en', 'hi', 'ta', 'te', 'es', 'ko', 'ja', 'fr'] as const;

const ADJECTIVES = [
  'Last',
  'Silent',
  'Broken',
  'Golden',
  'Hidden',
  'Crimson',
  'Endless',
  'Forgotten',
  'Midnight',
  'Wild',
  'Distant',
  'Paper',
  'Electric',
  'Burning',
  'Quiet',
  'Northern',
  'Glass',
  'Restless',
  'Hollow',
  'Second',
] as const;

const NOUNS = [
  'Horizon',
  'Monsoon',
  'Signal',
  'Harbour',
  'Kingdom',
  'Promise',
  'Orbit',
  'Letters',
  'Frontier',
  'Echo',
  'Lanterns',
  'Tide',
  'Station',
  'Garden',
  'Season',
  'Compass',
  'Heist',
  'Summer',
  'Empire',
  'Express',
  'Island',
  'Verdict',
  'Circuit',
  'Mirage',
] as const;

const FIRST_NAMES = [
  'Aarav',
  'Meera',
  'Kabir',
  'Ananya',
  'Rohan',
  'Isha',
  'Vikram',
  'Zoya',
  'Daniel',
  'Sofia',
  'Hiro',
  'Min-jun',
  'Camille',
  'Lucas',
  'Priya',
  'Arjun',
  'Nora',
  'Mateo',
  'Leila',
  'Sam',
] as const;

const LAST_NAMES = [
  'Sharma',
  'Iyer',
  'Khan',
  'Reddy',
  'Kapoor',
  'Fernandes',
  'Tanaka',
  'Park',
  'Dubois',
  'Garcia',
  'Mehta',
  'Bose',
  'Nair',
  'Wright',
  'Okafor',
  'Silva',
] as const;

const PROTAGONISTS = [
  'a retired detective',
  'two estranged sisters',
  'a young cricketer',
  'a night-shift nurse',
  'a struggling musician',
  'an AI researcher',
  'a small-town teacher',
  'a group of college friends',
  'a disgraced pilot',
  'a street-food vendor',
  'an ageing film star',
  'a teenage hacker',
] as const;

const CONFLICTS = [
  'must solve one last case before the monsoon floods the city',
  'reunite to save the family home from being sold',
  'fights for a place on the national team against all odds',
  'uncovers a secret that could bring down a powerful family',
  'gets one chance at the competition that could change everything',
  'discovers that their creation has started making its own decisions',
  'takes an unlikely road trip across the country',
  'plans an impossible heist on the night of a city-wide blackout',
  'is pulled back into the world they swore to leave behind',
  'must survive a winter cut off from the rest of the world',
] as const;

const OUTCOMES = [
  'a story about friendship, second chances and finding home.',
  'a tense ride where nobody is quite who they seem.',
  'a warm, funny look at the people we choose as family.',
  'a gripping tale of ambition, loyalty and the price of success.',
  'a mind-bending journey that asks what it means to be human.',
  'an uplifting story about never giving up on a dream.',
] as const;

const RATINGS: readonly MaturityRating[] = ['U', 'UA7', 'UA13', 'UA16', 'A'];

/** Which public test stream a title plays (all titles reuse a few freely licensed streams). */
const STREAM_KEYS = SAMPLE_STREAM_KEYS;

function images(slug: string): { posterUrl: string; backdropUrl: string } {
  // picsum.photos stands in for an image CDN: deterministic per seed, resizable by URL.
  return {
    posterUrl: `https://picsum.photos/seed/${slug}-poster/600/900`,
    backdropUrl: `https://picsum.photos/seed/${slug}-backdrop/1280/720`,
  };
}

function maturityFor(genres: readonly string[], random: SeededRandom): MaturityRating {
  if (genres.includes('Horror')) return 'A';
  if (genres.includes('Family') || genres.includes('Animation')) return random.pick(['U', 'UA7']);
  if (genres.includes('Crime') || genres.includes('Thriller')) return random.pick(['UA16', 'A']);
  return random.pick(RATINGS);
}

function moodsFor(genres: readonly string[], random: SeededRandom): string[] {
  const affinity: Record<string, string[]> = {
    Comedy: ['funny', 'feel-good'],
    Family: ['heartwarming', 'feel-good'],
    Romance: ['romantic', 'heartwarming'],
    Thriller: ['suspenseful', 'tense'],
    Horror: ['dark', 'tense'],
    Crime: ['dark', 'suspenseful'],
    'Sci-Fi': ['mind-bending', 'thought-provoking'],
    Documentary: ['thought-provoking', 'inspiring'],
    Drama: ['thought-provoking', 'inspiring'],
    Animation: ['feel-good', 'uplifting'],
  };
  const moods = new Set<string>();
  for (const genre of genres) {
    for (const mood of affinity[genre] ?? []) moods.add(mood);
  }
  moods.add(random.pick(MOODS));
  return [...moods].slice(0, 3);
}

function synopsisFor(random: SeededRandom): { synopsis: string; shortSynopsis: string } {
  const who = random.pick(PROTAGONISTS);
  const what = random.pick(CONFLICTS);
  const outcome = random.pick(OUTCOMES);
  const shortSynopsis = `${who[0]?.toUpperCase() ?? ''}${who.slice(1)} ${what}.`;
  return {
    shortSynopsis,
    synopsis: `${shortSynopsis} ${outcome[0]?.toUpperCase() ?? ''}${outcome.slice(1)}`,
  };
}

function castFor(random: SeededRandom): { name: string; role: string }[] {
  const lead = `${random.pick(FIRST_NAMES)} ${random.pick(LAST_NAMES)}`;
  const second = `${random.pick(FIRST_NAMES)} ${random.pick(LAST_NAMES)}`;
  const director = `${random.pick(FIRST_NAMES)} ${random.pick(LAST_NAMES)}`;
  return [
    { name: lead, role: 'Lead' },
    { name: second, role: 'Supporting' },
    { name: director, role: 'Director' },
  ];
}

function uniqueName(random: SeededRandom, used: Set<string>): string {
  for (;;) {
    const name =
      random.next() < 0.5
        ? `The ${random.pick(ADJECTIVES)} ${random.pick(NOUNS)}`
        : `${random.pick(ADJECTIVES)} ${random.pick(NOUNS)}`;
    const withSuffix = used.has(name) ? `${name} ${random.int(2, 4)}` : name;
    if (!used.has(withSuffix)) {
      used.add(withSuffix);
      return withSuffix;
    }
  }
}

export const MOVIE_COUNT = 180;
export const SERIES_COUNT = 12;
const EPISODES_PER_SEASON = 6;

/** Titles that the demo pipeline has not approved yet: hidden from viewers. */
const UNPUBLISHED_STATUSES: readonly TitleStatus[] = [
  'DRAFT',
  'IN_REVIEW',
  'IN_REVIEW',
  'REJECTED',
];

/** Build the full synthetic catalog. Pure and deterministic. */
export function buildCatalog(seed = 42): CatalogSeed {
  const random = new SeededRandom(seed);
  const usedNames = new Set<string>();
  const titles: SeedTitle[] = [];
  const baseDate = new Date('2026-01-01T00:00:00Z');

  for (let index = 0; index < MOVIE_COUNT; index += 1) {
    const name = uniqueName(random, usedNames);
    const slug = slugify(name);
    const genres = random.sample(GENRES, random.int(1, 3));
    const { synopsis, shortSynopsis } = synopsisFor(random);
    // The last few movies stay in the approval pipeline, so viewers never see them.
    const status: TitleStatus =
      index >= MOVIE_COUNT - UNPUBLISHED_STATUSES.length * 2
        ? (UNPUBLISHED_STATUSES[index % UNPUBLISHED_STATUSES.length] ?? 'DRAFT')
        : 'PUBLISHED';
    titles.push({
      id: stableUuid(`title:${slug}`),
      slug,
      type: 'MOVIE',
      parentId: null,
      seasonNumber: null,
      episodeNumber: null,
      name,
      synopsis,
      shortSynopsis,
      releaseYear: random.int(1994, 2026),
      durationSec: random.int(78, 172) * 60,
      maturityRating: maturityFor(genres, random),
      languages: random.sample(LANGUAGES, random.int(1, 2)),
      genres,
      moods: moodsFor(genres, random),
      tags: random.sample(TAGS, random.int(2, 4)),
      cast: castFor(random),
      ...images(slug),
      mediaKey: `sample:${random.pick(STREAM_KEYS)}`,
      status,
      publishedAt:
        status === 'PUBLISHED' ? new Date(baseDate.getTime() - index * 86_400_000) : null,
    });
  }

  for (let index = 0; index < SERIES_COUNT; index += 1) {
    const name = uniqueName(random, usedNames);
    const slug = slugify(name);
    const genres = random.sample(GENRES, random.int(1, 2));
    const { synopsis, shortSynopsis } = synopsisFor(random);
    const releaseYear = random.int(2012, 2025);
    const maturityRating = maturityFor(genres, random);
    const languages = random.sample(LANGUAGES, random.int(1, 2));
    const streamKey = random.pick(STREAM_KEYS);
    const seriesId = stableUuid(`title:${slug}`);
    titles.push({
      id: seriesId,
      slug,
      type: 'SERIES',
      parentId: null,
      seasonNumber: null,
      episodeNumber: null,
      name,
      synopsis,
      shortSynopsis,
      releaseYear,
      durationSec: null,
      maturityRating,
      languages,
      genres,
      moods: moodsFor(genres, random),
      tags: random.sample(TAGS, random.int(2, 4)),
      cast: castFor(random),
      ...images(slug),
      mediaKey: null,
      status: 'PUBLISHED',
      publishedAt: new Date(baseDate.getTime() - index * 3 * 86_400_000),
    });

    const seasons = random.int(1, 3);
    for (let season = 1; season <= seasons; season += 1) {
      for (let episode = 1; episode <= EPISODES_PER_SEASON; episode += 1) {
        const episodeSlug = `${slug}-s${season}e${episode}`;
        const episodeName = `${random.pick(ADJECTIVES)} ${random.pick(NOUNS)}`;
        const episodeSynopsis = synopsisFor(random);
        titles.push({
          id: stableUuid(`title:${episodeSlug}`),
          slug: episodeSlug,
          type: 'EPISODE',
          parentId: seriesId,
          seasonNumber: season,
          episodeNumber: episode,
          name: episodeName,
          ...episodeSynopsis,
          releaseYear: releaseYear + season - 1,
          durationSec: random.int(22, 58) * 60,
          maturityRating,
          languages,
          genres,
          moods: [],
          tags: [],
          cast: [],
          ...images(episodeSlug),
          mediaKey: `sample:${streamKey}`,
          status: 'PUBLISHED',
          publishedAt: new Date(baseDate.getTime() - index * 3 * 86_400_000),
        });
      }
    }
  }

  return { titles, collections: buildCollections(titles, random) };
}

function buildCollections(titles: readonly SeedTitle[], random: SeededRandom): SeedCollection[] {
  const browsable = titles.filter(
    (title) => title.status === 'PUBLISHED' && title.type !== 'EPISODE',
  );
  const movies = browsable.filter((title) => title.type === 'MOVIE');
  const top = (items: readonly SeedTitle[], count = 20) =>
    items.slice(0, count).map((title) => title.id);
  const withGenre = (...genres: string[]) =>
    browsable.filter((title) => title.genres.some((genre) => genres.includes(genre)));
  const ALL: DeviceType[] = ['WEB', 'MOBILE', 'SMART_TV', 'STB'];

  const definitions: Omit<SeedCollection, 'id' | 'sortOrder'>[] = [
    {
      slug: 'trending-now',
      name: 'Trending Now',
      deviceTargets: ALL,
      titleIds: top(random.sample(browsable, 20)),
    },
    {
      slug: 'new-releases',
      name: 'New Releases',
      deviceTargets: ALL,
      titleIds: top([...browsable].sort((a, b) => b.releaseYear - a.releaseYear)),
    },
    {
      slug: 'feel-good-picks',
      name: 'Feel-Good Picks',
      deviceTargets: ALL,
      titleIds: top(browsable.filter((title) => title.moods.includes('feel-good'))),
    },
    {
      slug: 'binge-worthy-series',
      name: 'Binge-Worthy Series',
      deviceTargets: ALL,
      titleIds: top(browsable.filter((title) => title.type === 'SERIES')),
    },
    {
      slug: 'edge-of-your-seat',
      name: 'Edge-of-Your-Seat Thrillers',
      deviceTargets: ALL,
      titleIds: top(withGenre('Thriller', 'Crime', 'Mystery')),
    },
    {
      slug: 'family-time',
      name: 'Family Time',
      deviceTargets: ALL,
      titleIds: top(withGenre('Family', 'Animation')),
    },
    {
      slug: 'indian-cinema',
      name: 'Indian Cinema',
      deviceTargets: ALL,
      titleIds: top(
        browsable.filter((title) =>
          title.languages.some((lang) => ['hi', 'ta', 'te'].includes(lang)),
        ),
      ),
    },
    {
      // Device-specific rails: what the BFF's aggregation layer filters on.
      slug: 'quick-watches',
      name: 'Quick Watches (under 95 min)',
      deviceTargets: ['MOBILE'],
      titleIds: top(movies.filter((title) => (title.durationSec ?? 0) < 95 * 60)),
    },
    {
      slug: 'big-screen-epics',
      name: 'Big-Screen Epics',
      deviceTargets: ['SMART_TV', 'STB'],
      titleIds: top(movies.filter((title) => (title.durationSec ?? 0) > 140 * 60)),
    },
    {
      slug: 'critics-picks',
      name: "Critics' Picks",
      deviceTargets: ['WEB', 'SMART_TV'],
      titleIds: top(random.sample(withGenre('Drama', 'Documentary', 'Sci-Fi'), 20)),
    },
  ];

  return definitions.map((definition, sortOrder) => ({
    ...definition,
    id: stableUuid(`collection:${definition.slug}`),
    sortOrder,
  }));
}

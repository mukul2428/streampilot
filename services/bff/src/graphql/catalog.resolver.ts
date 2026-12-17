import { HttpStatus, Inject, Logger } from '@nestjs/common';
import { Args, Context, Int, Parent, Query, ResolveField, Resolver } from '@nestjs/graphql';
import { DomainError } from '@streampilot/nest-kit';
import { HttpError } from '@streampilot/resilience';
import { cacheKeys, type ResponseCache } from '../cache';
import { DEVICE_PROFILES, MAX_RAIL_ITEMS, sizedImageUrl } from '../devices';
import { BFF_ENV, type BffEnv } from '../env';
import { RESPONSE_CACHE } from '../tokens';
import { toTitle, type RequestContext } from './context';
import {
  asEnum,
  DeviceType,
  Entitlement,
  Image,
  MatchSource,
  Rail,
  SearchHit,
  SearchResult,
  SynopsisLength,
  Title,
  TitleConnection,
  TitleType,
} from './models';

/** Opaque offset cursor for connections over an ordered id list. */
const encodeOffset = (offset: number): string =>
  Buffer.from(`offset:${offset}`).toString('base64url');

function decodeOffset(cursor: string | undefined): number {
  if (cursor === undefined) return 0;
  const match = /^offset:(\d+)$/.exec(Buffer.from(cursor, 'base64url').toString('utf8'));
  if (!match?.[1])
    throw new DomainError('INVALID_CURSOR', 'Invalid pagination cursor', HttpStatus.BAD_REQUEST);
  return Number(match[1]) + 1;
}

function clampFirst(first: number, max: number, name = 'first'): number {
  if (first < 1)
    throw new DomainError('BAD_REQUEST', `\`${name}\` must be at least 1`, HttpStatus.BAD_REQUEST);
  return Math.min(first, max);
}

function searchTerm(query: string, maxLength: number): string {
  const term = query.trim();
  if (term.length === 0 || term.length > maxLength) {
    throw new DomainError(
      'BAD_REQUEST',
      `Search query must be 1-${maxLength} characters`,
      HttpStatus.BAD_REQUEST,
    );
  }
  return term;
}

/** The AI service returns at most 20 results per search or similar-titles call. */
const MAX_AI_RESULTS = 20;
/** The catalog's keyword search accepts queries up to 100 characters. */
const MAX_KEYWORD_QUERY = 100;
const KEYWORD_FALLBACK_WHY = 'Matched by keyword (smart search is unavailable right now)';

/** Rails on a typical home page, for the query cost estimate. */
const HOME_RAILS_ESTIMATE = 10;

interface CachedRail {
  id: string;
  slug: string;
  name: string;
  titleIds: string[];
}

@Resolver(() => Rail)
export class HomeResolver {
  constructor(
    @Inject(RESPONSE_CACHE) private readonly cache: ResponseCache,
    @Inject(BFF_ENV) private readonly env: BffEnv,
  ) {}

  /**
   * The aggregation layer: which rails, how many items and which image sizes
   * depend on the device. Rails are cached per device; entitlement is per user
   * and resolved fresh, so the cached part holds nothing user-specific.
   */
  @Query(() => [Rail], {
    description: 'Home page rails for a device class',
    // A home page has about ten rails; cost each rail's selection that many times.
    complexity: ({ childComplexity }) => HOME_RAILS_ESTIMATE * childComplexity,
  })
  async home(
    @Args('device', { type: () => DeviceType }) device: DeviceType,
    @Context() ctx: RequestContext,
  ): Promise<Rail[]> {
    const rails = await this.cache.getOrLoad<CachedRail[]>(
      cacheKeys.home(device),
      this.env.CACHE_HOME_TTL_SEC,
      async () => {
        const collections = await ctx.downstream.collections(device, await ctx.internalToken());
        return collections.map(({ id, slug, name, titleIds }) => ({ id, slug, name, titleIds }));
      },
    );
    // Fewer rails on a TV or set-top box: the catalog's order says which come first.
    return rails
      .slice(0, DEVICE_PROFILES[device].maxRails)
      .map((rail) => Object.assign(new Rail(), { ...rail, device }));
  }

  @ResolveField(() => TitleConnection, {
    // Cost what the resolver will actually return: `first` is clamped to the device maximum.
    complexity: ({ args, childComplexity }) =>
      Math.min(Number(args.first ?? 20), MAX_RAIL_ITEMS) * childComplexity,
  })
  async items(
    @Parent() rail: Rail,
    @Args('first', { type: () => Int, defaultValue: 20 }) first: number,
    @Args('after', { type: () => String, nullable: true }) after: string | undefined,
    @Context() ctx: RequestContext,
  ): Promise<TitleConnection> {
    const limit = clampFirst(first, DEVICE_PROFILES[rail.device].maxRailItems);
    const start = decodeOffset(after ?? undefined);
    const pageIds = rail.titleIds.slice(start, start + limit);
    const titles = await ctx.loaders.title.loadMany(pageIds);

    const edges = titles.flatMap((title, index) =>
      title instanceof Title ? [{ cursor: encodeOffset(start + index), node: title }] : [],
    );
    const end = start + pageIds.length;
    return {
      edges,
      pageInfo: {
        hasNextPage: end < rail.titleIds.length,
        endCursor: pageIds.length > 0 ? encodeOffset(end - 1) : null,
      },
      totalCount: rail.titleIds.length,
    };
  }
}

@Resolver(() => Title)
export class TitleResolver {
  private readonly logger = new Logger(TitleResolver.name);

  constructor(
    @Inject(RESPONSE_CACHE) private readonly cache: ResponseCache,
    @Inject(BFF_ENV) private readonly env: BffEnv,
  ) {}

  @Query(() => Title, {
    nullable: true,
    description: 'A title by slug; null if missing or unpublished',
  })
  async title(@Args('slug') slug: string, @Context() ctx: RequestContext): Promise<Title | null> {
    try {
      // Only published titles are cached: an editor's view of a draft must never reach viewers.
      const source = await this.cache.getOrLoad(
        cacheKeys.titleBySlug(slug),
        this.env.CACHE_TITLE_TTL_SEC,
        async () => ctx.downstream.titleBySlug(slug, await ctx.internalToken()),
        (value) => value.status === 'PUBLISHED',
      );
      const title = toTitle(source);
      ctx.loaders.title.prime(title.id, title);
      return title;
    } catch (error) {
      if (error instanceof HttpError && error.status === 404) return null;
      throw error;
    }
  }

  @Query(() => SearchResult, { description: 'Keyword search over movies and series' })
  async search(
    @Args('query') query: string,
    @Args('first', { type: () => Int, defaultValue: 20 }) first: number,
    @Context() ctx: RequestContext,
  ): Promise<SearchResult> {
    const term = searchTerm(query, MAX_KEYWORD_QUERY);
    const result = await ctx.downstream.search(
      term,
      clampFirst(first, 50),
      await ctx.internalToken(),
    );
    const items = result.items.map(toTitle);
    for (const item of items) ctx.loaders.title.prime(item.id, item);
    return { query: term, totalCount: result.total, items };
  }

  @Query(() => [SearchHit], {
    description:
      'Search by meaning ("feel-good family movie"), with a reason per result. ' +
      'Falls back to keyword search when the AI service is unavailable.',
    complexity: ({ args, childComplexity }) =>
      Math.min(Number(args.first ?? 20), MAX_AI_RESULTS) * childComplexity,
  })
  async semanticSearch(
    @Args('query') query: string,
    @Args('first', { type: () => Int, defaultValue: 20 }) first: number,
    @Context() ctx: RequestContext,
  ): Promise<SearchHit[]> {
    const term = searchTerm(query, 200);
    const limit = clampFirst(first, MAX_AI_RESULTS);
    const token = await ctx.internalToken();

    let hits: { titleId: string; score: number; matchedBy: MatchSource[]; why: string }[];
    try {
      const result = await ctx.downstream.semanticSearch(term, limit, token);
      hits = result.items.map((hit) => ({
        titleId: hit.titleId,
        score: hit.score,
        why: hit.why,
        matchedBy: hit.matchedBy.map((source) => asEnum(MatchSource, source, 'MatchSource')),
      }));
    } catch (error) {
      this.logger.warn({ err: error }, 'Semantic search failed; falling back to keyword search');
      return this.keywordHits(term.slice(0, MAX_KEYWORD_QUERY), limit, ctx);
    }

    // The AI service knows ids only; titles come from the catalog in one batched call.
    // A title unpublished since it was embedded comes back null and is dropped.
    const titles = await ctx.loaders.title.loadMany(hits.map((hit) => hit.titleId));
    return hits.flatMap((hit, index) => {
      const title = titles[index];
      return title instanceof Title ? [{ ...hit, title }] : [];
    });
  }

  private async keywordHits(
    term: string,
    limit: number,
    ctx: RequestContext,
  ): Promise<SearchHit[]> {
    const result = await ctx.downstream.search(term, limit, await ctx.internalToken());
    return result.items.map((item, index) => {
      const title = toTitle(item);
      ctx.loaders.title.prime(title.id, title);
      return {
        title,
        score: 1 / (60 + index + 1), // same scale as the AI service's fusion scores
        matchedBy: [MatchSource.KEYWORD],
        why: KEYWORD_FALLBACK_WHY,
      };
    });
  }

  @ResolveField(() => [Title], {
    description:
      "Titles like this one, by meaning (an episode gets its series' neighbours). " +
      'Empty when the AI service is unavailable.',
    complexity: ({ args, childComplexity }) =>
      Math.min(Number(args.limit ?? 10), MAX_AI_RESULTS) * childComplexity,
  })
  async similar(
    @Parent() title: Title,
    @Args('limit', { type: () => Int, defaultValue: 10 }) limit: number,
    @Context() ctx: RequestContext,
  ): Promise<Title[]> {
    const sourceId = title.type === TitleType.EPISODE && title.parentId ? title.parentId : title.id;
    const count = clampFirst(limit, DEVICE_PROFILES[ctx.device].maxSimilar, 'limit');
    try {
      // Neighbours are the same for every user: cache the ids, not user-specific data.
      const ids = await this.cache.getOrLoad(
        cacheKeys.similar(sourceId, count),
        this.env.CACHE_TITLE_TTL_SEC,
        async () => {
          const result = await ctx.downstream.similar(sourceId, count, await ctx.internalToken());
          return result.items.map((item) => item.titleId);
        },
        // Not embedded yet (empty): ask again next time instead of caching "nothing similar".
        (value) => value.length > 0,
      );
      const titles = await ctx.loaders.title.loadMany(ids);
      return titles.filter((item): item is Title => item instanceof Title);
    } catch (error) {
      // A missing "More like this" rail must not break the title page.
      this.logger.warn({ err: error, titleId: sourceId }, 'Similar titles unavailable');
      return [];
    }
  }

  @ResolveField(() => String, {
    description:
      'FULL or SHORT; without `length`, what suits the device (SHORT on TV, STB, mobile)',
  })
  synopsis(
    @Parent() title: Title,
    @Args('length', { type: () => SynopsisLength, nullable: true })
    length: SynopsisLength | null | undefined,
    @Context() ctx: RequestContext,
  ): string {
    const wanted = length ?? DEVICE_PROFILES[ctx.device].synopsis;
    return wanted === SynopsisLength.SHORT ? title.synopsisShort : title.synopsisFull;
  }

  @ResolveField(() => Image, {
    nullable: true,
    description: 'Poster sized for `device`, or for the device the request names',
  })
  poster(
    @Parent() title: Title,
    @Args('device', { type: () => DeviceType, nullable: true })
    device: DeviceType | null | undefined,
    @Context() ctx: RequestContext,
  ): Image | null {
    return this.image(title.posterUrl, DEVICE_PROFILES[device ?? ctx.device].poster);
  }

  @ResolveField(() => Image, {
    nullable: true,
    description: 'Backdrop sized for `device`, or for the device the request names',
  })
  backdrop(
    @Parent() title: Title,
    @Args('device', { type: () => DeviceType, nullable: true })
    device: DeviceType | null | undefined,
    @Context() ctx: RequestContext,
  ): Image | null {
    return this.image(title.backdropUrl, DEVICE_PROFILES[device ?? ctx.device].backdrop);
  }

  @ResolveField(() => [Int], { description: 'Season numbers (series only)' })
  async seasons(@Parent() title: Title, @Context() ctx: RequestContext): Promise<number[]> {
    if (title.type !== TitleType.SERIES) return [];
    return ctx.downstream.seasons(title.id, await ctx.internalToken());
  }

  @ResolveField(() => [Title], { complexity: ({ childComplexity }) => 20 * childComplexity })
  async episodes(
    @Parent() title: Title,
    @Args('season', { type: () => Int, nullable: true }) season: number | undefined,
    @Context() ctx: RequestContext,
  ): Promise<Title[]> {
    if (title.type !== TitleType.SERIES) return [];
    const episodes = await ctx.downstream.episodes(
      title.id,
      season ?? undefined,
      await ctx.internalToken(),
    );
    return episodes.map((episode) => {
      const mapped = toTitle(episode);
      ctx.loaders.title.prime(mapped.id, mapped);
      return mapped;
    });
  }

  @ResolveField(() => Title, { nullable: true, description: 'The series of an episode' })
  async series(@Parent() title: Title, @Context() ctx: RequestContext): Promise<Title | null> {
    return title.parentId === null ? null : ctx.loaders.title.load(title.parentId);
  }

  @ResolveField(() => Entitlement, {
    description: 'Can the current user watch this? Batched per request.',
  })
  entitlement(@Parent() title: Title, @Context() ctx: RequestContext): Promise<Entitlement> {
    // Episodes inherit their series' rights in this model; entitlement is checked on the series.
    return ctx.loaders.entitlement.load(
      title.type === TitleType.EPISODE && title.parentId ? title.parentId : title.id,
    );
  }

  private image(url: string | null, size: { width: number; height: number }): Image | null {
    if (url === null) return null;
    return { url: sizedImageUrl(url, size.width, size.height), ...size };
  }
}

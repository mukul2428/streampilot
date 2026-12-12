import { HttpStatus, Inject } from '@nestjs/common';
import { Args, Context, Int, Parent, Query, ResolveField, Resolver } from '@nestjs/graphql';
import { DomainError } from '@streampilot/nest-kit';
import { HttpError } from '@streampilot/resilience';
import { cacheKeys, type ResponseCache } from '../cache';
import { DEVICE_PROFILES, MAX_RAIL_ITEMS, sizedImageUrl } from '../devices';
import { BFF_ENV, type BffEnv } from '../env';
import { RESPONSE_CACHE } from '../tokens';
import { toTitle, type RequestContext } from './context';
import {
  DeviceType,
  Entitlement,
  Image,
  Rail,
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

function clampFirst(first: number, max: number): number {
  if (first < 1)
    throw new DomainError('BAD_REQUEST', '`first` must be at least 1', HttpStatus.BAD_REQUEST);
  return Math.min(first, max);
}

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
    return rails.map((rail) => Object.assign(new Rail(), { ...rail, device }));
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
    const term = query.trim();
    if (term.length === 0 || term.length > 100) {
      throw new DomainError(
        'BAD_REQUEST',
        'Search query must be 1-100 characters',
        HttpStatus.BAD_REQUEST,
      );
    }
    const result = await ctx.downstream.search(
      term,
      clampFirst(first, 50),
      await ctx.internalToken(),
    );
    const items = result.items.map(toTitle);
    for (const item of items) ctx.loaders.title.prime(item.id, item);
    return { query: term, totalCount: result.total, items };
  }

  @ResolveField(() => String)
  synopsis(
    @Parent() title: Title,
    @Args('length', { type: () => SynopsisLength, defaultValue: SynopsisLength.FULL })
    length: SynopsisLength,
  ): string {
    return length === SynopsisLength.SHORT ? title.synopsisShort : title.synopsisFull;
  }

  @ResolveField(() => Image, { nullable: true, description: 'Poster sized for the device' })
  poster(
    @Parent() title: Title,
    @Args('device', { type: () => DeviceType, defaultValue: DeviceType.WEB }) device: DeviceType,
  ): Image | null {
    return this.image(title.posterUrl, DEVICE_PROFILES[device].poster);
  }

  @ResolveField(() => Image, { nullable: true, description: 'Backdrop sized for the device' })
  backdrop(
    @Parent() title: Title,
    @Args('device', { type: () => DeviceType, defaultValue: DeviceType.WEB }) device: DeviceType,
  ): Image | null {
    return this.image(title.backdropUrl, DEVICE_PROFILES[device].backdrop);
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

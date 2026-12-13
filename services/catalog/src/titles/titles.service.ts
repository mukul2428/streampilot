import { HttpStatus, Inject, Injectable, Logger } from '@nestjs/common';
import { hasRole, type Principal } from '@streampilot/auth';
import { createEvent, EVENT_SOURCES } from '@streampilot/contracts';
import { type EventPublisher } from '@streampilot/messaging';
import { DomainError } from '@streampilot/nest-kit';
import { EVENT_PUBLISHER } from '../events';
import { Prisma, type Title } from '../generated/prisma/client';
import { TitleStatus, TitleType } from '../generated/prisma/enums';
import { PrismaService } from '../prisma.service';
import { assertTransition } from './status';
import {
  type CastMemberDto,
  type CreateTitleDto,
  type ListTitlesQuery,
  type SearchQuery,
  type SearchResultDto,
  type TitleDto,
  type TitlePageDto,
  type UpdateTitleDto,
} from './titles.dto';

export function toTitleDto(title: Title): TitleDto {
  return {
    id: title.id,
    slug: title.slug,
    type: title.type,
    parentId: title.parentId,
    seasonNumber: title.seasonNumber,
    episodeNumber: title.episodeNumber,
    name: title.name,
    synopsis: title.synopsis,
    shortSynopsis: title.shortSynopsis,
    releaseYear: title.releaseYear,
    durationSec: title.durationSec,
    maturityRating: title.maturityRating,
    languages: title.languages,
    genres: title.genres,
    moods: title.moods,
    tags: title.tags,
    cast: Array.isArray(title.cast) ? (title.cast as unknown as CastMemberDto[]) : [],
    posterUrl: title.posterUrl,
    backdropUrl: title.backdropUrl,
    mediaKey: title.mediaKey,
    status: title.status,
    publishedAt: title.publishedAt?.toISOString() ?? null,
    createdAt: title.createdAt.toISOString(),
    updatedAt: title.updatedAt.toISOString(),
  };
}

/** Editors and admins see every status; viewers only ever see published titles. */
function canSeeUnpublished(principal: Principal): boolean {
  return hasRole(principal, 'editor', 'admin');
}

/** Opaque cursor: callers must not build or parse it, so its format can change. */
export const encodeCursor = (id: string): string => Buffer.from(id).toString('base64url');

function decodeCursor(cursor: string): string {
  const id = Buffer.from(cursor, 'base64url').toString('utf8');
  if (!/^[0-9a-f-]{36}$/i.test(id)) {
    throw new DomainError('INVALID_CURSOR', 'Invalid pagination cursor', HttpStatus.BAD_REQUEST);
  }
  return id;
}

function slugify(text: string): string {
  return text
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 100);
}

/** Escape LIKE wildcards so a search for "100%" matches literally. */
const escapeLike = (text: string): string => text.replace(/[\\%_]/g, (char) => `\\${char}`);

/** The home-page rail that newly published movies and series join (seeded). */
export const NEW_RELEASES = 'new-releases';

function notFound(what: string): DomainError {
  return new DomainError('TITLE_NOT_FOUND', `No title ${what}`, HttpStatus.NOT_FOUND);
}

@Injectable()
export class TitlesService {
  private readonly logger = new Logger(TitlesService.name);

  constructor(
    private readonly prisma: PrismaService,
    @Inject(EVENT_PUBLISHER) private readonly events: EventPublisher,
  ) {}

  async list(query: ListTitlesQuery, principal: Principal): Promise<TitlePageDto> {
    if (
      query.status !== undefined &&
      query.status !== TitleStatus.PUBLISHED &&
      !canSeeUnpublished(principal)
    ) {
      throw new DomainError(
        'FORBIDDEN',
        'Only editors can list unpublished titles',
        HttpStatus.FORBIDDEN,
      );
    }
    const status = canSeeUnpublished(principal) ? query.status : TitleStatus.PUBLISHED;

    const where: Prisma.TitleWhereInput = {
      ...(query.ids ? { id: { in: query.ids } } : {}),
      ...(status ? { status } : {}),
      ...(query.type ? { type: query.type } : {}),
      ...(query.genre ? { genres: { has: query.genre } } : {}),
    };

    // Keyset pagination: stable under inserts, unlike OFFSET. id breaks ties.
    const rows = await this.prisma.title.findMany({
      where,
      orderBy: [{ publishedAt: { sort: 'desc', nulls: 'last' } }, { id: 'asc' }],
      take: query.limit + 1,
      ...(query.cursor ? { cursor: { id: decodeCursor(query.cursor) }, skip: 1 } : {}),
    });
    const hasMore = rows.length > query.limit;
    const page = hasMore ? rows.slice(0, query.limit) : rows;
    const last = page.at(-1);
    return {
      items: page.map(toTitleDto),
      nextCursor: hasMore && last ? encodeCursor(last.id) : null,
    };
  }

  async get(id: string, principal: Principal): Promise<TitleDto> {
    const title = await this.prisma.title.findUnique({ where: { id } });
    if (!title || !this.visible(title, principal)) throw notFound(`with id ${id}`);
    return toTitleDto(title);
  }

  async getBySlug(slug: string, principal: Principal): Promise<TitleDto> {
    const title = await this.prisma.title.findUnique({ where: { slug } });
    if (!title || !this.visible(title, principal)) throw notFound(`with slug ${slug}`);
    return toTitleDto(title);
  }

  async seasons(seriesId: string, principal: Principal): Promise<number[]> {
    await this.requireSeries(seriesId, principal);
    const rows = await this.prisma.title.findMany({
      where: { parentId: seriesId, ...this.statusFilter(principal) },
      distinct: ['seasonNumber'],
      select: { seasonNumber: true },
      orderBy: { seasonNumber: 'asc' },
    });
    return rows.flatMap((row) => (row.seasonNumber === null ? [] : [row.seasonNumber]));
  }

  async episodes(
    seriesId: string,
    season: number | undefined,
    principal: Principal,
  ): Promise<TitleDto[]> {
    await this.requireSeries(seriesId, principal);
    const rows = await this.prisma.title.findMany({
      where: {
        parentId: seriesId,
        ...(season === undefined ? {} : { seasonNumber: season }),
        ...this.statusFilter(principal),
      },
      orderBy: [{ seasonNumber: 'asc' }, { episodeNumber: 'asc' }],
    });
    return rows.map(toTitleDto);
  }

  /**
   * Keyword search over published movies and series: fuzzy name match (pg_trgm),
   * substring match, and exact genre/mood/tag match. Semantic search is the AI
   * service's job (Phase 2); this is its fallback when the AI service is down.
   */
  async search(query: SearchQuery): Promise<SearchResultDto> {
    const term = query.q.trim();
    const contains = `%${escapeLike(term)}%`;
    // Tagged template: every ${} becomes a bind parameter, never spliced into the SQL.
    const rows = await this.prisma.$queryRaw<{ id: string; total: bigint }[]>`
      WITH matches AS (
        SELECT id, name,
          GREATEST(
            similarity(name, ${term}),
            CASE WHEN name ILIKE ${contains} THEN 0.6 ELSE 0 END,
            CASE WHEN EXISTS (
              SELECT 1 FROM unnest(genres || moods || tags) AS label WHERE lower(label) = lower(${term})
            ) THEN 0.5 ELSE 0 END
          ) AS score
        FROM "Title"
        WHERE status = 'PUBLISHED' AND type <> 'EPISODE'
      )
      SELECT id, count(*) OVER () AS total
      FROM matches
      WHERE score >= 0.3
      ORDER BY score DESC, name ASC
      LIMIT ${query.limit} OFFSET ${query.offset}`;

    if (rows.length === 0) return { items: [], total: 0 };
    const titles = await this.prisma.title.findMany({
      where: { id: { in: rows.map((row) => row.id) } },
    });
    const byId = new Map(titles.map((title) => [title.id, title]));
    return {
      items: rows.flatMap((row) => {
        const title = byId.get(row.id);
        return title ? [toTitleDto(title)] : [];
      }),
      total: Number(rows[0]?.total ?? 0),
    };
  }

  async create(dto: CreateTitleDto): Promise<TitleDto> {
    if (dto.type === TitleType.EPISODE) {
      const parent = await this.prisma.title.findUnique({ where: { id: dto.parentId ?? '' } });
      if (parent?.type !== TitleType.SERIES) {
        throw new DomainError(
          'INVALID_PARENT',
          'An episode must belong to a series',
          HttpStatus.UNPROCESSABLE_ENTITY,
        );
      }
    } else if (dto.parentId !== undefined) {
      throw new DomainError(
        'INVALID_PARENT',
        'Only episodes have a parent',
        HttpStatus.UNPROCESSABLE_ENTITY,
      );
    }

    const { cast, ...fields } = dto;
    try {
      const title = await this.prisma.title.create({
        data: {
          ...fields,
          slug: dto.slug ?? (await this.freeSlug(dto.name)),
          cast: (cast ?? []) as unknown as Prisma.InputJsonValue,
          status: TitleStatus.DRAFT,
        },
      });
      return toTitleDto(title);
    } catch (error) {
      throw this.mapUniqueViolation(error);
    }
  }

  async update(id: string, dto: UpdateTitleDto): Promise<TitleDto> {
    const { cast, ...fields } = dto;
    try {
      const title = await this.prisma.title.update({
        where: { id },
        data: { ...fields, ...(cast ? { cast: cast as unknown as Prisma.InputJsonValue } : {}) },
      });
      return toTitleDto(title);
    } catch (error) {
      throw this.mapUniqueViolation(error);
    }
  }

  /**
   * Move a title to `status`. Publishing a movie or series also puts it at the front of
   * the "New releases" rail, in the same transaction, and emits TitlePublished.v1
   * (consumers: the BFF drops its cached rails, the AI service embeds the title, and
   * SNS notifies subscribers).
   */
  async changeStatus(id: string, status: TitleStatus, principal: Principal): Promise<TitleDto> {
    const current = await this.prisma.title.findUnique({ where: { id } });
    if (!current) throw notFound(`with id ${id}`);
    assertTransition(current.status, status);
    const publishing = status === TitleStatus.PUBLISHED;
    const publishedAt = new Date();

    await this.prisma.$transaction(async (tx) => {
      // Conditional update: if someone else changed the status meanwhile, we lose cleanly.
      const { count } = await tx.title.updateMany({
        where: { id, status: current.status },
        data: { status, ...(publishing ? { publishedAt } : {}) },
      });
      if (count === 0) {
        throw new DomainError(
          'STATUS_CHANGED_CONCURRENTLY',
          'The title changed meanwhile; retry',
          HttpStatus.CONFLICT,
        );
      }
      if (publishing && current.type !== TitleType.EPISODE) {
        await tx.$executeRaw`
          UPDATE "Collection"
          SET "titleIds" = array_prepend(${id}::uuid, array_remove("titleIds", ${id}::uuid)),
              "updatedAt" = now()
          WHERE slug = ${NEW_RELEASES}`;
      }
    });

    if (publishing) {
      await this.emitPublished(current.id, current.slug, publishedAt, principal);
    }
    return this.get(id, { userId: 'system', username: 'system', roles: ['admin'] });
  }

  /**
   * Published after the commit. If EventBridge is unreachable the title stays published
   * and the failure is logged: cached rails expire within their TTL and the AI service
   * re-embeds changed titles at startup. A transactional outbox would close this gap.
   */
  private async emitPublished(
    titleId: string,
    slug: string,
    publishedAt: Date,
    principal: Principal,
  ): Promise<void> {
    try {
      await this.events.publish(
        createEvent(
          'TitlePublished.v1',
          { titleId, slug, publishedAt: publishedAt.toISOString(), publishedBy: principal.userId },
          { source: EVENT_SOURCES.catalog },
        ),
      );
    } catch (error) {
      this.logger.error({ err: error, titleId }, 'Could not publish TitlePublished.v1');
    }
  }

  private visible(title: Title, principal: Principal): boolean {
    return title.status === TitleStatus.PUBLISHED || canSeeUnpublished(principal);
  }

  private statusFilter(principal: Principal): Prisma.TitleWhereInput {
    return canSeeUnpublished(principal) ? {} : { status: TitleStatus.PUBLISHED };
  }

  private async requireSeries(seriesId: string, principal: Principal): Promise<void> {
    const series = await this.get(seriesId, principal);
    if (series.type !== TitleType.SERIES) {
      throw new DomainError(
        'NOT_A_SERIES',
        `Title ${seriesId} is not a series`,
        HttpStatus.BAD_REQUEST,
      );
    }
  }

  private async freeSlug(name: string): Promise<string> {
    const base = slugify(name) || 'title';
    for (let attempt = 0; attempt < 20; attempt += 1) {
      const candidate = attempt === 0 ? base : `${base}-${attempt + 1}`;
      const taken = await this.prisma.title.count({ where: { slug: candidate } });
      if (taken === 0) return candidate;
    }
    return `${base}-${Date.now().toString(36)}`;
  }

  private mapUniqueViolation(error: unknown): unknown {
    if (error instanceof Prisma.PrismaClientKnownRequestError) {
      if (error.code === 'P2002') {
        return new DomainError(
          'TITLE_CONFLICT',
          'A title with this slug or episode number already exists',
          HttpStatus.CONFLICT,
        );
      }
      if (error.code === 'P2025') {
        return notFound('to update');
      }
    }
    return error;
  }
}

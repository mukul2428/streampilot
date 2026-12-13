import {
  Controller,
  Get,
  HttpStatus,
  Injectable,
  Param,
  ParseUUIDPipe,
  Query,
} from '@nestjs/common';
import {
  ApiOkResponse,
  ApiOperation,
  ApiProperty,
  ApiPropertyOptional,
  ApiTags,
} from '@nestjs/swagger';
import { Roles } from '@streampilot/auth';
import { DomainError } from '@streampilot/nest-kit';
import { Type } from 'class-transformer';
import { IsInt, IsOptional, Max, Min } from 'class-validator';
import { PrismaService } from './prisma.service';

/**
 * Read-only playback analytics for the ops app and the AI copilot's analytics tools.
 * Windows end today (UTC) and cover `days` days. The numbers are synthetic until the
 * telemetry pipeline writes real ones (Phase 4); the API does not change then.
 */

const DAY_MS = 86_400_000;

export class AnalyticsWindowQuery {
  @ApiPropertyOptional({ default: 7, minimum: 1, maximum: 90 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(90)
  days?: number;
}

export class TopErrorsQuery extends AnalyticsWindowQuery {
  @ApiPropertyOptional({ default: 5, minimum: 1, maximum: 20 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(20)
  limit?: number;
}

export class DailyStatsDto {
  @ApiProperty({ example: '2026-12-13' }) date: string;
  @ApiProperty() starts: number;
  @ApiProperty() completes: number;
  @ApiProperty() errors: number;
  @ApiProperty() avgBitrateKbps: number;
  @ApiProperty() avgStartupMs: number;
  @ApiProperty({ description: 'Share of watch time spent rebuffering (0..1)' })
  rebufferRatio: number;
}

export class StatsTotalsDto {
  @ApiProperty() starts: number;
  @ApiProperty() completes: number;
  @ApiProperty() errors: number;
  @ApiProperty({ description: 'completes / starts' }) completionRate: number;
  @ApiProperty({ description: 'errors / starts' }) errorRate: number;
  @ApiProperty({ description: 'Weighted by starts' }) avgStartupMs: number;
  @ApiProperty({ description: 'Weighted by starts' }) rebufferRatio: number;
}

export class ErrorCountDto {
  @ApiProperty({ example: 'MANIFEST_TIMEOUT' }) code: string;
  @ApiProperty() count: number;
}

export class TitleAnalyticsDto {
  @ApiProperty({ format: 'uuid' }) titleId: string;
  @ApiProperty() name: string;
  @ApiProperty() days: number;
  @ApiProperty({ example: '2026-12-07' }) from: string;
  @ApiProperty({ example: '2026-12-13' }) to: string;
  @ApiProperty({ type: StatsTotalsDto }) totals: StatsTotalsDto;
  @ApiProperty({ type: [DailyStatsDto] }) daily: DailyStatsDto[];
  @ApiProperty({ type: [ErrorCountDto] }) errorsByCode: ErrorCountDto[];
}

export class ErrorTitleDto {
  @ApiProperty({ format: 'uuid' }) titleId: string;
  @ApiProperty() name: string;
  @ApiProperty() count: number;
}

export class TopErrorDto {
  @ApiProperty({ example: 'MANIFEST_TIMEOUT' }) code: string;
  @ApiProperty() count: number;
  @ApiProperty({ description: 'Count in the window of the same length just before' })
  previousCount: number;
  @ApiProperty({ type: [ErrorTitleDto], description: 'The three most affected titles' })
  titles: ErrorTitleDto[];
}

export class TopErrorsDto {
  @ApiProperty() days: number;
  @ApiProperty() from: string;
  @ApiProperty() to: string;
  @ApiProperty() totalStarts: number;
  @ApiProperty() totalErrors: number;
  @ApiProperty({ type: [TopErrorDto] }) items: TopErrorDto[];
}

const isoDay = (date: Date): string => date.toISOString().slice(0, 10);
const round = (value: number, digits = 4): number => Number(value.toFixed(digits));

/** [from, to] for the last `days` days, both midnight UTC. */
export function windowOf(days: number, today = new Date()): { from: Date; to: Date } {
  const to = new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate()));
  return { from: new Date(to.getTime() - (days - 1) * DAY_MS), to };
}

@Injectable()
export class AnalyticsService {
  constructor(private readonly prisma: PrismaService) {}

  async title(titleId: string, days: number): Promise<TitleAnalyticsDto> {
    const title = await this.prisma.title.findUnique({
      where: { id: titleId },
      select: { name: true },
    });
    if (!title) {
      throw new DomainError('TITLE_NOT_FOUND', `No title ${titleId}`, HttpStatus.NOT_FOUND);
    }
    const { from, to } = windowOf(days);
    const where = { titleId, date: { gte: from, lte: to } };
    const [rows, byCode] = await Promise.all([
      this.prisma.playbackDailyStats.findMany({ where, orderBy: { date: 'asc' } }),
      this.prisma.playbackErrorDailyStats.groupBy({
        by: ['errorCode'],
        where,
        _sum: { count: true },
        orderBy: { _sum: { count: 'desc' } },
      }),
    ]);

    const starts = rows.reduce((sum, row) => sum + row.starts, 0);
    const weighted = (pick: (row: (typeof rows)[number]) => number): number =>
      starts === 0 ? 0 : rows.reduce((sum, row) => sum + pick(row) * row.starts, 0) / starts;
    const completes = rows.reduce((sum, row) => sum + row.completes, 0);
    const errors = rows.reduce((sum, row) => sum + row.errors, 0);
    return {
      titleId,
      name: title.name,
      days,
      from: isoDay(from),
      to: isoDay(to),
      totals: {
        starts,
        completes,
        errors,
        completionRate: starts ? round(completes / starts) : 0,
        errorRate: starts ? round(errors / starts) : 0,
        avgStartupMs: Math.round(weighted((row) => row.avgStartupMs)),
        rebufferRatio: round(weighted((row) => row.rebufferRatio)),
      },
      daily: rows.map((row) => ({
        date: isoDay(row.date),
        starts: row.starts,
        completes: row.completes,
        errors: row.errors,
        avgBitrateKbps: row.avgBitrateKbps,
        avgStartupMs: row.avgStartupMs,
        rebufferRatio: row.rebufferRatio,
      })),
      errorsByCode: byCode.map((row) => ({ code: row.errorCode, count: row._sum.count ?? 0 })),
    };
  }

  async topErrors(days: number, limit: number): Promise<TopErrorsDto> {
    const { from, to } = windowOf(days);
    const previous = { gte: new Date(from.getTime() - days * DAY_MS), lt: from };
    const [codes, before, totals] = await Promise.all([
      this.prisma.playbackErrorDailyStats.groupBy({
        by: ['errorCode'],
        where: { date: { gte: from, lte: to } },
        _sum: { count: true },
        orderBy: { _sum: { count: 'desc' } },
        take: limit,
      }),
      this.prisma.playbackErrorDailyStats.groupBy({
        by: ['errorCode'],
        where: { date: previous },
        _sum: { count: true },
      }),
      this.prisma.playbackDailyStats.aggregate({
        where: { date: { gte: from, lte: to } },
        _sum: { starts: true, errors: true },
      }),
    ]);
    const previousByCode = new Map(before.map((row) => [row.errorCode, row._sum.count ?? 0]));

    const items = await Promise.all(
      codes.map(async (code) => {
        const worst = await this.prisma.playbackErrorDailyStats.groupBy({
          by: ['titleId'],
          where: { errorCode: code.errorCode, date: { gte: from, lte: to } },
          _sum: { count: true },
          orderBy: { _sum: { count: 'desc' } },
          take: 3,
        });
        const names = new Map(
          (
            await this.prisma.title.findMany({
              where: { id: { in: worst.map((row) => row.titleId) } },
              select: { id: true, name: true },
            })
          ).map((title) => [title.id, title.name]),
        );
        return {
          code: code.errorCode,
          count: code._sum.count ?? 0,
          previousCount: previousByCode.get(code.errorCode) ?? 0,
          titles: worst.map((row) => ({
            titleId: row.titleId,
            name: names.get(row.titleId) ?? 'Unknown title',
            count: row._sum.count ?? 0,
          })),
        };
      }),
    );
    return {
      days,
      from: isoDay(from),
      to: isoDay(to),
      totalStarts: totals._sum.starts ?? 0,
      totalErrors: totals._sum.errors ?? 0,
      items,
    };
  }
}

/** Editors and admins only: analytics are internal. */
@ApiTags('analytics')
@Controller('analytics')
@Roles('editor', 'admin')
export class AnalyticsController {
  constructor(private readonly analytics: AnalyticsService) {}

  @Get('titles/:id')
  @ApiOperation({ summary: 'Daily playback statistics and error breakdown for one title' })
  @ApiOkResponse({ type: TitleAnalyticsDto })
  title(
    @Param('id', ParseUUIDPipe) id: string,
    @Query() query: AnalyticsWindowQuery,
  ): Promise<TitleAnalyticsDto> {
    return this.analytics.title(id, query.days ?? 7);
  }

  @Get('top-errors')
  @ApiOperation({ summary: 'Most frequent playback error codes, with the most affected titles' })
  @ApiOkResponse({ type: TopErrorsDto })
  topErrors(@Query() query: TopErrorsQuery): Promise<TopErrorsDto> {
    return this.analytics.topErrors(query.days ?? 7, query.limit ?? 5);
  }
}

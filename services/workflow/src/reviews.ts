import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Inject,
  Injectable,
  Param,
  Post,
} from '@nestjs/common';
import {
  ApiOkResponse,
  ApiOperation,
  ApiProperty,
  ApiPropertyOptional,
  ApiTags,
} from '@nestjs/swagger';
import { CurrentPrincipal, Roles, type Principal } from '@streampilot/auth';
import { DomainError } from '@streampilot/nest-kit';
import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  IsIn,
  IsOptional,
  IsString,
  Length,
  MaxLength,
  ValidateNested,
} from 'class-validator';
import { CATALOG, type CatalogPort, type CatalogTitle } from './catalog.client';
import { ProcessEngine, TaskNotFoundError, type ReviewTask } from './engine';
import {
  DECISIONS,
  MAX_REVISIONS,
  type Decision,
  type ModerationFlag,
  type Proposal,
} from './process';

const RATINGS = ['U', 'UA7', 'UA13', 'UA16', 'A'] as const;
const SEVERITY_ORDER = { LOW: 1, MEDIUM: 2, HIGH: 3 } as const;

export class MetadataDto {
  @ApiPropertyOptional() @IsOptional() @IsString() @Length(1, 4000) synopsis?: string;
  @ApiPropertyOptional() @IsOptional() @IsString() @Length(1, 300) shortSynopsis?: string;

  @ApiPropertyOptional({ type: [String] })
  @IsOptional()
  @IsString({ each: true })
  @Length(1, 60, { each: true })
  @ArrayMaxSize(10)
  genres?: string[];

  @ApiPropertyOptional({ type: [String] })
  @IsOptional()
  @IsString({ each: true })
  @Length(1, 60, { each: true })
  @ArrayMaxSize(10)
  moods?: string[];

  @ApiPropertyOptional({ type: [String] })
  @IsOptional()
  @IsString({ each: true })
  @Length(1, 60, { each: true })
  @ArrayMaxSize(30)
  tags?: string[];

  @ApiPropertyOptional({ enum: RATINGS }) @IsOptional() @IsIn(RATINGS) maturityRating?: string;
}

export class DecisionDto {
  @ApiProperty({ enum: DECISIONS }) @IsIn(DECISIONS) decision: Decision;

  @ApiPropertyOptional({
    type: MetadataDto,
    description: 'APPROVE: the final metadata, i.e. the AI proposal with your edits',
  })
  @IsOptional()
  @ValidateNested()
  @Type(() => MetadataDto)
  metadata?: MetadataDto;

  @ApiPropertyOptional({ description: 'Required for REQUEST_CHANGES: what the AI should fix' })
  @IsOptional()
  @IsString()
  @MaxLength(4000)
  notes?: string;
}

export class FlagDto {
  @ApiProperty() code: string;
  @ApiProperty({ enum: ['LOW', 'MEDIUM', 'HIGH'] }) severity: string;
  @ApiProperty() message: string;
  @ApiPropertyOptional() field?: string;
}

export class ReviewSummaryDto {
  @ApiProperty() taskKey: string;
  @ApiProperty({ format: 'uuid' }) titleId: string;
  @ApiProperty() titleName: string;
  @ApiProperty({ format: 'date-time' }) createdAt: string;
  @ApiProperty() revision: number;
  @ApiProperty({ enum: ['OK', 'NEEDS_ATTENTION', 'BLOCKED'], nullable: true, type: String })
  moderationResult: string | null;
  @ApiProperty() flagCount: number;
  @ApiProperty({ enum: ['LOW', 'MEDIUM', 'HIGH'], nullable: true, type: String })
  highestSeverity: string | null;
}

export class ProposalDto {
  @ApiProperty() synopsis: string;
  @ApiProperty() shortSynopsis: string;
  @ApiProperty({ type: [String] }) genres: string[];
  @ApiProperty({ type: [String] }) moods: string[];
  @ApiProperty({ type: [String] }) tags: string[];
  @ApiProperty() maturityRating: string;
}

export class CurrentTitleDto extends ProposalDto {
  @ApiProperty() name: string;
  @ApiProperty() slug: string;
  @ApiProperty() type: string;
  @ApiProperty() status: string;
  @ApiProperty({ nullable: true, type: Number }) releaseYear: number | null;
  @ApiProperty({ type: [String] }) languages: string[];
}

export class ReviewDto {
  @ApiProperty() taskKey: string;
  @ApiProperty() processInstanceKey: string;
  @ApiProperty({ format: 'uuid' }) titleId: string;
  @ApiProperty({ format: 'date-time' }) createdAt: string;
  @ApiProperty() revision: number;
  @ApiProperty() maxRevisions: number;
  @ApiProperty({ type: CurrentTitleDto, description: 'The title as the catalog has it now' })
  current: CurrentTitleDto;
  @ApiProperty({ type: ProposalDto, nullable: true }) proposal: ProposalDto | null;
  @ApiProperty({ nullable: true, type: String }) model: string | null;
  @ApiProperty({ nullable: true, type: String }) promptVersion: string | null;
  @ApiProperty({ nullable: true, type: Number }) confidence: number | null;
  @ApiProperty({ nullable: true, type: String }) moderationResult: string | null;
  @ApiProperty({ type: [FlagDto] }) flags: FlagDto[];
  @ApiProperty({ nullable: true, type: String, description: 'Notes from the previous round' })
  previousNotes: string | null;
}

export class DecisionResultDto {
  @ApiProperty() taskKey: string;
  @ApiProperty({ enum: DECISIONS }) decision: Decision;
}

function highestSeverity(flags: ModerationFlag[]): string | null {
  let highest: ModerationFlag['severity'] | null = null;
  for (const flag of flags) {
    if (highest === null || SEVERITY_ORDER[flag.severity] > SEVERITY_ORDER[highest]) {
      highest = flag.severity;
    }
  }
  return highest;
}

function current(title: CatalogTitle): CurrentTitleDto {
  return {
    name: title.name,
    slug: title.slug,
    type: title.type,
    status: title.status,
    releaseYear: title.releaseYear,
    languages: title.languages,
    synopsis: title.synopsis,
    shortSynopsis: title.shortSynopsis,
    genres: title.genres,
    moods: title.moods,
    tags: title.tags,
    maturityRating: title.maturityRating,
  };
}

/** Process variables are JSON: copy the DTO's own fields into a plain object. */
export function plainMetadata(metadata: MetadataDto | undefined): Partial<Proposal> {
  if (!metadata) return {};
  const plain: Record<string, unknown> = {};
  for (const [field, value] of Object.entries(metadata)) {
    if (value !== undefined) plain[field] = value;
  }
  return plain;
}

const notFound = (taskKey: string): DomainError =>
  new DomainError('REVIEW_NOT_FOUND', `No open review ${taskKey}`, HttpStatus.NOT_FOUND);

/**
 * The editors' review queue: Camunda user tasks of content-approval, joined with the
 * catalog's current title so the ops console can show the AI's proposal as a diff.
 */
@Injectable()
export class ReviewService {
  constructor(
    private readonly engine: ProcessEngine,
    @Inject(CATALOG) private readonly catalog: CatalogPort,
  ) {}

  async list(principal: Principal): Promise<ReviewSummaryDto[]> {
    const tasks = await this.engine.openReviews();
    return Promise.all(
      tasks.map(async (task) => {
        const titleId = task.variables.titleId ?? '';
        const title = await this.catalog.getTitle(titleId, principal).catch(() => null);
        const flags = task.variables.moderationFlags ?? [];
        return {
          taskKey: task.taskKey,
          titleId,
          titleName: title?.name ?? '(title not found)',
          createdAt: task.createdAt,
          revision: task.variables.revision ?? 0,
          moderationResult: task.variables.moderationResult ?? null,
          flagCount: flags.length,
          highestSeverity: highestSeverity(flags),
        };
      }),
    );
  }

  async get(taskKey: string, principal: Principal): Promise<ReviewDto> {
    const task = await this.task(taskKey);
    const v = task.variables;
    if (!v.titleId) throw notFound(taskKey);
    const title = await this.catalog.getTitle(v.titleId, principal);
    const proposal: Proposal | null = v.proposal ?? null;
    return {
      taskKey,
      processInstanceKey: task.processInstanceKey,
      titleId: v.titleId,
      createdAt: task.createdAt,
      revision: v.revision ?? 0,
      maxRevisions: MAX_REVISIONS,
      current: current(title),
      proposal,
      model: v.enrichment?.model ?? null,
      promptVersion: v.enrichment?.promptVersion ?? null,
      confidence: v.enrichment?.confidence ?? null,
      moderationResult: v.moderationResult ?? null,
      flags: v.moderationFlags ?? [],
      previousNotes: v.reviewerNotes ?? null,
    };
  }

  /**
   * Complete the editor's task. The process does the rest: publish, another AI round with the
   * notes, or reject. Two editors deciding at once: the second gets REVIEW_NOT_FOUND.
   */
  async decide(
    taskKey: string,
    dto: DecisionDto,
    principal: Principal,
  ): Promise<DecisionResultDto> {
    const task = await this.task(taskKey);
    const notes = dto.notes?.trim() ?? '';
    if (dto.decision === 'REQUEST_CHANGES') {
      if (notes.length < 5) {
        throw new DomainError(
          'NOTES_REQUIRED',
          'Say what the AI should change (at least 5 characters)',
          HttpStatus.BAD_REQUEST,
        );
      }
      if ((task.variables.revision ?? 0) >= MAX_REVISIONS) {
        throw new DomainError(
          'REVISION_LIMIT_REACHED',
          `Changes were already requested ${MAX_REVISIONS} times: approve or reject`,
          HttpStatus.CONFLICT,
        );
      }
    }
    try {
      await this.engine.completeReview(taskKey, {
        decision: dto.decision,
        reviewedBy: principal.userId,
        reviewedByName: principal.username,
        reviewerNotes: notes === '' ? null : notes,
        metadata: dto.decision === 'APPROVE' ? plainMetadata(dto.metadata) : {},
      });
    } catch {
      // Already completed by someone else, or the process moved on.
      throw notFound(taskKey);
    }
    return { taskKey, decision: dto.decision };
  }

  private async task(taskKey: string): Promise<ReviewTask> {
    if (!/^\d{1,20}$/.test(taskKey)) throw notFound(taskKey);
    try {
      return await this.engine.review(taskKey);
    } catch (error) {
      if (error instanceof TaskNotFoundError) throw notFound(taskKey);
      throw error;
    }
  }
}

@ApiTags('reviews')
@Controller('reviews')
@Roles('editor', 'admin')
export class ReviewController {
  constructor(private readonly reviews: ReviewService) {}

  @Get()
  @ApiOperation({ summary: 'Open reviews (oldest first)' })
  @ApiOkResponse({ type: [ReviewSummaryDto] })
  list(@CurrentPrincipal() principal: Principal): Promise<ReviewSummaryDto[]> {
    return this.reviews.list(principal);
  }

  @Get(':taskKey')
  @ApiOperation({ summary: 'One review: current metadata, AI proposal, moderation flags' })
  @ApiOkResponse({ type: ReviewDto })
  get(
    @Param('taskKey') taskKey: string,
    @CurrentPrincipal() principal: Principal,
  ): Promise<ReviewDto> {
    return this.reviews.get(taskKey, principal);
  }

  @Post(':taskKey/decision')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Approve, request changes (with notes), or reject' })
  @ApiOkResponse({ type: DecisionResultDto })
  decide(
    @Param('taskKey') taskKey: string,
    @Body() dto: DecisionDto,
    @CurrentPrincipal() principal: Principal,
  ): Promise<DecisionResultDto> {
    return this.reviews.decide(taskKey, dto, principal);
  }
}

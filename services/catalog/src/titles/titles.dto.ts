import { ApiProperty, ApiPropertyOptional, OmitType, PartialType } from '@nestjs/swagger';
import { Transform, Type } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsEnum,
  IsInt,
  IsOptional,
  IsString,
  IsUrl,
  IsUUID,
  Length,
  Matches,
  Max,
  MaxLength,
  Min,
  ValidateIf,
  ValidateNested,
} from 'class-validator';
import { MaturityRating, TitleStatus, TitleType } from '../generated/prisma/enums';

/** "a,b,c" in a query string → ["a", "b", "c"]. */
const commaList = ({ value }: { value: unknown }): unknown =>
  typeof value === 'string'
    ? value
        .split(',')
        .map((item) => item.trim())
        .filter((item) => item !== '')
    : value;

export class CastMemberDto {
  @ApiProperty() @IsString() @Length(1, 120) name: string;
  @ApiProperty({ example: 'Lead' }) @IsString() @Length(1, 60) role: string;
}

export class TitleDto {
  @ApiProperty({ format: 'uuid' }) id: string;
  @ApiProperty() slug: string;
  @ApiProperty({ enum: TitleType }) type: TitleType;
  @ApiProperty({ format: 'uuid', nullable: true, type: String }) parentId: string | null;
  @ApiProperty({ nullable: true, type: Number }) seasonNumber: number | null;
  @ApiProperty({ nullable: true, type: Number }) episodeNumber: number | null;
  @ApiProperty() name: string;
  @ApiProperty() synopsis: string;
  @ApiProperty() shortSynopsis: string;
  @ApiProperty({ nullable: true, type: Number }) releaseYear: number | null;
  @ApiProperty({ nullable: true, type: Number }) durationSec: number | null;
  @ApiProperty({ enum: MaturityRating }) maturityRating: MaturityRating;
  @ApiProperty({ type: [String] }) languages: string[];
  @ApiProperty({ type: [String] }) genres: string[];
  @ApiProperty({ type: [String] }) moods: string[];
  @ApiProperty({ type: [String] }) tags: string[];
  @ApiProperty({ type: [CastMemberDto] }) cast: CastMemberDto[];
  @ApiProperty({ nullable: true, type: String }) posterUrl: string | null;
  @ApiProperty({ nullable: true, type: String }) backdropUrl: string | null;
  @ApiProperty({ nullable: true, type: String, description: '`sample:<name>` or an S3 key' })
  mediaKey: string | null;
  @ApiProperty({ enum: TitleStatus }) status: TitleStatus;
  @ApiProperty({ nullable: true, type: String, format: 'date-time' }) publishedAt: string | null;
  @ApiProperty({ format: 'date-time' }) createdAt: string;
  @ApiProperty({ format: 'date-time' }) updatedAt: string;
}

export class TitlePageDto {
  @ApiProperty({ type: [TitleDto] }) items: TitleDto[];
  @ApiProperty({ nullable: true, type: String, description: 'Pass as `cursor` for the next page' })
  nextCursor: string | null;
}

export class SearchResultDto {
  @ApiProperty({ type: [TitleDto] }) items: TitleDto[];
  @ApiProperty() total: number;
}

export class ListTitlesQuery {
  @ApiPropertyOptional({ description: 'Comma-separated ids (batch lookup, max 100)' })
  @IsOptional()
  @Transform(commaList)
  @IsArray()
  @ArrayMaxSize(100)
  @IsUUID('all', { each: true })
  ids?: string[];

  @ApiPropertyOptional({
    enum: TitleStatus,
    description: 'Editors only; viewers always get PUBLISHED',
  })
  @IsOptional()
  @IsEnum(TitleStatus)
  status?: TitleStatus;

  @ApiPropertyOptional({ enum: TitleType }) @IsOptional() @IsEnum(TitleType) type?: TitleType;

  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(60) genre?: string;

  @ApiPropertyOptional({ default: 20, minimum: 1, maximum: 100 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  limit = 20;

  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(200) cursor?: string;
}

export class SearchQuery {
  @ApiProperty({ minLength: 1, maxLength: 100 }) @IsString() @Length(1, 100) q: string;

  @ApiPropertyOptional({ default: 20 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(50)
  limit = 20;

  @ApiPropertyOptional({ default: 0 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(0)
  @Max(1000)
  offset = 0;
}

export class EpisodesQuery {
  @ApiPropertyOptional({ description: 'Season number; omit for every season' })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  season?: number;
}

export class CreateTitleDto {
  @ApiPropertyOptional({ description: 'Generated from the name when omitted' })
  @IsOptional()
  @Matches(/^[a-z0-9]+(-[a-z0-9]+)*$/, { message: 'slug must be lowercase words joined by -' })
  @MaxLength(120)
  slug?: string;

  @ApiProperty({ enum: TitleType }) @IsEnum(TitleType) type: TitleType;

  @ApiPropertyOptional({ format: 'uuid', description: 'Required for episodes: the series id' })
  @ValidateIf((dto: CreateTitleDto) => dto.type === TitleType.EPISODE || dto.parentId !== undefined)
  @IsUUID()
  parentId?: string;

  @ApiPropertyOptional()
  @ValidateIf((dto: CreateTitleDto) => dto.type === TitleType.EPISODE)
  @IsInt()
  @Min(1)
  seasonNumber?: number;

  @ApiPropertyOptional()
  @ValidateIf((dto: CreateTitleDto) => dto.type === TitleType.EPISODE)
  @IsInt()
  @Min(1)
  episodeNumber?: number;

  @ApiProperty() @IsString() @Length(1, 200) name: string;
  @ApiProperty() @IsString() @Length(1, 4000) synopsis: string;
  @ApiProperty() @IsString() @Length(1, 300) shortSynopsis: string;

  @ApiPropertyOptional() @IsOptional() @IsInt() @Min(1900) @Max(2100) releaseYear?: number;
  @ApiPropertyOptional() @IsOptional() @IsInt() @Min(1) @Max(86_400) durationSec?: number;
  @ApiProperty({ enum: MaturityRating }) @IsEnum(MaturityRating) maturityRating: MaturityRating;

  @ApiPropertyOptional({ type: [String] })
  @IsOptional()
  @IsString({ each: true })
  @ArrayMaxSize(10)
  languages?: string[];

  @ApiPropertyOptional({ type: [String] })
  @IsOptional()
  @IsString({ each: true })
  @ArrayMaxSize(10)
  genres?: string[];

  @ApiPropertyOptional({ type: [String] })
  @IsOptional()
  @IsString({ each: true })
  @ArrayMaxSize(10)
  moods?: string[];

  @ApiPropertyOptional({ type: [String] })
  @IsOptional()
  @IsString({ each: true })
  @ArrayMaxSize(30)
  tags?: string[];

  @ApiPropertyOptional({ type: [CastMemberDto] })
  @IsOptional()
  @ValidateNested({ each: true })
  @Type(() => CastMemberDto)
  @ArrayMaxSize(50)
  cast?: CastMemberDto[];

  @ApiPropertyOptional() @IsOptional() @IsUrl({ require_tld: false }) posterUrl?: string;
  @ApiPropertyOptional() @IsOptional() @IsUrl({ require_tld: false }) backdropUrl?: string;
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(500) mediaKey?: string;
}

/** Type and series placement are fixed once created. */
export class UpdateTitleDto extends PartialType(
  OmitType(CreateTitleDto, ['type', 'parentId', 'seasonNumber', 'episodeNumber'] as const),
) {}

export class ChangeStatusDto {
  @ApiProperty({ enum: TitleStatus }) @IsEnum(TitleStatus) status: TitleStatus;
}

import { PutObjectCommand, type S3Client } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { Body, Controller, HttpStatus, Inject, Injectable, Post } from '@nestjs/common';
import {
  ApiCreatedResponse,
  ApiOperation,
  ApiProperty,
  ApiPropertyOptional,
  ApiTags,
} from '@nestjs/swagger';
import { CurrentPrincipal, Roles, type Principal } from '@streampilot/auth';
import { DomainError } from '@streampilot/nest-kit';
import {
  ArrayMaxSize,
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  Length,
  Matches,
  Max,
  Min,
} from 'class-validator';
import { CATALOG, type CatalogPort } from './catalog.client';
import { WORKFLOW_ENV, type WorkflowEnv } from './env';

export const S3 = Symbol('S3');

/** The uploader's id travels as signed object metadata; the on-upload Lambda reads it back. */
export const UPLOADED_BY_HEADER = 'x-amz-meta-uploaded-by';

export class StartUploadDto {
  @ApiProperty({ enum: ['MOVIE', 'SERIES'] }) @IsIn(['MOVIE', 'SERIES']) type: 'MOVIE' | 'SERIES';
  @ApiProperty() @IsString() @Length(1, 200) name: string;

  @ApiProperty({
    description: "The editor's brief: becomes the draft synopsis, which the AI then improves",
    minLength: 20,
    maxLength: 4000,
  })
  @IsString()
  @Length(20, 4000)
  description: string;

  @ApiPropertyOptional() @IsOptional() @IsInt() @Min(1900) @Max(2100) releaseYear?: number;
  @ApiPropertyOptional() @IsOptional() @IsInt() @Min(1) @Max(86_400) durationSec?: number;

  @ApiPropertyOptional({ type: [String], example: ['en', 'hi'] })
  @IsOptional()
  @IsString({ each: true })
  @Length(2, 8, { each: true })
  @ArrayMaxSize(10)
  languages?: string[];

  @ApiProperty({ example: 'trailer.mp4' })
  @IsString()
  @Length(1, 200)
  @Matches(/^[\w.\- ()]+$/, {
    message: 'fileName may contain letters, digits, spaces and . - _ ( )',
  })
  fileName: string;

  @ApiProperty({ example: 'video/mp4' })
  @Matches(/^video\/[\w.+-]+$/, { message: 'contentType must be a video type' })
  contentType: string;

  @ApiProperty({ description: 'Exact size of the file; S3 rejects a different body size' })
  @IsInt()
  @Min(1)
  sizeBytes: number;
}

export class UploadTicketDto {
  @ApiProperty({ format: 'uuid' }) titleId: string;
  @ApiProperty() slug: string;
  @ApiProperty() objectKey: string;
  @ApiProperty({ description: 'Pre-signed S3 URL: PUT the file body here' }) uploadUrl: string;
  @ApiProperty({ enum: ['PUT'] }) method: 'PUT';
  @ApiProperty({ description: 'Headers the PUT must send exactly (they are signed)' })
  headers: Record<string, string>;
  @ApiProperty({ format: 'date-time' }) expiresAt: string;
}

/** Spaces and odd characters make awkward S3 keys; keep the name readable but plain. */
export function objectKeyFor(titleId: string, fileName: string): string {
  const safe = fileName
    .trim()
    .replace(/[^\w.-]+/g, '-')
    .replace(/-+/g, '-');
  return `uploads/${titleId}/${safe}`;
}

@Injectable()
export class UploadService {
  constructor(
    @Inject(CATALOG) private readonly catalog: CatalogPort,
    @Inject(S3) private readonly s3: S3Client,
    @Inject(WORKFLOW_ENV) private readonly env: WorkflowEnv,
  ) {}

  /**
   * Create the draft title, then hand back a pre-signed PUT for its media. The browser sends
   * the file straight to S3; the upload then starts content approval through the on-upload
   * Lambda and EventBridge (TitleUploaded.v1).
   */
  async start(dto: StartUploadDto, principal: Principal): Promise<UploadTicketDto> {
    if (dto.sizeBytes > this.env.MAX_UPLOAD_BYTES) {
      throw new DomainError(
        'UPLOAD_TOO_LARGE',
        `Files up to ${this.env.MAX_UPLOAD_BYTES} bytes are accepted`,
        HttpStatus.PAYLOAD_TOO_LARGE,
      );
    }
    const brief = dto.description.trim();
    const title = await this.catalog.createDraft(
      {
        type: dto.type,
        name: dto.name.trim(),
        synopsis: brief,
        shortSynopsis: brief.length <= 300 ? brief : `${brief.slice(0, 297)}...`,
        // The most restrictive rating until an editor approves the AI's proposal.
        maturityRating: 'A',
        ...(dto.releaseYear === undefined ? {} : { releaseYear: dto.releaseYear }),
        ...(dto.durationSec === undefined ? {} : { durationSec: dto.durationSec }),
        ...(dto.languages === undefined ? {} : { languages: dto.languages }),
        mediaKey: this.env.DEFAULT_MEDIA_KEY,
      },
      principal,
    );

    const objectKey = objectKeyFor(title.id, dto.fileName);
    const headers = { 'content-type': dto.contentType, [UPLOADED_BY_HEADER]: principal.userId };
    const uploadUrl = await getSignedUrl(
      this.s3,
      new PutObjectCommand({
        Bucket: this.env.UPLOADS_BUCKET,
        Key: objectKey,
        ContentType: dto.contentType,
        ContentLength: dto.sizeBytes,
        Metadata: { 'uploaded-by': principal.userId },
      }),
      {
        expiresIn: this.env.UPLOAD_URL_TTL_SEC,
        // Signed as headers (not query parameters), so the browser cannot change them.
        signableHeaders: new Set(['content-type', 'content-length']),
        unhoistableHeaders: new Set([UPLOADED_BY_HEADER]),
      },
    );
    return {
      titleId: title.id,
      slug: title.slug,
      objectKey,
      uploadUrl,
      method: 'PUT',
      headers,
      expiresAt: new Date(Date.now() + this.env.UPLOAD_URL_TTL_SEC * 1000).toISOString(),
    };
  }
}

@ApiTags('uploads')
@Controller('uploads')
@Roles('editor', 'admin')
export class UploadController {
  constructor(private readonly uploads: UploadService) {}

  @Post()
  @ApiOperation({ summary: 'Create a draft title and a pre-signed S3 PUT for its media' })
  @ApiCreatedResponse({ type: UploadTicketDto })
  start(
    @Body() dto: StartUploadDto,
    @CurrentPrincipal() principal: Principal,
  ): Promise<UploadTicketDto> {
    return this.uploads.start(dto, principal);
  }
}

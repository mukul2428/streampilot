import { Field, Float, ID, InputType, Int, ObjectType, registerEnumType } from '@nestjs/graphql';
import {
  ArrayMaxSize,
  IsEnum,
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  Length,
  Max,
  MaxLength,
  Min,
} from 'class-validator';

export enum ReviewDecision {
  APPROVE = 'APPROVE',
  REQUEST_CHANGES = 'REQUEST_CHANGES',
  REJECT = 'REJECT',
}
registerEnumType(ReviewDecision, { name: 'ReviewDecision' });

export enum PipelineStatus {
  DRAFT = 'DRAFT',
  ENRICHING = 'ENRICHING',
  IN_REVIEW = 'IN_REVIEW',
  PUBLISHED = 'PUBLISHED',
  REJECTED = 'REJECTED',
}
registerEnumType(PipelineStatus, {
  name: 'PipelineStatus',
  description: 'Where a title is in content approval',
});

@InputType()
export class StartUploadInput {
  @Field({ description: 'MOVIE or SERIES' }) @IsIn(['MOVIE', 'SERIES']) type: string;
  @Field() @IsString() @Length(1, 200) name: string;
  @Field({ description: "Editor's brief; the AI drafts the final synopsis from it" })
  @IsString()
  @Length(20, 4000)
  description: string;
  @Field(() => Int, { nullable: true })
  @IsOptional()
  @IsInt()
  @Min(1900)
  @Max(2100)
  releaseYear?: number;
  @Field(() => Int, { nullable: true })
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(86_400)
  durationSec?: number;
  @Field(() => [String], { nullable: true })
  @IsOptional()
  @IsString({ each: true })
  @ArrayMaxSize(10)
  languages?: string[];
  @Field() @IsString() @Length(1, 200) fileName: string;
  @Field() @IsString() @Length(1, 100) contentType: string;
  @Field(() => Float, { description: 'Exact file size in bytes' }) @Min(1) sizeBytes: number;
}

@ObjectType()
export class UploadHeader {
  @Field() name: string;
  @Field() value: string;
}

@ObjectType({ description: 'Where and how to PUT the media file (straight to S3)' })
export class UploadTicket {
  @Field(() => ID) titleId: string;
  @Field() slug: string;
  @Field() objectKey: string;
  @Field() uploadUrl: string;
  @Field() method: string;
  @Field(() => [UploadHeader], { description: 'Send exactly these headers: they are signed' })
  headers: UploadHeader[];
  @Field() expiresAt: string;
}

@ObjectType()
export class PipelineTitle {
  @Field(() => ID) id: string;
  @Field() slug: string;
  @Field() name: string;
  @Field() type: string;
  @Field(() => PipelineStatus) status: PipelineStatus;
  @Field({ nullable: true }) updatedAt?: string;
}

@ObjectType()
export class ReviewSummary {
  @Field(() => ID) taskKey: string;
  @Field(() => ID) titleId: string;
  @Field() titleName: string;
  @Field() createdAt: string;
  @Field(() => Int) revision: number;
  @Field({ nullable: true, description: 'OK, NEEDS_ATTENTION or BLOCKED' })
  moderationResult?: string;
  @Field(() => Int) flagCount: number;
  @Field({ nullable: true, description: 'LOW, MEDIUM or HIGH' }) highestSeverity?: string;
}

@ObjectType()
export class ReviewMetadata {
  @Field() synopsis: string;
  @Field() shortSynopsis: string;
  @Field(() => [String]) genres: string[];
  @Field(() => [String]) moods: string[];
  @Field(() => [String]) tags: string[];
  @Field() maturityRating: string;
}

@ObjectType()
export class ReviewCurrentTitle extends ReviewMetadata {
  @Field() name: string;
  @Field() slug: string;
  @Field() type: string;
  @Field() status: string;
  @Field(() => Int, { nullable: true }) releaseYear?: number;
  @Field(() => [String]) languages: string[];
}

@ObjectType()
export class ModerationFlag {
  @Field() code: string;
  @Field() severity: string;
  @Field() message: string;
  @Field({ nullable: true }) field?: string;
}

@ObjectType({ description: 'One review: the title now, the AI proposal, moderation flags' })
export class Review {
  @Field(() => ID) taskKey: string;
  @Field(() => ID) titleId: string;
  @Field() createdAt: string;
  @Field(() => Int) revision: number;
  @Field(() => Int) maxRevisions: number;
  @Field(() => ReviewCurrentTitle) current: ReviewCurrentTitle;
  @Field(() => ReviewMetadata, { nullable: true }) proposal?: ReviewMetadata;
  @Field({ nullable: true }) model?: string;
  @Field({ nullable: true }) promptVersion?: string;
  @Field(() => Float, { nullable: true }) confidence?: number;
  @Field({ nullable: true }) moderationResult?: string;
  @Field(() => [ModerationFlag]) flags: ModerationFlag[];
  @Field({ nullable: true, description: "The previous round's reviewer notes" })
  previousNotes?: string;
}

@InputType()
export class MetadataInput {
  @Field({ nullable: true }) @IsOptional() @IsString() @Length(1, 4000) synopsis?: string;
  @Field({ nullable: true }) @IsOptional() @IsString() @Length(1, 300) shortSynopsis?: string;
  @Field(() => [String], { nullable: true })
  @IsOptional()
  @IsString({ each: true })
  @ArrayMaxSize(10)
  genres?: string[];
  @Field(() => [String], { nullable: true })
  @IsOptional()
  @IsString({ each: true })
  @ArrayMaxSize(10)
  moods?: string[];
  @Field(() => [String], { nullable: true })
  @IsOptional()
  @IsString({ each: true })
  @ArrayMaxSize(30)
  tags?: string[];
  @Field({ nullable: true }) @IsOptional() @IsString() maturityRating?: string;
}

@InputType()
export class DecideReviewInput {
  @Field(() => ID) @IsString() @MaxLength(20) taskKey: string;
  @Field(() => ReviewDecision) @IsEnum(ReviewDecision) decision: ReviewDecision;
  @Field(() => MetadataInput, { nullable: true, description: 'APPROVE: the final metadata' })
  @IsOptional()
  metadata?: MetadataInput;
  @Field({ nullable: true, description: 'Required for REQUEST_CHANGES' })
  @IsOptional()
  @IsString()
  @MaxLength(4000)
  notes?: string;
}

@ObjectType()
export class ReviewDecisionResult {
  @Field(() => ID) taskKey: string;
  @Field(() => ReviewDecision) decision: ReviewDecision;
}

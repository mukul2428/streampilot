import { Field, Float, ID, InputType, Int, ObjectType, registerEnumType } from '@nestjs/graphql';
import { IsOptional, IsString, IsUUID, Length } from 'class-validator';

/*
 * GraphQL types for the ops app (editors and admins): playback analytics, AI usage and
 * cost, the copilot, metadata enrichment and moderation.
 */

// ---- analytics -----------------------------------------------------------------

@ObjectType({ description: 'Playback totals over a window' })
export class PlaybackTotals {
  @Field(() => Int) starts: number;
  @Field(() => Int) completes: number;
  @Field(() => Int) errors: number;
  @Field(() => Float, { description: 'completes / starts' }) completionRate: number;
  @Field(() => Float, { description: 'errors / starts' }) errorRate: number;
  @Field(() => Int) avgStartupMs: number;
  @Field(() => Float, { description: 'Share of watch time spent rebuffering (0..1)' })
  rebufferRatio: number;
}

@ObjectType()
export class PlaybackDay {
  @Field({ description: 'YYYY-MM-DD (UTC)' }) date: string;
  @Field(() => Int) starts: number;
  @Field(() => Int) completes: number;
  @Field(() => Int) errors: number;
  @Field(() => Int) avgBitrateKbps: number;
  @Field(() => Int) avgStartupMs: number;
  @Field(() => Float) rebufferRatio: number;
}

@ObjectType()
export class ErrorCount {
  @Field({ description: 'Player error code, e.g. MANIFEST_TIMEOUT' }) code: string;
  @Field(() => Int) count: number;
}

@ObjectType()
export class TitleAnalytics {
  @Field(() => ID) titleId: string;
  @Field() name: string;
  @Field(() => Int) days: number;
  @Field() from: string;
  @Field() to: string;
  @Field(() => PlaybackTotals) totals: PlaybackTotals;
  @Field(() => [PlaybackDay]) daily: PlaybackDay[];
  @Field(() => [ErrorCount]) errorsByCode: ErrorCount[];
}

@ObjectType()
export class AffectedTitle {
  @Field(() => ID) titleId: string;
  @Field() name: string;
  @Field(() => Int) count: number;
}

@ObjectType()
export class PlaybackErrorStat {
  @Field() code: string;
  @Field(() => Int) count: number;
  @Field(() => Int, { description: 'Count in the window of the same length just before' })
  previousCount: number;
  @Field(() => [AffectedTitle], { description: 'The three most affected titles' })
  titles: AffectedTitle[];
}

@ObjectType()
export class TopPlaybackErrors {
  @Field(() => Int) days: number;
  @Field() from: string;
  @Field() to: string;
  @Field(() => Int) totalStarts: number;
  @Field(() => Int) totalErrors: number;
  @Field(() => [PlaybackErrorStat]) items: PlaybackErrorStat[];
}

// ---- AI usage ------------------------------------------------------------------

@ObjectType({ description: 'Model calls for one feature and model' })
export class AiUsageRow {
  @Field({ description: 'Feature, e.g. copilot_analytics, semantic_search' }) agent: string;
  @Field({ description: 'chat or embedding' }) operation: string;
  @Field() provider: string;
  @Field() model: string;
  @Field(() => Int) calls: number;
  @Field(() => Int) cacheHits: number;
  @Field(() => Int) inputTokens: number;
  @Field(() => Int) outputTokens: number;
  @Field(() => Float) costUsd: number;
  @Field(() => Float, { description: 'What the semantic cache saved' }) savedUsd: number;
  @Field(() => Int) avgLatencyMs: number;
}

@ObjectType({ description: 'How often a guardrail fired' })
export class GuardrailStat {
  @Field({ description: 'input, output or tool' }) stage: string;
  @Field() rule: string;
  @Field({ description: 'blocked, redacted or flagged' }) action: string;
  @Field(() => Int) events: number;
}

@ObjectType()
export class AiUsage {
  @Field(() => Int) days: number;
  @Field(() => Float) totalCostUsd: number;
  @Field(() => Float) totalSavedUsd: number;
  @Field(() => Float, { description: 'Share of model calls answered from the semantic cache' })
  cacheHitRate: number;
  @Field(() => [AiUsageRow]) rows: AiUsageRow[];
  @Field(() => [GuardrailStat]) guardrails: GuardrailStat[];
}

// ---- copilot -------------------------------------------------------------------

export enum CitationKind {
  TITLE = 'TITLE',
  GUIDELINE = 'GUIDELINE',
}
registerEnumType(CitationKind, { name: 'CitationKind' });

@ObjectType({ description: 'A source an answer is based on' })
export class Citation {
  @Field(() => CitationKind) kind: CitationKind;
  @Field({ description: 'Title id, or guideline chunk id such as maturity-ratings#3' }) id: string;
  @Field() label: string;
}

@ObjectType()
export class CopilotToolCall {
  @Field() tool: string;
  @Field({ description: 'The arguments, as JSON' }) argsJson: string;
}

@ObjectType({ description: 'A change the copilot will make only after the user confirms it' })
export class CopilotPendingAction {
  @Field() toolCallId: string;
  @Field() tool: string;
  @Field({ description: 'The arguments, as JSON' }) argsJson: string;
}

@ObjectType()
export class CopilotAnswer {
  @Field(() => ID) threadId: string;
  @Field(() => String, { nullable: true, description: 'search, analytics, metadata or moderation' })
  agent: string | null;
  @Field(() => String, {
    nullable: true,
    description: 'Null while a change waits for confirmation',
  })
  answer: string | null;
  @Field({ description: 'A guardrail refused the question' }) blocked: boolean;
  @Field(() => [Citation]) citations: Citation[];
  @Field(() => [CopilotToolCall]) toolCalls: CopilotToolCall[];
  @Field(() => [CopilotPendingAction]) pendingActions: CopilotPendingAction[];
}

@ObjectType()
export class CopilotThread {
  @Field(() => ID) id: string;
  @Field() title: string;
  @Field() createdAt: string;
  @Field() updatedAt: string;
}

@ObjectType()
export class CopilotMessage {
  @Field(() => ID) id: string;
  @Field({ description: 'user or assistant' }) role: string;
  @Field() content: string;
  @Field(() => [CopilotToolCall]) toolCalls: CopilotToolCall[];
  @Field(() => [Citation]) citations: Citation[];
  @Field() createdAt: string;
}

@ObjectType()
export class CopilotConversation {
  @Field(() => ID) id: string;
  @Field(() => [CopilotMessage]) messages: CopilotMessage[];
  @Field(() => [CopilotPendingAction]) pendingActions: CopilotPendingAction[];
}

@InputType()
export class AskCopilotInput {
  @Field({ description: 'The question, in plain words' })
  @IsString()
  @Length(1, 4000)
  message: string;

  @Field(() => ID, { nullable: true, description: 'Continue this conversation' })
  @IsOptional()
  @IsUUID()
  threadId?: string;
}

// ---- enrichment and moderation -------------------------------------------------

@ObjectType({ description: 'AI-written metadata for an editor to review; the title is unchanged' })
export class MetadataProposal {
  @Field(() => ID) id: string;
  @Field(() => ID) titleId: string;
  @Field() synopsis: string;
  @Field() shortSynopsis: string;
  @Field(() => [String]) genres: string[];
  @Field(() => [String]) moods: string[];
  @Field(() => [String]) tags: string[];
  @Field() maturityRating: string;
  @Field({ description: 'The rating guideline the suggestion relies on' }) ratingRule: string;
  @Field({ description: 'Which facts the model used' }) note: string;
  @Field({ description: 'Schema, rule and self-check results, as JSON' }) checksJson: string;
  @Field(() => [String], { description: 'Guideline chunk ids used' }) citations: string[];
}

export enum ModerationVerdict {
  PASS = 'PASS',
  REVIEW = 'REVIEW',
  BLOCK = 'BLOCK',
}
registerEnumType(ModerationVerdict, { name: 'ModerationVerdict' });

@ObjectType()
export class ModerationIssue {
  @Field({ description: 'rules or model' }) source: string;
  @Field() rule: string;
  @Field(() => ModerationVerdict) severity: ModerationVerdict;
  @Field() message: string;
  @Field(() => String, { nullable: true, description: 'Guideline chunk id' }) citation:
    string | null;
}

@ObjectType()
export class ModerationResult {
  @Field(() => ID) id: string;
  @Field(() => ID) titleId: string;
  @Field(() => ModerationVerdict) verdict: ModerationVerdict;
  @Field(() => [ModerationIssue]) issues: ModerationIssue[];
  @Field({ description: 'False when only the deterministic rules ran' }) modelChecked: boolean;
}

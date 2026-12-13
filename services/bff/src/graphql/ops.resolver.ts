import { Args, Context, ID, Int, Mutation, Query, Resolver } from '@nestjs/graphql';
import { Roles } from '@streampilot/auth';
import {
  type AiCitation,
  type AiCopilotAnswer,
  type AiPendingAction,
  type AiToolCall,
} from '../downstream/types';
import { type RequestContext } from './context';
import { asEnum } from './models';
import {
  AiUsage,
  AskCopilotInput,
  Citation,
  CitationKind,
  CopilotAnswer,
  CopilotConversation,
  CopilotPendingAction,
  CopilotThread,
  CopilotToolCall,
  MetadataProposal,
  ModerationResult,
  ModerationVerdict,
  TitleAnalytics,
  TopPlaybackErrors,
} from './ops.models';

const clamp = (value: number, min: number, max: number): number =>
  Math.min(Math.max(Math.trunc(value), min), max);

const toCitation = (citation: AiCitation): Citation => ({
  kind: asEnum(CitationKind, citation.kind.toUpperCase(), 'CitationKind'),
  id: citation.id,
  label: citation.label,
});

const toToolCall = (call: AiToolCall): CopilotToolCall => ({
  tool: call.tool,
  argsJson: JSON.stringify(call.args),
});

const toPending = (action: AiPendingAction): CopilotPendingAction => ({
  toolCallId: action.toolCallId,
  tool: action.tool,
  argsJson: JSON.stringify(action.args),
});

function toAnswer(answer: AiCopilotAnswer): CopilotAnswer {
  return {
    threadId: answer.threadId,
    agent: answer.agent,
    answer: answer.answer,
    blocked: answer.blocked,
    citations: answer.citations.map(toCitation),
    toolCalls: answer.toolCalls.map(toToolCall),
    pendingActions: answer.pendingActions.map(toPending),
  };
}

/**
 * Operations for the ops app. Every field needs the editor or admin role; the services
 * behind it check the role again from the internal token.
 */
@Resolver()
@Roles('editor', 'admin')
export class OpsResolver {
  @Query(() => TitleAnalytics, { description: 'Daily playback statistics for one title' })
  async titleAnalytics(
    @Args('titleId', { type: () => ID }) titleId: string,
    @Args('days', { type: () => Int, defaultValue: 7 }) days: number,
    @Context() ctx: RequestContext,
  ): Promise<TitleAnalytics> {
    return ctx.downstream.titleAnalytics(titleId, clamp(days, 1, 90), await ctx.internalToken());
  }

  @Query(() => TopPlaybackErrors, { description: 'Most frequent playback errors, worst first' })
  async topPlaybackErrors(
    @Args('days', { type: () => Int, defaultValue: 7 }) days: number,
    @Args('first', { type: () => Int, defaultValue: 5 }) first: number,
    @Context() ctx: RequestContext,
  ): Promise<TopPlaybackErrors> {
    return ctx.downstream.topErrors(
      clamp(days, 1, 90),
      clamp(first, 1, 20),
      await ctx.internalToken(),
    );
  }

  @Query(() => AiUsage, { description: 'Model calls, cost, cache savings and guardrail events' })
  async aiUsage(
    @Args('days', { type: () => Int, defaultValue: 7 }) days: number,
    @Context() ctx: RequestContext,
  ): Promise<AiUsage> {
    return ctx.downstream.aiUsage(clamp(days, 1, 90), await ctx.internalToken());
  }

  @Query(() => [CopilotThread], { description: "The signed-in user's copilot conversations" })
  async copilotThreads(@Context() ctx: RequestContext): Promise<CopilotThread[]> {
    return (await ctx.downstream.copilotThreads(await ctx.internalToken())).items;
  }

  @Query(() => CopilotConversation, { description: 'One of your conversations, with its messages' })
  async copilotThread(
    @Args('id', { type: () => ID }) id: string,
    @Context() ctx: RequestContext,
  ): Promise<CopilotConversation> {
    const thread = await ctx.downstream.copilotMessages(id, await ctx.internalToken());
    return {
      id,
      messages: thread.items.map((message) => ({
        id: message.id,
        role: message.role,
        content: message.content,
        toolCalls: message.toolCalls.map(toToolCall),
        citations: message.citations.map(toCitation),
        createdAt: message.createdAt,
      })),
      pendingActions: thread.pendingActions.map(toPending),
    };
  }

  @Mutation(() => CopilotAnswer, {
    description: 'Ask the ops copilot (whole answer at once; the ops app streams via REST)',
  })
  async askCopilot(
    @Args('input') input: AskCopilotInput,
    @Context() ctx: RequestContext,
  ): Promise<CopilotAnswer> {
    return toAnswer(await ctx.downstream.askCopilot(input, await ctx.internalToken()));
  }

  @Mutation(() => CopilotAnswer, {
    description: 'Approve or decline the change the copilot proposed',
  })
  async confirmCopilotAction(
    @Args('threadId', { type: () => ID }) threadId: string,
    @Args('approved') approved: boolean,
    @Context() ctx: RequestContext,
  ): Promise<CopilotAnswer> {
    return toAnswer(
      await ctx.downstream.confirmCopilot(threadId, approved, await ctx.internalToken()),
    );
  }

  @Mutation(() => MetadataProposal, { description: 'Generate a metadata proposal for review' })
  async enrichTitle(
    @Args('titleId', { type: () => ID }) titleId: string,
    @Context() ctx: RequestContext,
  ): Promise<MetadataProposal> {
    const result = await ctx.downstream.enrichTitle(titleId, await ctx.internalToken());
    return {
      id: result.id,
      titleId: result.titleId,
      ...result.proposal,
      checksJson: JSON.stringify(result.checks),
      citations: result.citations,
    };
  }

  @Mutation(() => ModerationResult, {
    description: 'Check a title against the editorial guidelines',
  })
  async moderateTitle(
    @Args('titleId', { type: () => ID }) titleId: string,
    @Context() ctx: RequestContext,
  ): Promise<ModerationResult> {
    const result = await ctx.downstream.moderateTitle(titleId, await ctx.internalToken());
    return {
      ...result,
      verdict: asEnum(ModerationVerdict, result.verdict, 'ModerationVerdict'),
      issues: result.issues.map(({ severity, ...issue }) => ({
        ...issue,
        severity: asEnum(ModerationVerdict, severity, 'ModerationVerdict'),
      })),
    };
  }
}

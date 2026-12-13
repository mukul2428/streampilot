import { Args, Context, ID, Int, Mutation, Query, Resolver } from '@nestjs/graphql';
import { Roles } from '@streampilot/auth';
import { type RequestContext } from './context';
import { asEnum } from './models';
import {
  DecideReviewInput,
  PipelineStatus,
  PipelineTitle,
  Review,
  ReviewDecision,
  ReviewDecisionResult,
  ReviewSummary,
  StartUploadInput,
  UploadTicket,
} from './workflow.models';

/** Drop nulls so optional GraphQL fields come out as undefined. */
const opt = <T>(value: T | null): T | undefined => value ?? undefined;

/** GraphQL inputs are class instances; downstream bodies are plain JSON. */
const plain = (input: object): Record<string, unknown> =>
  JSON.parse(JSON.stringify(input)) as Record<string, unknown>;

/**
 * Content approval for the ops app: uploads, the pipeline, and the editors' review queue.
 * The workflow service (Camunda) does the work; this layer only reshapes it.
 */
@Resolver()
@Roles('editor', 'admin')
export class WorkflowResolver {
  @Mutation(() => UploadTicket, {
    description: 'Create a draft title and get a pre-signed URL to PUT its media file to',
  })
  async startUpload(
    @Args('input') input: StartUploadInput,
    @Context() ctx: RequestContext,
  ): Promise<UploadTicket> {
    const ticket = await ctx.downstream.startUpload(plain(input), await ctx.internalToken());
    return {
      ...ticket,
      headers: Object.entries(ticket.headers).map(([name, value]) => ({ name, value })),
    };
  }

  @Query(() => [PipelineTitle], {
    description: 'Titles moving through content approval, most recently changed first',
  })
  async pipelineTitles(
    @Args('first', { type: () => Int, defaultValue: 30 }) first: number,
    @Context() ctx: RequestContext,
  ): Promise<PipelineTitle[]> {
    const token = await ctx.internalToken();
    const limit = Math.min(Math.max(Math.trunc(first), 1), 50);
    const statuses = [
      PipelineStatus.DRAFT,
      PipelineStatus.ENRICHING,
      PipelineStatus.IN_REVIEW,
      PipelineStatus.REJECTED,
    ];
    const pages = await Promise.all(
      statuses.map((status) => ctx.downstream.titlesByStatus(status, limit, token)),
    );
    return pages
      .flatMap((page) => page.items)
      .map((title) => {
        const updatedAt = (title as { updatedAt?: string }).updatedAt;
        return {
          id: title.id,
          slug: title.slug,
          name: title.name,
          type: title.type,
          status: asEnum(PipelineStatus, title.status, 'PipelineStatus'),
          ...(updatedAt ? { updatedAt } : {}),
        };
      })
      .sort((a, b) => (b.updatedAt ?? '').localeCompare(a.updatedAt ?? ''))
      .slice(0, limit);
  }

  @Query(() => [ReviewSummary], { description: 'Open reviews, oldest first' })
  async reviewQueue(@Context() ctx: RequestContext): Promise<ReviewSummary[]> {
    const items = await ctx.downstream.reviews(await ctx.internalToken());
    return items.map((item) => ({
      ...item,
      moderationResult: opt(item.moderationResult),
      highestSeverity: opt(item.highestSeverity),
    }));
  }

  @Query(() => Review, { description: 'One open review' })
  async review(
    @Args('taskKey', { type: () => ID }) taskKey: string,
    @Context() ctx: RequestContext,
  ): Promise<Review> {
    const review = await ctx.downstream.review(taskKey, await ctx.internalToken());
    return {
      ...review,
      current: { ...review.current, releaseYear: opt(review.current.releaseYear) },
      proposal: opt(review.proposal),
      model: opt(review.model),
      promptVersion: opt(review.promptVersion),
      confidence: opt(review.confidence),
      moderationResult: opt(review.moderationResult),
      previousNotes: opt(review.previousNotes),
    };
  }

  @Mutation(() => ReviewDecisionResult, {
    description: 'Approve (publishes), request changes (another AI round) or reject',
  })
  async decideReview(
    @Args('input') input: DecideReviewInput,
    @Context() ctx: RequestContext,
  ): Promise<ReviewDecisionResult> {
    const { taskKey, ...body } = plain(input);
    const result = await ctx.downstream.decideReview(
      String(taskKey),
      body,
      await ctx.internalToken(),
    );
    return {
      taskKey: result.taskKey,
      decision: asEnum(ReviewDecision, result.decision, 'ReviewDecision'),
    };
  }
}

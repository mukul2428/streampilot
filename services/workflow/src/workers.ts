import { randomUUID } from 'node:crypto';
import { type PublishCommand } from '@aws-sdk/client-sns';
import { Logger } from '@nestjs/common';
import type { Principal } from '@streampilot/auth';
import { createEvent, EVENT_SOURCES } from '@streampilot/contracts';
import type { EventPublisher } from '@streampilot/messaging';
import { HttpError } from '@streampilot/resilience';
import { WORKFLOW_PRINCIPAL, type CatalogPort, type TitlePatch } from './catalog.client';
import { MAX_AI_REQUESTS, type ProcessVariables } from './process';

/**
 * The part of an activated Camunda job the handlers use. The SDK's job satisfies it; tests
 * pass a plain object. Every handler ends in exactly one complete() or fail().
 */
export interface WorkerJob<R = unknown> {
  processInstanceKey: unknown;
  variables: Partial<ProcessVariables>;
  customHeaders: Record<string, unknown>;
  retries: number;
  complete(variables?: Record<string, unknown>): Promise<R>;
  fail(body: { errorMessage: string; retries: number; retryBackoff?: number }): Promise<R>;
}

export interface Notifier {
  send(command: PublishCommand['input']): Promise<unknown>;
}

/** Thrown when retrying cannot help: the job goes straight to an incident. */
export class PermanentJobError extends Error {}

/** 5 s, 10 s, 20 s between the 3 tries Camunda gives each job. */
export function retryBackoffMs(retriesLeft: number): number {
  return 5_000 * 2 ** Math.max(0, 2 - retriesLeft);
}

function requireVariable<K extends keyof ProcessVariables>(
  variables: Partial<ProcessVariables>,
  name: K,
): NonNullable<ProcessVariables[K]> {
  const value = variables[name];
  if (value === undefined) {
    throw new PermanentJobError(`Process variable ${name} is missing`);
  }
  return value;
}

/** The metadata fields an editor can approve; anything else in `metadata` is ignored. */
const APPROVABLE = [
  'synopsis',
  'shortSynopsis',
  'genres',
  'moods',
  'tags',
  'maturityRating',
] as const;

export function approvedPatch(variables: Partial<ProcessVariables>): TitlePatch {
  const source = { ...variables.proposal, ...variables.metadata };
  const patch: Record<string, unknown> = {};
  for (const field of APPROVABLE) {
    const value = source[field];
    if (value !== undefined) patch[field] = Array.isArray(value) ? unique(value) : value;
  }
  return patch;
}

/** Drop repeats from an edited list, ignoring case: ['Heist', 'heist'] -> ['Heist']. */
function unique(values: unknown[]): unknown[] {
  const seen = new Set<string>();
  return values.filter((value) => {
    const key = String(value).trim().toLowerCase();
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

export interface HandlerDeps {
  catalog: CatalogPort;
  events: EventPublisher;
  notifier: Notifier;
  notificationsTopicArn: string;
}

/**
 * What each service task in content-approval.bpmn does. Kept apart from the polling so each
 * handler can be tested with a fake job.
 */
export class JobHandlers {
  private readonly logger = new Logger(JobHandlers.name);

  constructor(private readonly deps: HandlerDeps) {}

  /** title-status: set the catalog status named in the task header. Repeating it is harmless. */
  status<R>(job: WorkerJob<R>): Promise<R> {
    return this.run(job, async () => {
      const status = job.customHeaders.status;
      if (typeof status !== 'string') throw new PermanentJobError('Task header status is missing');
      const titleId = requireVariable(job.variables, 'titleId');
      const title = await this.deps.catalog.getTitle(titleId, WORKFLOW_PRINCIPAL);
      if (title.status !== status) {
        await this.deps.catalog.setStatus(titleId, status, WORKFLOW_PRINCIPAL);
      }
      return {};
    });
  }

  /** ai-enrich: ask the AI service for a metadata proposal; the answer comes back as a message. */
  enrich<R>(job: WorkerJob<R>): Promise<R> {
    return this.run(job, async () => {
      const titleId = requireVariable(job.variables, 'titleId');
      const requests = this.nextRequest(job.variables.enrichRequests, 'enrichment');
      const jobId = randomUUID();
      const notes = job.variables.reviewerNotes;
      await this.deps.events.publish(
        createEvent(
          'TitleEnrichmentRequested.v1',
          {
            jobId,
            titleId,
            processInstanceKey: String(job.processInstanceKey),
            attempt: (job.variables.revision ?? 0) + 1,
            ...(notes ? { reviewerNotes: notes } : {}),
          },
          { source: EVENT_SOURCES.workflow, correlationId: titleId },
        ),
      );
      return { enrichJobId: jobId, enrichRequests: requests };
    });
  }

  /** ai-moderate: ask the AI service to check the proposal against the content guidelines. */
  moderate<R>(job: WorkerJob<R>): Promise<R> {
    return this.run(job, async () => {
      const titleId = requireVariable(job.variables, 'titleId');
      const requests = this.nextRequest(job.variables.moderateRequests, 'moderation');
      const jobId = randomUUID();
      await this.deps.events.publish(
        createEvent(
          'TitleModerationRequested.v1',
          { jobId, titleId, processInstanceKey: String(job.processInstanceKey) },
          { source: EVENT_SOURCES.workflow, correlationId: titleId },
        ),
      );
      return { moderateJobId: jobId, moderateRequests: requests };
    });
  }

  /**
   * publish-title: save the metadata the editor approved, then publish, both as that editor.
   * The catalog emits TitlePublished, which refreshes caches, embeddings and notifications.
   */
  publish<R>(job: WorkerJob<R>): Promise<R> {
    return this.run(job, async () => {
      const titleId = requireVariable(job.variables, 'titleId');
      const reviewer: Principal = {
        userId: requireVariable(job.variables, 'reviewedBy'),
        username: job.variables.reviewedByName ?? 'editor',
        roles: ['editor'],
      };
      const title = await this.deps.catalog.getTitle(titleId, reviewer);
      if (title.status !== 'PUBLISHED') {
        const patch = approvedPatch(job.variables);
        if (Object.keys(patch).length > 0) {
          await this.deps.catalog.updateTitle(titleId, patch, reviewer);
        }
        await this.deps.catalog.setStatus(titleId, 'PUBLISHED', reviewer);
      }
      return {};
    });
  }

  /** escalate-review: tell admins a review has waited longer than REVIEW_TIMEOUT. */
  escalate<R>(job: WorkerJob<R>): Promise<R> {
    return this.run(job, async () => {
      const titleId = requireVariable(job.variables, 'titleId');
      await this.deps.notifier.send({
        TopicArn: this.deps.notificationsTopicArn,
        Subject: 'StreamPilot: title review overdue',
        Message: JSON.stringify({
          type: 'ReviewOverdue',
          titleId,
          processInstanceKey: String(job.processInstanceKey),
          waitedFor: job.variables.reviewTimeout,
        }),
        MessageAttributes: { type: { DataType: 'String', StringValue: 'ReviewOverdue' } },
      });
      return {};
    });
  }

  private nextRequest(sent: number | undefined, what: string): number {
    const next = (sent ?? 0) + 1;
    if (next > MAX_AI_REQUESTS) {
      throw new PermanentJobError(
        `The AI service did not answer ${MAX_AI_REQUESTS} ${what} requests; check services/ai and the ai-jobs DLQ, then retry`,
      );
    }
    return next;
  }

  /**
   * Run a handler and report the outcome. Transient failures use one of the job's retries with
   * a growing backoff; a permanent one (bad data, a 4xx from the catalog) raises an incident
   * at once, where an operator can fix the cause in Operate and retry.
   */
  private async run<R>(
    job: WorkerJob<R>,
    work: () => Promise<Record<string, unknown>>,
  ): Promise<R> {
    let output: Record<string, unknown>;
    try {
      output = await work();
    } catch (error) {
      const permanent =
        error instanceof PermanentJobError || (error instanceof HttpError && error.status < 500);
      const retries = permanent ? 0 : Math.max(0, job.retries - 1);
      const message = error instanceof Error ? error.message : String(error);
      this.logger.warn(
        { processInstanceKey: String(job.processInstanceKey), retries, error: message },
        'Job failed',
      );
      return job.fail({ errorMessage: message, retries, retryBackoff: retryBackoffMs(retries) });
    }
    return job.complete(output);
  }
}

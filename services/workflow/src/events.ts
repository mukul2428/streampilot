import { Logger } from '@nestjs/common';
import type { StreamPilotEvent } from '@streampilot/contracts';
import { WORKFLOW_PRINCIPAL, type CatalogPort } from './catalog.client';
import type { ProcessEngine } from './engine';
import { MESSAGES } from './process';

/** A title can (re)enter content approval only from these statuses. */
const STARTABLE = new Set(['DRAFT', 'REJECTED']);

/**
 * Turns events from the workflow-events queue into Camunda messages:
 * - TitleUploaded starts content approval;
 * - TitleEnriched / TitleModerated wake the instance waiting for that AI job.
 * Each step is idempotent (Camunda message ids, correlation by title or job id), so an SQS
 * redelivery is harmless.
 */
export class WorkflowEventHandler {
  private readonly logger = new Logger(WorkflowEventHandler.name);

  constructor(
    private readonly engine: ProcessEngine,
    private readonly catalog: CatalogPort,
    private readonly timeouts: { review: string; aiResponse: string },
  ) {}

  async handle(event: StreamPilotEvent): Promise<void> {
    switch (event.type) {
      case 'TitleUploaded': {
        const { titleId, uploadedBy, objectKey } = event.data;
        const title = await this.catalog.getTitle(titleId, WORKFLOW_PRINCIPAL);
        if (!STARTABLE.has(title.status)) {
          this.logger.log(
            { titleId, status: title.status },
            'Upload ignored: title is not a draft',
          );
          return;
        }
        await this.engine.startApproval(event.id, {
          titleId,
          uploadedBy,
          objectKey,
          reviewTimeout: this.timeouts.review,
          aiResponseTimeout: this.timeouts.aiResponse,
        });
        this.logger.log({ titleId }, 'Content approval started');
        return;
      }
      case 'TitleEnriched': {
        const { jobId, proposal, model, promptVersion, confidence } = event.data;
        await this.engine.deliverAiResult(MESSAGES.enriched, jobId, event.id, {
          proposal,
          enrichment: { model, promptVersion, confidence },
        });
        return;
      }
      case 'TitleModerated': {
        const { jobId, result, flags, model, promptVersion } = event.data;
        await this.engine.deliverAiResult(MESSAGES.moderated, jobId, event.id, {
          moderationResult: result,
          moderationFlags: flags,
          moderation: { model, promptVersion },
        });
        return;
      }
      default:
        // The queue only routes the three types above; anything else is not ours.
        this.logger.warn({ type: event.type }, 'Ignored an unexpected event');
    }
  }
}

import { join } from 'node:path';
import {
  createCamundaClient,
  type CamundaClient,
  ElementId,
  ProcessDefinitionId,
  UserTaskKey,
} from '@camunda8/orchestration-cluster-api';
import { BPMN_FILE, MESSAGES, PROCESS_ID, REVIEW_TASK_ID, type ProcessVariables } from './process';

/** The BPMN files ship next to dist/, in services/workflow/bpmn. */
export const BPMN_DIR = join(__dirname, '..', 'bpmn');

/** Buffer AI results this long, in case one arrives before the process waits for it. */
const AI_MESSAGE_TTL_MS = 60 * 60 * 1000;

export interface ReviewTask {
  taskKey: string;
  processInstanceKey: string;
  createdAt: string;
  variables: Partial<ProcessVariables>;
}

export class TaskNotFoundError extends Error {}

export function createCamunda(options: {
  restAddress: string;
  username: string;
  password: string;
}): CamundaClient {
  return createCamundaClient({
    config: {
      CAMUNDA_REST_ADDRESS: options.restAddress,
      CAMUNDA_AUTH_STRATEGY: 'BASIC',
      CAMUNDA_BASIC_AUTH_USERNAME: options.username,
      CAMUNDA_BASIC_AUTH_PASSWORD: options.password,
      CAMUNDA_SDK_LOG_LEVEL: 'warn',
    },
  });
}

/**
 * Everything the workflow service asks of Camunda, in domain terms. Job workers are separate
 * (workers.ts); this class covers deploying, messages and the editors' user tasks.
 */
export class ProcessEngine {
  constructor(readonly camunda: CamundaClient) {}

  /** Deploying an unchanged file is a no-op in Camunda: it keeps the current version. */
  async deploy(): Promise<number> {
    const result = await this.camunda.deployResourcesFromFiles([join(BPMN_DIR, BPMN_FILE)]);
    const process = result.processes.find((p) => p.processDefinitionId === PROCESS_ID);
    if (!process) throw new Error(`${BPMN_FILE} did not deploy ${PROCESS_ID}`);
    return process.processDefinitionVersion;
  }

  /**
   * Start content approval for an upload. The correlation key is the title id, so Camunda
   * starts no second instance while one is active for the title. No TTL: a duplicate that
   * arrives after the process ended must not start it again.
   */
  async startApproval(
    eventId: string,
    variables: Pick<
      ProcessVariables,
      'titleId' | 'uploadedBy' | 'objectKey' | 'reviewTimeout' | 'aiResponseTimeout'
    >,
  ): Promise<void> {
    await this.camunda.publishMessage({
      name: MESSAGES.uploaded,
      correlationKey: variables.titleId,
      messageId: eventId,
      timeToLive: 0,
      variables: { ...variables, revision: 0, enrichRequests: 0, moderateRequests: 0 },
    });
  }

  /**
   * Hand an AI result to the process waiting for it. The correlation key is the job id the
   * worker sent with the request, so a late answer to an earlier attempt matches nothing.
   * The message id (the event id) makes a redelivered event a no-op while it is buffered.
   */
  async deliverAiResult(
    message: typeof MESSAGES.enriched | typeof MESSAGES.moderated,
    jobId: string,
    eventId: string,
    variables: Partial<ProcessVariables>,
  ): Promise<void> {
    await this.camunda.publishMessage({
      name: message,
      correlationKey: jobId,
      messageId: eventId,
      timeToLive: AI_MESSAGE_TTL_MS,
      variables,
    });
  }

  /** Open review tasks, oldest first. Search results lag the engine by up to a second. */
  async openReviews(limit = 100): Promise<ReviewTask[]> {
    const result = await this.camunda.searchUserTasks(
      {
        filter: {
          state: 'CREATED',
          elementId: ElementId.assumeExists(REVIEW_TASK_ID),
          processDefinitionId: ProcessDefinitionId.assumeExists(PROCESS_ID),
        },
        sort: [{ field: 'creationDate', order: 'ASC' }],
        page: { limit },
      },
      { consistency: { waitUpToMs: 0 } },
    );
    return Promise.all(
      result.items.map(async (task) => ({
        taskKey: String(task.userTaskKey),
        processInstanceKey: String(task.processInstanceKey),
        createdAt: task.creationDate,
        variables: await this.taskVariables(String(task.userTaskKey)),
      })),
    );
  }

  /** One open review task, or TaskNotFoundError (unknown, completed, or not a review). */
  async review(taskKey: string): Promise<ReviewTask> {
    const key = UserTaskKey.assumeExists(taskKey);
    let task;
    try {
      task = await this.camunda.getUserTask(
        { userTaskKey: key },
        { consistency: { waitUpToMs: 0 } },
      );
    } catch {
      throw new TaskNotFoundError(taskKey);
    }
    if (task.state !== 'CREATED' || task.elementId !== REVIEW_TASK_ID) {
      throw new TaskNotFoundError(taskKey);
    }
    return {
      taskKey,
      processInstanceKey: String(task.processInstanceKey),
      createdAt: task.creationDate,
      variables: await this.taskVariables(taskKey),
    };
  }

  async completeReview(taskKey: string, variables: Partial<ProcessVariables>): Promise<void> {
    await this.camunda.completeUserTask({
      userTaskKey: UserTaskKey.assumeExists(taskKey),
      variables,
    });
  }

  /** The variables a task sees, the innermost scope winning, with full (untruncated) values. */
  private async taskVariables(taskKey: string): Promise<Partial<ProcessVariables>> {
    const result = await this.camunda.searchUserTaskEffectiveVariables(
      {
        userTaskKey: UserTaskKey.assumeExists(taskKey),
        truncateValues: false,
        page: { limit: 100 },
      },
      { consistency: { waitUpToMs: 0 } },
    );
    const variables: Record<string, unknown> = {};
    for (const variable of result.items) {
      variables[variable.name] = JSON.parse(variable.value) as unknown;
    }
    return variables;
  }
}

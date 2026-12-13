import type { JobActionReceipt, JobWorker } from '@camunda8/orchestration-cluster-api';
import { Logger, type OnApplicationBootstrap, type OnApplicationShutdown } from '@nestjs/common';
import type { SqsEventConsumer } from '@streampilot/messaging';
import type { ProcessEngine } from './engine';
import { JOB_TYPES } from './process';
import type { JobHandlers, WorkerJob } from './workers';

const DEPLOY_RETRY_MS = 5_000;

/**
 * Starts the moving parts once the app is up: deploys the BPMN, starts one Camunda job worker
 * per task type, and starts consuming the workflow-events queue. Stops them on shutdown.
 */
export class WorkflowRuntime implements OnApplicationBootstrap, OnApplicationShutdown {
  private readonly logger = new Logger(WorkflowRuntime.name);
  private readonly workers: JobWorker[] = [];
  private deployTimer: NodeJS.Timeout | undefined;

  constructor(
    private readonly engine: ProcessEngine,
    private readonly handlers: JobHandlers,
    private readonly consumer: SqsEventConsumer | null,
    private readonly workersEnabled: boolean,
  ) {}

  async onApplicationBootstrap(): Promise<void> {
    await this.deploy();
    if (this.workersEnabled) this.startWorkers();
    this.consumer?.start();
  }

  async onApplicationShutdown(): Promise<void> {
    clearTimeout(this.deployTimer);
    for (const worker of this.workers) worker.stop();
    await this.consumer?.stop();
  }

  /** Camunda may still be starting: keep trying in the background instead of crashing. */
  private async deploy(): Promise<void> {
    try {
      const version = await this.engine.deploy();
      this.logger.log({ version }, 'content-approval deployed');
    } catch (error) {
      this.logger.warn(
        { error: error instanceof Error ? error.message : String(error) },
        `Camunda not reachable; retrying the deployment in ${DEPLOY_RETRY_MS / 1000}s`,
      );
      this.deployTimer = setTimeout(() => void this.deploy(), DEPLOY_RETRY_MS);
    }
  }

  private startWorkers(): void {
    type Receipt = typeof JobActionReceipt;
    const routes: [string, (job: WorkerJob<Receipt>) => Promise<Receipt>][] = [
      [JOB_TYPES.status, (job) => this.handlers.status(job)],
      [JOB_TYPES.enrich, (job) => this.handlers.enrich(job)],
      [JOB_TYPES.moderate, (job) => this.handlers.moderate(job)],
      [JOB_TYPES.publish, (job) => this.handlers.publish(job)],
      [JOB_TYPES.escalate, (job) => this.handlers.escalate(job)],
    ];
    for (const [jobType, handle] of routes) {
      this.workers.push(
        this.engine.camunda.createJobWorker({
          jobType,
          maxParallelJobs: 5,
          // A job not finished in this time is handed to another worker.
          jobTimeoutMs: 30_000,
          pollIntervalMs: 500,
          jobHandler: (job) => handle(job),
        }),
      );
    }
    this.logger.log({ jobTypes: routes.map(([type]) => type) }, 'Job workers started');
  }
}

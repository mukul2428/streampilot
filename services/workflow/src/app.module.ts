import { EventBridgeClient } from '@aws-sdk/client-eventbridge';
import { S3Client } from '@aws-sdk/client-s3';
import { SNSClient } from '@aws-sdk/client-sns';
import { SQSClient } from '@aws-sdk/client-sqs';
import { Global, Module, type DynamicModule } from '@nestjs/common';
import { APP_GUARD, Reflector } from '@nestjs/core';
import { createInternalTokenVerifier, InternalTokenGuard } from '@streampilot/auth';
import {
  EventBridgePublisher,
  SqsEventConsumer,
  type EventPublisher,
} from '@streampilot/messaging';
import { HealthModule, loggingModule } from '@streampilot/nest-kit';
import { CATALOG, HttpCatalogClient, type CatalogPort } from './catalog.client';
import { WORKFLOW_ENV, type WorkflowEnv } from './env';
import { createCamunda, ProcessEngine } from './engine';
import { WorkflowEventHandler } from './events';
import { ReviewController, ReviewService } from './reviews';
import { WorkflowRuntime } from './runtime';
import { S3, UploadController, UploadService } from './uploads';
import { JobHandlers, type Notifier } from './workers';

export const EVENT_PUBLISHER = Symbol('EVENT_PUBLISHER');
export const NOTIFIER = Symbol('NOTIFIER');

/** Swap points for tests: fakes for the catalog, events and notifications. */
export interface WorkflowOverrides {
  catalog?: CatalogPort;
  publisher?: EventPublisher;
  notifier?: Notifier;
}

@Global()
@Module({})
class CoreModule {
  static forEnv(env: WorkflowEnv, overrides: WorkflowOverrides): DynamicModule {
    const aws = {
      region: env.AWS_REGION,
      ...(env.AWS_ENDPOINT_URL ? { endpoint: env.AWS_ENDPOINT_URL } : {}),
    };
    return {
      module: CoreModule,
      providers: [
        { provide: WORKFLOW_ENV, useValue: env },
        {
          provide: ProcessEngine,
          useFactory: () =>
            new ProcessEngine(
              createCamunda({
                restAddress: env.CAMUNDA_REST_ADDRESS,
                username: env.CAMUNDA_USERNAME,
                password: env.CAMUNDA_PASSWORD,
              }),
            ),
        },
        {
          provide: CATALOG,
          useFactory: () =>
            overrides.catalog ?? new HttpCatalogClient(env.CATALOG_URL, env.INTERNAL_TOKEN_SECRET),
        },
        {
          provide: EVENT_PUBLISHER,
          useFactory: () =>
            overrides.publisher ??
            new EventBridgePublisher(new EventBridgeClient(aws), env.EVENT_BUS_NAME),
        },
        {
          provide: NOTIFIER,
          useFactory: () => overrides.notifier ?? new SNSClient(aws),
        },
        // LocalStack serves buckets by path (localhost:4566/bucket/key), not by subdomain.
        {
          provide: S3,
          useFactory: () => new S3Client({ ...aws, forcePathStyle: Boolean(env.AWS_ENDPOINT_URL) }),
        },
      ],
      exports: [WORKFLOW_ENV, ProcessEngine, CATALOG, EVENT_PUBLISHER, NOTIFIER, S3],
    };
  }
}

@Module({})
export class AppModule {
  static forEnv(env: WorkflowEnv, overrides: WorkflowOverrides = {}): DynamicModule {
    return {
      module: AppModule,
      imports: [
        CoreModule.forEnv(env, overrides),
        loggingModule({
          service: env.SERVICE_NAME,
          level: env.LOG_LEVEL,
          pretty: env.NODE_ENV === 'development',
        }),
        HealthModule.forChecks({
          inject: [ProcessEngine],
          useFactory: (engine: ProcessEngine) => [
            { name: 'camunda', check: () => engine.camunda.getTopology() },
          ],
        }),
      ],
      controllers: [UploadController, ReviewController],
      providers: [
        UploadService,
        ReviewService,
        {
          provide: JobHandlers,
          inject: [CATALOG, EVENT_PUBLISHER, NOTIFIER],
          useFactory: (catalog: CatalogPort, events: EventPublisher, notifier: Notifier) =>
            new JobHandlers({
              catalog,
              events,
              notifier,
              notificationsTopicArn: env.NOTIFICATIONS_TOPIC_ARN,
            }),
        },
        {
          provide: WorkflowEventHandler,
          inject: [ProcessEngine, CATALOG],
          useFactory: (engine: ProcessEngine, catalog: CatalogPort) =>
            new WorkflowEventHandler(engine, catalog, {
              review: env.REVIEW_TIMEOUT,
              aiResponse: env.AI_RESPONSE_TIMEOUT,
            }),
        },
        {
          provide: WorkflowRuntime,
          inject: [ProcessEngine, JobHandlers, WorkflowEventHandler],
          useFactory: (
            engine: ProcessEngine,
            handlers: JobHandlers,
            events: WorkflowEventHandler,
          ) =>
            new WorkflowRuntime(
              engine,
              handlers,
              env.WORKFLOW_EVENTS_QUEUE_URL
                ? new SqsEventConsumer({
                    client: new SQSClient({
                      region: env.AWS_REGION,
                      ...(env.AWS_ENDPOINT_URL ? { endpoint: env.AWS_ENDPOINT_URL } : {}),
                    }),
                    queueUrl: env.WORKFLOW_EVENTS_QUEUE_URL,
                    handler: (event) => events.handle(event),
                  })
                : null,
              env.WORKERS_ENABLED,
            ),
        },
        {
          provide: APP_GUARD,
          inject: [Reflector],
          useFactory: (reflector: Reflector) =>
            new InternalTokenGuard(
              reflector,
              createInternalTokenVerifier(env.INTERNAL_TOKEN_SECRET),
            ),
        },
      ],
    };
  }
}

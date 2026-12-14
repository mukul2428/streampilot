import { DescribeTableCommand } from '@aws-sdk/client-dynamodb';
import { type DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { Global, Module, type DynamicModule, type OnApplicationShutdown } from '@nestjs/common';
import { APP_GUARD, Reflector } from '@nestjs/core';
import { createInternalTokenVerifier, InternalTokenGuard } from '@streampilot/auth';
import { HealthModule, loggingModule } from '@streampilot/nest-kit';
import { DownstreamClients } from './clients';
import { PLAYBACK_ENV, type PlaybackEnv } from './env';
import { createS3Client, ManifestResolver } from './media';
import { PlaybackController } from './playback.controller';
import { PlaybackService } from './playback.service';
import { createDocumentClient, ProgressRepository } from './progress.repository';
import {
  KafkaTelemetryPublisher,
  KinesisTelemetryPublisher,
  LogTelemetryPublisher,
  TELEMETRY_PUBLISHER,
  type TelemetryPublisher,
} from './telemetry';

export const DYNAMODB = Symbol('DYNAMODB');

class ClientsLifecycle implements OnApplicationShutdown {
  constructor(private readonly clients: DownstreamClients) {}
  onApplicationShutdown(): void {
    this.clients.shutdown();
  }
}

@Global()
@Module({})
class CoreModule {
  static forEnv(env: PlaybackEnv): DynamicModule {
    const aws = {
      region: env.AWS_REGION,
      ...(env.AWS_ENDPOINT_URL ? { endpoint: env.AWS_ENDPOINT_URL } : {}),
    };
    return {
      module: CoreModule,
      providers: [
        { provide: PLAYBACK_ENV, useValue: env },
        { provide: DYNAMODB, useFactory: () => createDocumentClient(aws) },
        {
          provide: ProgressRepository,
          inject: [DYNAMODB],
          useFactory: (db: DynamoDBDocumentClient) =>
            new ProgressRepository(db, env.PLAYBACK_TABLE),
        },
        {
          provide: ManifestResolver,
          useFactory: () =>
            new ManifestResolver(createS3Client(aws), env.MEDIA_BUCKET, env.MANIFEST_URL_TTL_SEC),
        },
        {
          provide: DownstreamClients,
          useFactory: () =>
            new DownstreamClients({ catalog: env.CATALOG_URL, entitlement: env.ENTITLEMENT_URL }),
        },
        {
          provide: ClientsLifecycle,
          inject: [DownstreamClients],
          useFactory: (clients: DownstreamClients) => new ClientsLifecycle(clients),
        },
        {
          provide: TELEMETRY_PUBLISHER,
          useFactory: (): TelemetryPublisher => {
            switch (env.TELEMETRY_TRANSPORT) {
              case 'kafka':
                return KafkaTelemetryPublisher.connect(env.KAFKA_BROKERS, env.KAFKA_TOPIC);
              case 'kinesis':
                return KinesisTelemetryPublisher.connect(env.KINESIS_STREAM_NAME, aws);
              case 'log':
                return new LogTelemetryPublisher();
            }
          },
        },
      ],
      exports: [
        PLAYBACK_ENV,
        DYNAMODB,
        ProgressRepository,
        ManifestResolver,
        DownstreamClients,
        TELEMETRY_PUBLISHER,
      ],
    };
  }
}

@Module({})
export class AppModule {
  static forEnv(env: PlaybackEnv): DynamicModule {
    return {
      module: AppModule,
      imports: [
        CoreModule.forEnv(env),
        loggingModule({
          service: env.SERVICE_NAME,
          level: env.LOG_LEVEL,
          pretty: env.NODE_ENV === 'development',
        }),
        HealthModule.forChecks({
          inject: [DYNAMODB],
          // Only playback's own store: a catalog outage should not take playback out of rotation.
          useFactory: (db: DynamoDBDocumentClient) => [
            {
              name: 'dynamodb',
              check: () => db.send(new DescribeTableCommand({ TableName: env.PLAYBACK_TABLE })),
            },
          ],
        }),
      ],
      controllers: [PlaybackController],
      providers: [
        PlaybackService,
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

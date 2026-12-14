import { Global, Module, type DynamicModule } from '@nestjs/common';
import { APP_GUARD, Reflector } from '@nestjs/core';
import { createInternalTokenVerifier, InternalTokenGuard } from '@streampilot/auth';
import { type EventPublisher } from '@streampilot/messaging';
import { HealthModule, loggingModule } from '@streampilot/nest-kit';
import { AnalyticsController, AnalyticsService } from './analytics';
import { CollectionsController, CollectionsService } from './collections';
import { CATALOG_ENV, type CatalogEnv } from './env';
import { EVENT_PUBLISHER, eventBridgePublisher } from './events';
import { PrismaService } from './prisma.service';
import { TitlesController } from './titles/titles.controller';
import { TelemetryAggregator } from './telemetry/aggregator';
import { TelemetryConsumer } from './telemetry/consumer';
import {
  createKinesisReader,
  KINESIS_READER,
  KinesisTelemetryConsumer,
  type KinesisReader,
} from './telemetry/kinesis';
import { TelemetryRecordProcessor } from './telemetry/processor';
import { TitlesService } from './titles/titles.service';

/** Test seams: replace infrastructure the tests should not reach. */
export interface CatalogOverrides {
  publisher?: EventPublisher;
  kinesis?: KinesisReader;
}

@Global()
@Module({})
class CoreModule {
  static forEnv(env: CatalogEnv, overrides: CatalogOverrides): DynamicModule {
    return {
      module: CoreModule,
      providers: [
        { provide: CATALOG_ENV, useValue: env },
        { provide: EVENT_PUBLISHER, useValue: overrides.publisher ?? eventBridgePublisher(env) },
        { provide: KINESIS_READER, useValue: overrides.kinesis ?? createKinesisReader(env) },
        PrismaService,
      ],
      exports: [CATALOG_ENV, EVENT_PUBLISHER, KINESIS_READER, PrismaService],
    };
  }
}

@Module({})
export class AppModule {
  /** The env is passed in (not read here) so tests can point the app at a test database. */
  static forEnv(env: CatalogEnv, overrides: CatalogOverrides = {}): DynamicModule {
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
          inject: [PrismaService],
          useFactory: (prisma: PrismaService) => [
            { name: 'postgres', check: () => prisma.$queryRaw`SELECT 1` },
          ],
        }),
      ],
      controllers: [TitlesController, CollectionsController, AnalyticsController],
      providers: [
        TitlesService,
        CollectionsService,
        AnalyticsService,
        TelemetryAggregator,
        TelemetryRecordProcessor,
        TelemetryConsumer,
        KinesisTelemetryConsumer,
        {
          // Every route requires the BFF-signed internal token unless marked @Public().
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

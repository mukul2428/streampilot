import { Global, Module, type DynamicModule } from '@nestjs/common';
import { APP_GUARD, Reflector } from '@nestjs/core';
import { createInternalTokenVerifier, InternalTokenGuard } from '@streampilot/auth';
import { HealthModule, loggingModule } from '@streampilot/nest-kit';
import { AnalyticsController, AnalyticsService } from './analytics';
import { CollectionsController, CollectionsService } from './collections';
import { CATALOG_ENV, type CatalogEnv } from './env';
import { PrismaService } from './prisma.service';
import { TitlesController } from './titles/titles.controller';
import { TitlesService } from './titles/titles.service';

@Global()
@Module({})
class CoreModule {
  static forEnv(env: CatalogEnv): DynamicModule {
    return {
      module: CoreModule,
      providers: [{ provide: CATALOG_ENV, useValue: env }, PrismaService],
      exports: [CATALOG_ENV, PrismaService],
    };
  }
}

@Module({})
export class AppModule {
  /** The env is passed in (not read here) so tests can point the app at a test database. */
  static forEnv(env: CatalogEnv): DynamicModule {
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

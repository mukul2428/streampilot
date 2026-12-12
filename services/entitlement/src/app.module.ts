import { DescribeTableCommand } from '@aws-sdk/client-dynamodb';
import { type DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { Global, Module, type DynamicModule } from '@nestjs/common';
import { APP_GUARD, Reflector } from '@nestjs/core';
import { createInternalTokenVerifier, InternalTokenGuard } from '@streampilot/auth';
import { HealthModule, loggingModule } from '@streampilot/nest-kit';
import { EntitlementController } from './entitlement.controller';
import { EntitlementService } from './entitlement.service';
import { ENTITLEMENT_ENV, type EntitlementEnv } from './env';
import { createDocumentClient, EntitlementRepository } from './repository';

export const DYNAMODB = Symbol('DYNAMODB');

@Global()
@Module({})
class CoreModule {
  static forEnv(env: EntitlementEnv): DynamicModule {
    return {
      module: CoreModule,
      providers: [
        { provide: ENTITLEMENT_ENV, useValue: env },
        {
          provide: DYNAMODB,
          useFactory: () =>
            createDocumentClient({
              region: env.AWS_REGION,
              ...(env.AWS_ENDPOINT_URL ? { endpoint: env.AWS_ENDPOINT_URL } : {}),
            }),
        },
        {
          provide: EntitlementRepository,
          inject: [DYNAMODB],
          useFactory: (db: DynamoDBDocumentClient) =>
            new EntitlementRepository(db, env.ENTITLEMENT_TABLE),
        },
      ],
      exports: [ENTITLEMENT_ENV, DYNAMODB, EntitlementRepository],
    };
  }
}

@Module({})
export class AppModule {
  static forEnv(env: EntitlementEnv): DynamicModule {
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
          useFactory: (db: DynamoDBDocumentClient) => [
            {
              name: 'dynamodb',
              check: () => db.send(new DescribeTableCommand({ TableName: env.ENTITLEMENT_TABLE })),
            },
          ],
        }),
      ],
      controllers: [EntitlementController],
      providers: [
        EntitlementService,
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

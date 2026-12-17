import { ApolloDriver, type ApolloDriverConfig } from '@nestjs/apollo';
import { Global, Module, type DynamicModule, type OnApplicationShutdown } from '@nestjs/common';
import { APP_GUARD, Reflector } from '@nestjs/core';
import { GraphQLModule } from '@nestjs/graphql';
import {
  AccessTokenGuard,
  createAccessTokenVerifier,
  type AccessTokenVerifier,
} from '@streampilot/auth';
import { HealthModule, loggingModule } from '@streampilot/nest-kit';
import { type Request } from 'express';
import { type Redis } from 'ioredis';
import { createRedis, ResponseCache } from './cache';
import { CopilotStreamController } from './copilot.stream';
import { Downstream } from './downstream/clients';
import { BFF_ENV, type BffEnv } from './env';
import { HomeResolver, TitleResolver } from './graphql/catalog.resolver';
import { RequestContext } from './graphql/context';
import { formatError } from './graphql/errors';
import { complexityLimitPlugin, depthLimitRule } from './graphql/limits';
import { OpsResolver } from './graphql/ops.resolver';
import { PlaybackResolver, UserResolver } from './graphql/user.resolver';
import { WorkflowResolver } from './graphql/workflow.resolver';
import { PublishEventsConsumer } from './publish-events';
import { RateLimitGuard } from './rate-limit';
import { DOWNSTREAM, REDIS, RESPONSE_CACHE } from './tokens';

/** Seams for tests: a local key set instead of Keycloak, a test Redis. */
export interface BffOverrides {
  verifier?: AccessTokenVerifier;
  redis?: Redis;
}

class Lifecycle implements OnApplicationShutdown {
  constructor(
    private readonly downstream: Downstream,
    private readonly redis: Redis,
  ) {}

  onApplicationShutdown(): void {
    this.downstream.shutdown();
    this.redis.disconnect();
  }
}

@Global()
@Module({})
class CoreModule {
  static forEnv(env: BffEnv, downstream: Downstream, redis: Redis): DynamicModule {
    return {
      module: CoreModule,
      providers: [
        { provide: BFF_ENV, useValue: env },
        { provide: DOWNSTREAM, useValue: downstream },
        { provide: REDIS, useValue: redis },
        { provide: RESPONSE_CACHE, useValue: new ResponseCache(redis) },
        { provide: Lifecycle, useValue: new Lifecycle(downstream, redis) },
      ],
      exports: [BFF_ENV, DOWNSTREAM, REDIS, RESPONSE_CACHE],
    };
  }
}

@Module({})
export class AppModule {
  static forEnv(env: BffEnv, overrides: BffOverrides = {}): DynamicModule {
    const downstream = new Downstream({
      catalog: env.CATALOG_URL,
      entitlement: env.ENTITLEMENT_URL,
      playback: env.PLAYBACK_URL,
      ai: env.AI_URL,
      workflow: env.WORKFLOW_URL,
    });
    const redis = overrides.redis ?? createRedis(env.REDIS_URL);
    const verifier =
      overrides.verifier ??
      createAccessTokenVerifier({
        issuer: env.OIDC_ISSUER_URL,
        audience: env.OIDC_AUDIENCE,
        ...(env.OIDC_DISCOVERY_URL ? { discoveryUrl: env.OIDC_DISCOVERY_URL } : {}),
      });
    const isDev = env.NODE_ENV === 'development';

    return {
      module: AppModule,
      imports: [
        CoreModule.forEnv(env, downstream, redis),
        loggingModule({ service: env.SERVICE_NAME, level: env.LOG_LEVEL, pretty: isDev }),
        HealthModule.forChecks({
          inject: [REDIS],
          // Redis is a cache, so a Redis outage degrades latency but is not fatal; still worth reporting.
          useFactory: (client: Redis) => [{ name: 'redis', check: () => client.ping() }],
        }),
        GraphQLModule.forRoot<ApolloDriverConfig>({
          driver: ApolloDriver,
          path: '/graphql',
          // Built in memory; `pnpm generate` writes the committed schema.graphql.
          autoSchemaFile: true,
          sortSchema: true,
          graphiql: isDev,
          introspection: env.NODE_ENV !== 'production',
          context: ({ req }: { req: Request }) =>
            new RequestContext(req, { downstream, internalTokenSecret: env.INTERNAL_TOKEN_SECRET }),
          validationRules: [depthLimitRule(env.GRAPHQL_MAX_DEPTH)],
          plugins: [complexityLimitPlugin(env.GRAPHQL_MAX_COMPLEXITY)],
          formatError,
          // Nest would otherwise turn every HttpException into a generic code by status
          // (BAD_REQUEST, ...) before formatError runs, hiding codes like INVALID_CURSOR.
          autoTransformHttpErrors: false,
        }),
      ],
      controllers: [CopilotStreamController],
      providers: [
        HomeResolver,
        TitleResolver,
        UserResolver,
        PlaybackResolver,
        OpsResolver,
        WorkflowResolver,
        ...(env.BFF_EVENTS_QUEUE_URL
          ? [
              {
                provide: PublishEventsConsumer,
                inject: [RESPONSE_CACHE],
                useFactory: (cache: ResponseCache) =>
                  new PublishEventsConsumer(
                    env.BFF_EVENTS_QUEUE_URL ?? '',
                    {
                      region: env.AWS_REGION,
                      ...(env.AWS_ENDPOINT_URL ? { endpoint: env.AWS_ENDPOINT_URL } : {}),
                    },
                    cache,
                  ),
              },
            ]
          : []),
        {
          // Every operation needs a valid user access token; health checks are @Public().
          provide: APP_GUARD,
          inject: [Reflector],
          useFactory: (reflector: Reflector) => new AccessTokenGuard(reflector, verifier),
        },
        {
          // After the token check (global guards run in this order), so it knows the user.
          provide: APP_GUARD,
          useFactory: () =>
            new RateLimitGuard(redis, {
              perSec: env.RATE_LIMIT_USER_PER_SEC,
              burst: env.RATE_LIMIT_USER_BURST,
            }),
        },
      ],
    };
  }
}

import {
  Controller,
  Get,
  HttpCode,
  Inject,
  Module,
  Optional,
  ServiceUnavailableException,
  type DynamicModule,
  type FactoryProvider,
  type ModuleMetadata,
} from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { Public } from '@streampilot/auth';

/** One readiness probe: resolves when the dependency is usable, throws otherwise. */
export interface HealthCheck {
  name: string;
  check: () => Promise<unknown>;
}

export const HEALTH_CHECKS = Symbol('HEALTH_CHECKS');

export interface ReadinessReport {
  status: 'ok' | 'error';
  checks: Record<string, { status: 'up' | 'down'; error?: string }>;
}

const CHECK_TIMEOUT_MS = 2_000;

async function runCheck(
  check: HealthCheck,
): Promise<[string, { status: 'up' | 'down'; error?: string }]> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      reject(new Error(`timed out after ${CHECK_TIMEOUT_MS}ms`));
    }, CHECK_TIMEOUT_MS);
  });
  try {
    await Promise.race([check.check(), timeout]);
    return [check.name, { status: 'up' }];
  } catch (error) {
    return [
      check.name,
      { status: 'down', error: error instanceof Error ? error.message : 'failed' },
    ];
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Liveness says the process runs (restart it if not); readiness says its
 * dependencies answer (send it traffic only then). Load balancers and ECS use both.
 */
@ApiTags('health')
@Public()
@Controller('health')
export class HealthController {
  constructor(@Optional() @Inject(HEALTH_CHECKS) private readonly checks: HealthCheck[] = []) {}

  @Get('live')
  @HttpCode(200)
  live(): { status: 'ok' } {
    return { status: 'ok' };
  }

  @Get('ready')
  async ready(): Promise<ReadinessReport> {
    const results = await Promise.all(this.checks.map(runCheck));
    const report: ReadinessReport = {
      status: results.every(([, result]) => result.status === 'up') ? 'ok' : 'error',
      checks: Object.fromEntries(results),
    };
    if (report.status === 'error') {
      throw new ServiceUnavailableException(report);
    }
    return report;
  }
}

@Module({})
export class HealthModule {
  /** Liveness only: for services with no dependencies worth probing. */
  static withoutChecks(): DynamicModule {
    return { module: HealthModule, controllers: [HealthController] };
  }

  /**
   * Register readiness checks. The factory may inject the service's own providers
   * (a Prisma client, a DynamoDB client) from the modules listed in `imports`.
   */
  static forChecks(
    options: Omit<FactoryProvider<HealthCheck[]>, 'provide'> & Pick<ModuleMetadata, 'imports'>,
  ): DynamicModule {
    const { imports, ...factory } = options;
    return {
      module: HealthModule,
      imports: imports ?? [],
      controllers: [HealthController],
      providers: [{ ...factory, provide: HEALTH_CHECKS }],
    };
  }
}

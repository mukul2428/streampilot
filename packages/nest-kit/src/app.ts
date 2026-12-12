import { randomUUID } from 'node:crypto';
import { type IncomingMessage } from 'node:http';
import { ValidationPipe, type DynamicModule, type INestApplication } from '@nestjs/common';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import { createLogger } from '@streampilot/logger';
import helmet from 'helmet';
import { Logger as PinoNestLogger, LoggerModule } from 'nestjs-pino';
import { AllExceptionsFilter } from './errors';

export interface LoggingOptions {
  service: string;
  level?: string;
  pretty?: boolean;
}

const REQUEST_ID_HEADER = 'x-request-id';

/**
 * Request logging for a Nest app: one JSON line per request, with the request id
 * (taken from `x-request-id` or generated) and the trace ids from @streampilot/logger.
 */
export function loggingModule(options: LoggingOptions): DynamicModule {
  const logger = createLogger({
    service: options.service,
    level: options.level ?? 'info',
    pretty: options.pretty ?? false,
  });
  return LoggerModule.forRoot({
    pinoHttp: {
      logger,
      genReqId: (req: IncomingMessage) => {
        const header = req.headers[REQUEST_ID_HEADER];
        return typeof header === 'string' && header !== '' ? header : randomUUID();
      },
      // Health probes every few seconds would drown the useful lines.
      autoLogging: { ignore: (req: IncomingMessage) => req.url?.startsWith('/health') ?? false },
      customProps: (req: IncomingMessage) => ({ requestId: req.id }),
      serializers: {
        req: (req: { id: unknown; method: string; url: string }) => ({
          id: req.id,
          method: req.method,
          url: req.url,
        }),
        res: (res: { statusCode: number }) => ({ statusCode: res.statusCode }),
      },
    },
  });
}

export interface ConfigureAppOptions {
  /** Title and description on the OpenAPI page at /docs. */
  title: string;
  description: string;
  version?: string;
  /** Browser origins allowed by CORS. Internal services leave this empty. */
  corsOrigins?: string[];
  /** Serve OpenAPI docs at /docs (default true). */
  docs?: boolean;
  /** Relax the Content-Security-Policy so a browser IDE page (GraphiQL) can load. */
  allowInlineScripts?: boolean;
}

/**
 * Everything a service needs between NestFactory.create and listen(). Shared by
 * main.ts and the tests, so the tests exercise the same pipes and filters.
 */
export function configureApp(app: INestApplication, options: ConfigureAppOptions): void {
  app.useLogger(app.get(PinoNestLogger));
  app.use(helmet(options.allowInlineScripts === true ? { contentSecurityPolicy: false } : {}));
  if (options.corsOrigins !== undefined && options.corsOrigins.length > 0) {
    app.enableCors({ origin: options.corsOrigins, credentials: true });
  }
  app.useGlobalPipes(
    new ValidationPipe({
      // Drop unknown fields and reject requests that send them: no mass assignment.
      whitelist: true,
      forbidNonWhitelisted: true,
      transform: true,
    }),
  );
  app.useGlobalFilters(new AllExceptionsFilter());
  app.enableShutdownHooks();

  if (options.docs ?? true) {
    const config = new DocumentBuilder()
      .setTitle(options.title)
      .setDescription(options.description)
      .setVersion(options.version ?? '1.0')
      .addApiKey({ type: 'apiKey', in: 'header', name: 'x-internal-token' }, 'internal-token')
      .addSecurityRequirements('internal-token')
      .build();
    SwaggerModule.setup('docs', app, () => SwaggerModule.createDocument(app, config), {
      jsonDocumentUrl: 'docs/openapi.json',
    });
  }
}

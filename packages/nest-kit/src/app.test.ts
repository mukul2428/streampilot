import 'reflect-metadata';
import {
  Body,
  Controller,
  Get,
  HttpStatus,
  Module,
  Post,
  type INestApplication,
} from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { CircuitOpenError, HttpError, TimeoutError } from '@streampilot/resilience';
import { IsInt, IsString, Min } from 'class-validator';
import request from 'supertest';
import { configureApp, loggingModule } from './app';
import { DomainError, toErrorBody } from './errors';
import { HealthModule } from './health';

class CreateThingDto {
  @IsString()
  name: string;

  @IsInt()
  @Min(1)
  count: number;
}

@Controller('things')
class ThingsController {
  @Post()
  create(@Body() dto: CreateThingDto): CreateThingDto {
    return dto;
  }

  @Get('limit')
  limit(): never {
    throw new DomainError('CONCURRENCY_LIMIT_REACHED', 'Too many streams', HttpStatus.CONFLICT, {
      max: 2,
    });
  }

  @Get('downstream-404')
  downstream404(): never {
    throw new HttpError(404, 'http://catalog/titles/x', {
      statusCode: 404,
      code: 'TITLE_NOT_FOUND',
      message: 'No such title',
    });
  }

  @Get('downstream-500')
  downstream500(): never {
    throw new HttpError(500, 'http://catalog/titles/x', 'stack trace with secrets');
  }

  @Get('breaker-open')
  breakerOpen(): never {
    throw new CircuitOpenError('catalog');
  }

  @Get('crash')
  crash(): never {
    throw new Error('database password is hunter2');
  }
}

let dependencyUp = true;

@Module({
  imports: [
    loggingModule({ service: 'test', level: 'silent' }),
    HealthModule.forChecks({
      useFactory: () => [
        {
          name: 'database',
          check: () =>
            dependencyUp ? Promise.resolve() : Promise.reject(new Error('connection refused')),
        },
      ],
    }),
  ],
  controllers: [ThingsController],
})
class TestAppModule {}

describe('configureApp', () => {
  let app: INestApplication;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [TestAppModule] }).compile();
    app = moduleRef.createNestApplication();
    configureApp(app, {
      title: 'Test',
      description: 'Test service',
      corsOrigins: ['http://localhost:3000'],
    });
    await app.init();
  });

  afterAll(async () => {
    await app.close();
  });

  it('reports liveness and readiness', async () => {
    await request(app.getHttpServer()).get('/health/live').expect(200, { status: 'ok' });
    dependencyUp = true;
    await request(app.getHttpServer())
      .get('/health/ready')
      .expect(200, { status: 'ok', checks: { database: { status: 'up' } } });
  });

  it('returns 503 with the failing check when a dependency is down', async () => {
    dependencyUp = false;
    const response = await request(app.getHttpServer()).get('/health/ready').expect(503);
    expect(response.body).toMatchObject({
      code: 'INTERNAL',
      statusCode: 503,
    });
    dependencyUp = true;
  });

  it('validates bodies and rejects unknown fields', async () => {
    await request(app.getHttpServer())
      .post('/things')
      .send({ name: 'a', count: 2 })
      .expect(201, { name: 'a', count: 2 });

    const response = await request(app.getHttpServer())
      .post('/things')
      .send({ name: 'a', count: 0, isAdmin: true })
      .expect(400);
    expect(response.body).toMatchObject({ code: 'BAD_REQUEST', message: 'Validation failed' });
    expect(response.body.details).toEqual(
      expect.arrayContaining([
        'property isAdmin should not exist',
        'count must not be less than 1',
      ]),
    );
  });

  it('keeps domain error codes and details', async () => {
    await request(app.getHttpServer())
      .get('/things/limit')
      .expect(409, {
        statusCode: 409,
        code: 'CONCURRENCY_LIMIT_REACHED',
        message: 'Too many streams',
        details: { max: 2 },
      });
  });

  it('passes a downstream 4xx through and hides a downstream 5xx', async () => {
    await request(app.getHttpServer())
      .get('/things/downstream-404')
      .expect(404, { statusCode: 404, code: 'TITLE_NOT_FOUND', message: 'No such title' });

    const response = await request(app.getHttpServer()).get('/things/downstream-500').expect(502);
    expect(JSON.stringify(response.body)).not.toContain('secrets');
  });

  it('maps an open breaker to 503 and hides unexpected errors', async () => {
    await request(app.getHttpServer())
      .get('/things/breaker-open')
      .expect(503)
      .expect((res) => {
        expect(res.body.code).toBe('DEPENDENCY_UNAVAILABLE');
      });

    const response = await request(app.getHttpServer()).get('/things/crash').expect(500);
    expect(response.body).toEqual({
      statusCode: 500,
      code: 'INTERNAL',
      message: 'Internal server error',
    });
  });

  it('sets security headers and CORS for allowed origins only', async () => {
    const allowed = await request(app.getHttpServer())
      .get('/health/live')
      .set('origin', 'http://localhost:3000');
    expect(allowed.headers['access-control-allow-origin']).toBe('http://localhost:3000');
    expect(allowed.headers['x-content-type-options']).toBe('nosniff');

    const denied = await request(app.getHttpServer())
      .get('/health/live')
      .set('origin', 'http://evil.example');
    expect(denied.headers['access-control-allow-origin']).toBeUndefined();
  });

  it('serves the OpenAPI document', async () => {
    const response = await request(app.getHttpServer()).get('/docs/openapi.json').expect(200);
    expect(response.body.info.title).toBe('Test');
    expect(Object.keys(response.body.paths)).toEqual(
      expect.arrayContaining(['/health/live', '/things']),
    );
  });
});

describe('toErrorBody', () => {
  it('maps timeouts and a 4xx without a body code', () => {
    expect(toErrorBody(new TimeoutError('http://x', 100)).code).toBe('DEPENDENCY_UNAVAILABLE');
    expect(toErrorBody(new HttpError(403, 'http://x', 'nope'))).toEqual({
      statusCode: 403,
      code: 'FORBIDDEN',
      message: 'Downstream request failed with 403',
    });
  });
});

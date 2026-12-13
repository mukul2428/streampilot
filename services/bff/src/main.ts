import './instrument';
import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import { loadEnv } from '@streampilot/config';
import { configureApp } from '@streampilot/nest-kit';
import { AppModule } from './app.module';
import { bffEnvSchema } from './env';

async function bootstrap(): Promise<void> {
  const env = loadEnv(bffEnvSchema);
  const app = await NestFactory.create(AppModule.forEnv(env), { bufferLogs: true });
  configureApp(app, {
    title: 'StreamPilot BFF',
    description: 'GraphQL at /graphql. This page lists only the REST health endpoints.',
    corsOrigins: env.CORS_ORIGINS,
    // GraphiQL (development only) needs inline scripts.
    allowInlineScripts: env.NODE_ENV === 'development',
  });
  await app.listen(env.PORT);
}

void bootstrap();

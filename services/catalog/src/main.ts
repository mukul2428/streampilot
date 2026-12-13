import './instrument';
import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import { loadEnv } from '@streampilot/config';
import { configureApp } from '@streampilot/nest-kit';
import { AppModule } from './app.module';
import { catalogEnvSchema } from './env';

async function bootstrap(): Promise<void> {
  // Fail fast on bad config, before opening any connection.
  const env = loadEnv(catalogEnvSchema);
  const app = await NestFactory.create(AppModule.forEnv(env), { bufferLogs: true });
  configureApp(app, {
    title: 'StreamPilot catalog service',
    description: 'Titles, series and episodes, home-page collections, and keyword search.',
  });
  await app.listen(env.PORT);
}

void bootstrap();

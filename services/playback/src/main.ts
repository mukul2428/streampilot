import './instrument';
import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import { loadEnv } from '@streampilot/config';
import { configureApp } from '@streampilot/nest-kit';
import { AppModule } from './app.module';
import { playbackEnvSchema } from './env';

async function bootstrap(): Promise<void> {
  const env = loadEnv(playbackEnvSchema);
  const app = await NestFactory.create(AppModule.forEnv(env), { bufferLogs: true });
  configureApp(app, {
    title: 'StreamPilot playback service',
    description:
      'Starts streams, signs manifest URLs, tracks watch progress, and publishes playback telemetry.',
  });
  await app.listen(env.PORT);
}

void bootstrap();

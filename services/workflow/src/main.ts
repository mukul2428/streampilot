import './instrument';
import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import { loadEnv } from '@streampilot/config';
import { configureApp } from '@streampilot/nest-kit';
import { AppModule } from './app.module';
import { workflowEnvSchema } from './env';

async function bootstrap(): Promise<void> {
  const env = loadEnv(workflowEnvSchema);
  const app = await NestFactory.create(AppModule.forEnv(env), { bufferLogs: true });
  configureApp(app, {
    title: 'StreamPilot workflow service',
    description:
      'Runs content approval on Camunda 8: uploads, AI enrichment and moderation, the review queue.',
  });
  await app.listen(env.PORT);
}

void bootstrap();

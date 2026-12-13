import './instrument';
import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import { loadEnv } from '@streampilot/config';
import { configureApp } from '@streampilot/nest-kit';
import { AppModule } from './app.module';
import { entitlementEnvSchema } from './env';

async function bootstrap(): Promise<void> {
  const env = loadEnv(entitlementEnvSchema);
  const app = await NestFactory.create(AppModule.forEnv(env), { bufferLogs: true });
  configureApp(app, {
    title: 'StreamPilot entitlement service',
    description: 'Plans, title grants, registered devices and concurrent-stream limits.',
  });
  await app.listen(env.PORT);
}

void bootstrap();

import { z } from 'zod';
import {
  awsEnvSchema,
  baseServiceEnvSchema,
  commaSeparatedList,
  EnvValidationError,
  loadEnv,
} from './env';

describe('loadEnv', () => {
  const schema = baseServiceEnvSchema.extend({
    DATABASE_URL: z.url(),
    CORS_ORIGINS: commaSeparatedList.default([]),
  });

  it('parses, coerces and applies defaults', () => {
    const env = loadEnv(schema, {
      SERVICE_NAME: 'catalog',
      PORT: '4001',
      DATABASE_URL: 'postgresql://u:p@localhost:5432/catalog',
      CORS_ORIGINS: 'http://localhost:3000, http://localhost:3001,,',
    });

    expect(env.PORT).toBe(4001);
    expect(env.NODE_ENV).toBe('development');
    expect(env.LOG_LEVEL).toBe('info');
    expect(env.CORS_ORIGINS).toEqual(['http://localhost:3000', 'http://localhost:3001']);
  });

  it('lists every invalid variable in one error', () => {
    expect.assertions(3);
    try {
      loadEnv(schema, { SERVICE_NAME: '', PORT: 'abc', DATABASE_URL: 'not-a-url' });
    } catch (error) {
      expect(error).toBeInstanceOf(EnvValidationError);
      const { issues } = error as EnvValidationError;
      expect(issues.map((issue) => issue.split(':')[0])).toEqual([
        'SERVICE_NAME',
        'PORT',
        'DATABASE_URL',
      ]);
      expect((error as Error).message).toContain('Invalid environment configuration');
    }
  });

  it('never echoes the rejected value in the error message', () => {
    const secretSchema = z.object({ API_KEY: z.string().min(40) });
    expect(() => loadEnv(secretSchema, { API_KEY: 'sk-super-secret' })).toThrow(EnvValidationError);
    try {
      loadEnv(secretSchema, { API_KEY: 'sk-super-secret' });
    } catch (error) {
      expect((error as Error).message).not.toContain('sk-super-secret');
    }
  });

  it('defaults the AWS region and accepts a LocalStack endpoint', () => {
    const env = loadEnv(awsEnvSchema, { AWS_ENDPOINT_URL: 'http://localhost:4566' });
    expect(env).toEqual({ AWS_REGION: 'us-east-1', AWS_ENDPOINT_URL: 'http://localhost:4566' });
  });

  it('reads process.env by default', () => {
    process.env.SP_TEST_FLAG = 'on';
    expect(loadEnv(z.object({ SP_TEST_FLAG: z.literal('on') })).SP_TEST_FLAG).toBe('on');
    delete process.env.SP_TEST_FLAG;
  });
});

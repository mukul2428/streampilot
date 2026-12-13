// Unit tests for the framework-free logic in src/lib (SSE parsing, chat state, roles, tokens).
import nextJest from 'next/jest.js';

const createJestConfig = nextJest({ dir: './' });

export default createJestConfig({
  testEnvironment: 'node',
  testMatch: ['<rootDir>/src/**/*.test.ts'],
  collectCoverageFrom: ['src/lib/{sse,chat,roles,tokens,utils,format}.ts'],
});

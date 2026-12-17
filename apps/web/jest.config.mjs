// Unit tests for the framework-free logic in src/lib (tokens, errors, devices, playback).
import nextJest from 'next/jest.js';

const createJestConfig = nextJest({ dir: './' });

export default createJestConfig({
  testEnvironment: 'node',
  testMatch: ['<rootDir>/src/**/*.test.ts'],
  // The framework-free modules; pages, actions and session code run in the end-to-end check.
  collectCoverageFrom: ['src/lib/{tokens,errors,device,device-server,playback,utils,tv-focus}.ts'],
});

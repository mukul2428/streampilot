module.exports = {
  ...require('@streampilot/config/jest'),
  // Synthesizing a stack bundles nothing but still takes a few seconds per test file.
  testTimeout: 60_000,
};

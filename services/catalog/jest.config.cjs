// Integration tests start a real Postgres in Docker (Testcontainers), so allow time for it.
module.exports = {
  ...require('@streampilot/config/jest'),
  testTimeout: 60_000,
  // The generated Prisma client imports './enums.js'; map it back to the .ts source.
  moduleNameMapper: { '^(\\.{1,2}/.*)\\.js$': '$1' },
};

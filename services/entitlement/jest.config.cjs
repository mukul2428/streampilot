// Integration tests start LocalStack (DynamoDB) in Docker via Testcontainers.
module.exports = { ...require('@streampilot/config/jest'), testTimeout: 60_000 };

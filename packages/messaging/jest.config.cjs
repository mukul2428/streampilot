// Integration tests start a LocalStack container (EventBridge + SQS).
module.exports = { ...require('@streampilot/config/jest'), testTimeout: 120_000 };

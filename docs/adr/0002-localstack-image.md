# ADR 0002: Which LocalStack image to run locally

- Status: accepted
- Date: 2026-12-12

## Context

The spec uses LocalStack for S3, SQS, SNS, EventBridge, DynamoDB, Lambda and Kinesis locally.
Since March 2026 (release 2026.03.0), every current LocalStack image requires an auth token,
including in CI. A free plan exists for non-commercial use, but it needs an account.
The last image that starts without a token is `localstack/localstack:4.14`.

## Decision

- Default to `localstack/localstack:4.14`, so `pnpm infra:up` works for anyone who clones the repo.
- Make the image configurable: set `LOCALSTACK_IMAGE=localstack/localstack:2026.11` and
  `LOCALSTACK_AUTH_TOKEN` in `docker/.env` to use a current release.
- Integration tests use only basic APIs (S3, SQS, SNS, EventBridge, DynamoDB, Kinesis), which 4.14 covers.

## Consequences

- 4.14 receives no fixes. If a needed feature or fix is missing, switch to the token-based image.
- Considered and rejected: per-service emulators (MinIO, ElasticMQ, DynamoDB Local). There is no
  equivalent for EventBridge rules or Lambda, and AWS parity matters more here.

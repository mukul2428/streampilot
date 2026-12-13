#!/bin/bash
# Creates StreamPilot's AWS resources in LocalStack when it starts. The same
# resources are defined in the CDK app for AWS (Phase 6); keep the two in step.
set -euo pipefail

REGION="${AWS_DEFAULT_REGION:-us-east-1}"
ACCOUNT=000000000000
BUS=streampilot
aws() { awslocal --region "$REGION" "$@"; }
queue_arn() { echo "arn:aws:sqs:${REGION}:${ACCOUNT}:$1"; }
topic_arn() { echo "arn:aws:sns:${REGION}:${ACCOUNT}:$1"; }

echo "[bootstrap] S3 buckets"
aws s3 mb s3://streampilot-uploads
aws s3 mb s3://streampilot-media
# The ops app uploads straight to S3 with a pre-signed PUT, so the browser needs CORS.
aws s3api put-bucket-cors --bucket streampilot-uploads --cors-configuration '{
  "CORSRules": [{
    "AllowedOrigins": ["http://localhost:3001"],
    "AllowedMethods": ["PUT"],
    "AllowedHeaders": ["*"],
    "ExposeHeaders": ["ETag"],
    "MaxAgeSeconds": 3000
  }]
}'

echo "[bootstrap] SQS queues, each with a dead-letter queue"
# name:visibilityTimeoutSeconds
for spec in ai-jobs:300 workflow-events:60 bff-events:30; do
  name="${spec%%:*}"
  visibility="${spec##*:}"
  aws sqs create-queue --queue-name "${name}-dlq" \
    --attributes MessageRetentionPeriod=1209600 > /dev/null
  aws sqs create-queue --queue-name "$name" --attributes "{
    \"VisibilityTimeout\": \"${visibility}\",
    \"RedrivePolicy\": \"{\\\"deadLetterTargetArn\\\":\\\"$(queue_arn "${name}-dlq")\\\",\\\"maxReceiveCount\\\":\\\"5\\\"}\"
  }" > /dev/null
  echo "  ${name} (+ ${name}-dlq)"
done

echo "[bootstrap] SNS topics"
aws sns create-topic --name streampilot-notifications > /dev/null
aws sns create-topic --name streampilot-alerts > /dev/null

echo "[bootstrap] EventBridge bus and routing rules"
aws events create-event-bus --name "$BUS" > /dev/null

# route <rule> <target-arn> <detail-type>...  (detail-type is "<EventType>.v<version>")
route() {
  local rule="$1" target="$2"
  shift 2
  local types
  types=$(printf '"%s",' "$@")
  aws events put-rule --event-bus-name "$BUS" --name "$rule" \
    --event-pattern "{\"source\":[{\"prefix\":\"streampilot.\"}],\"detail-type\":[${types%,}]}" > /dev/null
  aws events put-targets --event-bus-name "$BUS" --rule "$rule" \
    --targets "Id=1,Arn=${target}" > /dev/null
  echo "  ${rule}: $* -> ${target##*:}"
}

route to-workflow  "$(queue_arn workflow-events)" TitleUploaded.v1 TitleEnriched.v1 TitleModerated.v1
route to-ai-jobs   "$(queue_arn ai-jobs)" TitleEnrichmentRequested.v1 TitleModerationRequested.v1 TitlePublished.v1
route to-bff       "$(queue_arn bff-events)" TitlePublished.v1
route notify-publish "$(topic_arn streampilot-notifications)" TitlePublished.v1
route alert-playback "$(topic_arn streampilot-alerts)" PlaybackError.v1

echo "[bootstrap] DynamoDB single table (entitlements, devices, sessions)"
aws dynamodb create-table --table-name streampilot-entitlements \
  --billing-mode PAY_PER_REQUEST \
  --attribute-definitions \
    AttributeName=PK,AttributeType=S AttributeName=SK,AttributeType=S \
    AttributeName=GSI1PK,AttributeType=S AttributeName=GSI1SK,AttributeType=S \
  --key-schema AttributeName=PK,KeyType=HASH AttributeName=SK,KeyType=RANGE \
  --global-secondary-indexes '[{
    "IndexName": "GSI1",
    "KeySchema": [{"AttributeName": "GSI1PK", "KeyType": "HASH"}, {"AttributeName": "GSI1SK", "KeyType": "RANGE"}],
    "Projection": {"ProjectionType": "ALL"}
  }]' > /dev/null
# Playback sessions expire on their own via the `ttl` attribute.
aws dynamodb update-time-to-live --table-name streampilot-entitlements \
  --time-to-live-specification Enabled=true,AttributeName=ttl > /dev/null

echo "[bootstrap] DynamoDB table for playback (watch progress: USER#<id> / PROGRESS#<titleId>)"
aws dynamodb create-table --table-name streampilot-playback \
  --billing-mode PAY_PER_REQUEST \
  --attribute-definitions AttributeName=PK,AttributeType=S AttributeName=SK,AttributeType=S \
  --key-schema AttributeName=PK,KeyType=HASH AttributeName=SK,KeyType=RANGE > /dev/null

echo "[bootstrap] Kinesis stream (AWS counterpart of the Kafka telemetry topic)"
aws kinesis create-stream --stream-name playback-events --shard-count 1

# Lambdas deploy only once built; dev-up runs the same script again after `pnpm build`.
/opt/streampilot/scripts/deploy-lambdas.sh

echo "[bootstrap] done"

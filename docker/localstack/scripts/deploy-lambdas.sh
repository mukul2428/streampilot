#!/bin/bash
# Deploys the Lambda functions to LocalStack and connects their triggers. Runs inside the
# LocalStack container: on start (from ready.d, when the bundles exist) and from dev-up after
# `pnpm build` produces lambdas/*/dist/*.zip. Safe to re-run: it updates code in place.
set -euo pipefail

REGION="${AWS_DEFAULT_REGION:-us-east-1}"
ACCOUNT=000000000000
LAMBDAS=/opt/streampilot/lambdas
aws() { awslocal --region "$REGION" "$@"; }

# LocalStack does not enforce IAM; the role only has to look like one.
ROLE="arn:aws:iam::${ACCOUNT}:role/streampilot-lambda"

deploy() {
  local name="$1" zip="$2" env="$3"
  if aws lambda get-function --function-name "$name" > /dev/null 2>&1; then
    aws lambda update-function-code --function-name "$name" --zip-file "fileb://${zip}" > /dev/null
    aws lambda wait function-updated-v2 --function-name "$name"
  else
    aws lambda create-function --function-name "$name" --runtime nodejs22.x \
      --handler index.handler --role "$ROLE" --timeout 30 --memory-size 256 \
      --environment "Variables={${env}}" --zip-file "fileb://${zip}" > /dev/null
    aws lambda wait function-active-v2 --function-name "$name"
  fi
  echo "  ${name} deployed"
}

zip="${LAMBDAS}/on-upload/dist/on-upload.zip"
if [ ! -f "$zip" ]; then
  echo "[lambdas] ${zip} not built yet; run pnpm build (dev-up deploys it afterwards)"
  exit 0
fi

echo "[lambdas] on-upload: S3 streampilot-uploads/uploads/* -> TitleUploaded.v1"
deploy streampilot-on-upload "$zip" "EVENT_BUS_NAME=streampilot"
aws lambda add-permission --function-name streampilot-on-upload --statement-id s3-invoke \
  --action lambda:InvokeFunction --principal s3.amazonaws.com \
  --source-arn arn:aws:s3:::streampilot-uploads > /dev/null 2>&1 || true
aws s3api put-bucket-notification-configuration --bucket streampilot-uploads \
  --notification-configuration "{
    \"LambdaFunctionConfigurations\": [{
      \"Id\": \"on-upload\",
      \"LambdaFunctionArn\": \"arn:aws:lambda:${REGION}:${ACCOUNT}:function:streampilot-on-upload\",
      \"Events\": [\"s3:ObjectCreated:*\"],
      \"Filter\": {\"Key\": {\"FilterRules\": [{\"Name\": \"prefix\", \"Value\": \"uploads/\"}]}}
    }]
  }"

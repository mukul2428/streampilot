#!/bin/bash
# Runs the one-off migrate task (docker/migrate) on AWS and fails when it fails.
# Called by the deploy workflow after `cdk deploy StreamPilot-Migrate`, before the services
# roll out. Needs AWS credentials (the deploy role) and AWS_REGION.
set -euo pipefail

stack=StreamPilot-Migrate
output() {
  aws cloudformation describe-stacks --stack-name "$stack" \
    --query "Stacks[0].Outputs[?OutputKey=='$1'].OutputValue" --output text
}
cluster=$(output ClusterName)
task_definition=$(output TaskDefinitionArn)
subnets=$(output SubnetIds)
security_group=$(output SecurityGroupId)

task=$(aws ecs run-task --cluster "$cluster" --task-definition "$task_definition" \
  --launch-type FARGATE \
  --network-configuration "awsvpcConfiguration={subnets=[$subnets],securityGroups=[$security_group],assignPublicIp=DISABLED}" \
  --query 'tasks[0].taskArn' --output text)
echo "migrate task started: $task"

aws ecs wait tasks-stopped --cluster "$cluster" --tasks "$task"
exit_code=$(aws ecs describe-tasks --cluster "$cluster" --tasks "$task" \
  --query 'tasks[0].containers[0].exitCode' --output text)

echo "--- migrate log"
aws logs get-log-events --log-group-name /streampilot/migrate \
  --log-stream-name "migrate/migrate/${task##*/}" \
  --query 'events[].message' --output text | tr '\t' '\n' || true

if [ "$exit_code" != "0" ]; then
  echo "migrate task failed (exit code $exit_code)"
  exit 1
fi
echo "migrations applied"

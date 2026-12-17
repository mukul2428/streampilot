# Deploying StreamPilot to AWS

The AWS version of StreamPilot is a CDK app in [`infra/`](../infra). CI tests it and runs
`cdk synth` on every change, but nothing creates AWS resources until someone runs the **Deploy**
workflow by hand. This page covers:

- setting up an account;
- what a release does;
- what it costs;
- how to remove everything again.

The design and its trade-offs are in [ADR 0011](adr/0011-aws-deployment-with-cdk.md).

> Running the platform costs about **$220 a month** (about $7 a day). Tear it down with
> `cdk destroy` when you are done ([below](#tear-down)).

## Check it locally (no AWS account)

```bash
pnpm build                                    # includes the on-upload Lambda bundle
pnpm --filter @streampilot/infra test         # assertion tests on every stack
pnpm --filter @streampilot/infra synth        # CloudFormation templates in infra/cdk.out
```

## What gets created

| Stack                     | Main resources                                                                  |
| ------------------------- | ------------------------------------------------------------------------------- |
| StreamPilot-Registry      | ECR repositories `streampilot/<image>`                                          |
| StreamPilot-Network       | VPC (2 AZs, 1 NAT gateway), gateway endpoints, shared security group            |
| StreamPilot-Data          | RDS Postgres 16, DynamoDB ×2, Valkey, S3 ×2, Secrets Manager, EFS               |
| StreamPilot-Events        | EventBridge bus + 5 rules, SQS ×3 (+ DLQs), SNS ×2, Kinesis                     |
| StreamPilot-Auth          | Cognito user pool, groups, app clients, hosted domain                           |
| StreamPilot-Migrate       | Jobs cluster and the migrate task definition                                    |
| StreamPilot-Compute       | ECS cluster, 11 services, 2 ALBs + WAF, API Gateway, Lambda + canary, guardrail |
| StreamPilot-Observability | Dashboard, alarms, monthly budget                                               |
| StreamPilot-Pipeline      | GitHub OIDC provider and the `streampilot-github-deploy` role                   |

## One-time setup

You need:

- an AWS account with the AWS CLI configured as an administrator, for these steps only;
- a domain you can add DNS records to;
- the repository on GitHub.

Region `us-east-1` is assumed below.

1. **Bootstrap CDK** in the account and region:

   ```bash
   cd infra && pnpm exec cdk bootstrap aws://<account-id>/us-east-1
   ```

2. **Request a certificate** for the two app host names, and validate it through DNS:

   ```bash
   aws acm request-certificate --domain-name app.<domain> \
     --subject-alternative-names ops.<domain> --validation-method DNS
   ```

   Cognito accepts only HTTPS callback URLs, so the apps need a domain and a certificate.

3. **Check Bedrock access** to Amazon Nova Pro, Nova Lite and Titan Text Embeddings V2 (Bedrock
   console → Model access). The model ids are in `infra/cdk.json`.

4. **Deploy the registry and the deploy role** (the workflow cannot create its own role):

   ```bash
   pnpm exec cdk deploy StreamPilot-Registry StreamPilot-Pipeline \
     -c domainName=<domain> -c certificateArn=<certificate-arn>
   ```

   If the account already has a GitHub OIDC provider, add
   `-c githubOidcProviderArn=<its arn>`. Note the `DeployRoleArn` output.

5. **Create the `production` environment** on GitHub (Settings → Environments). Add a required
   reviewer, then these variables:

   | Variable              | Value                                        |
   | --------------------- | -------------------------------------------- |
   | `AWS_REGION`          | `us-east-1`                                  |
   | `AWS_DEPLOY_ROLE_ARN` | the `DeployRoleArn` output                   |
   | `DOMAIN_NAME`         | your domain (the apps use `app.` and `ops.`) |
   | `CERTIFICATE_ARN`     | the certificate from step 2                  |
   | `ALERT_EMAIL`         | optional: where alarms and budget alerts go  |
   | `OIDC_PROVIDER_ARN`   | optional: an existing GitHub OIDC provider   |

6. **Run the Deploy workflow** (Actions → Deploy → Run workflow). The first run creates
   everything. It takes about 40 minutes, most of it RDS and the first ECS rollouts.

7. **Point DNS at the load balancer.** Create CNAME records `app.<domain>` and `ops.<domain>`
   with the `PublicAlbDns` output of StreamPilot-Compute as the value.

8. **Create users.** Sign-up is by invitation only:

   ```bash
   POOL=$(aws cloudformation describe-stacks --stack-name StreamPilot-Auth \
     --query "Stacks[0].Outputs[?OutputKey=='UserPoolId'].OutputValue" --output text)
   aws cognito-idp admin-create-user --user-pool-id "$POOL" --username editor \
     --user-attributes Name=email,Value=editor@<domain> Name=email_verified,Value=true \
     --message-action SUPPRESS
   aws cognito-idp admin-set-user-password --user-pool-id "$POOL" --username editor \
     --password '<a long password>' --permanent
   aws cognito-idp admin-add-user-to-group --user-pool-id "$POOL" --username editor \
     --group-name editor   # viewer, editor or admin
   ```

## What a release does

The Deploy workflow ([`.github/workflows/deploy.yml`](../.github/workflows/deploy.yml)) runs
these steps:

1. **Images.** It builds the ten ARM64 images on GitHub's ARM runners and pushes them to ECR,
   tagged with the commit SHA. Images already pushed for that SHA are skipped.
2. **Migrations.** It deploys `StreamPilot-Migrate` with the new tag, then runs the task
   (`scripts/run-migrations.sh`):
   - service roles and databases, created by the same script as the local Postgres;
   - then `prisma migrate deploy`.

   The workflow stops here if the task fails.

3. **Deploy.** It runs `cdk deploy --all`.
   - **BFF:** ECS blue/green. The new tasks take test traffic on port 8080 of the internal ALB,
     and a Lambda hook smoke-tests them. Production traffic then moves over. The old tasks stay
     for a 5-minute bake, and a 5xx alarm rolls everything back.
   - **on-upload Lambda:** a CodeDeploy canary, 10% of invocations for 5 minutes. It rolls
     back on errors.
   - **Other services:** rolling, with the ECS circuit breaker.
4. **Smoke tests.** `scripts/smoke-test.sh` checks web, ops, the BFF's readiness and a GraphQL
   query through API Gateway.
5. **Rollback.** If step 3 or 4 fails, the workflow redeploys the images that were running
   before.

   Migrations are forward-only and must keep working with the previous release (expand now,
   contract in a later release), so a rollback never undoes them.

## Cost estimate

These are list prices for us-east-1 in December 2026, for a month of 730 hours with light
demo traffic. Check the [AWS Pricing Calculator](https://calculator.aws/) before relying on
them.

| Item                                                                             | Size                                  | $/month |
| -------------------------------------------------------------------------------- | ------------------------------------- | ------: |
| Fargate on-demand: BFF, web, ops (0.5 vCPU / 1 GB each), Camunda (1 vCPU / 2 GB) | 2.5 vCPU, 5 GB, ARM                   |      72 |
| Fargate Spot: 6 services at 0.25 vCPU / 0.5 GB, AI at 0.5 vCPU / 1 GB            | 2 vCPU, 4 GB, ARM                     |      18 |
| Application Load Balancers                                                       | 2 (public, internal)                  |      35 |
| NAT gateway                                                                      | 1, plus data processed                |      33 |
| Public IPv4 addresses                                                            | 3 (ALB ×2, NAT)                       |      11 |
| RDS Postgres                                                                     | db.t4g.micro, 20 GB gp3, single-AZ    |      14 |
| ElastiCache Valkey                                                               | cache.t4g.micro                       |       9 |
| Kinesis                                                                          | 1 provisioned shard                   |      11 |
| Secrets Manager                                                                  | 8 secrets                             |       3 |
| CloudWatch                                                                       | alarms, 1 dashboard, logs             |       5 |
| AWS WAF on the public ALB                                                        | 1 web ACL, 2 rules                    |       7 |
| EFS, ECR, S3, DynamoDB, API Gateway, Lambda, Cognito, X-Ray                      | demo use, mostly within the free tier |       2 |
| **Total**                                                                        |                                       | **220** |

Bedrock is billed per token on top. For example, Nova Lite costs $0.06 per million input
tokens and $0.24 per million output tokens; a day of demo use costs a few cents.

These guardrails keep the bill bounded:

- **Monthly budget.** `monthlyBudgetUsd` (default $300) alerts at 80% of actual spend and at
  100% of forecast spend.
- **LLM cost alarm.** It fires above `llmDailyCostAlarmUsd` (default $5) of LLM spend in a day.
- **Easy teardown.** Everything is single-AZ, with one task per service and `DESTROY` removal
  policies, so `cdk destroy` leaves nothing billable behind.

To cut the bill further:

- Keep Spot on. It is the default (`useSpot` in `infra/cdk.json`); `-c useSpot=false` moves the
  backend services to on-demand, for about $40 a month more.
- Scale services to zero between demos:

  ```bash
  aws ecs update-service --cluster streampilot --service <name> --desired-count 0
  ```

## Tear down

```bash
cd infra
pnpm exec cdk destroy --all -c domainName=<domain> -c certificateArn=<certificate-arn>
```

This deletes every stack and its data: the database, the tables, the buckets (they are emptied
first), the images and the secrets.

The following remain, and cost nothing or close to it:

- the `CDKToolkit` bootstrap stack and its staging bucket (delete them in CloudFormation if you
  are done with CDK);
- the ACM certificate;
- your DNS records;
- secrets in their recovery window, which are not billed.

Check Billing → Bills the next day.

## Operating it

- **Traces:** X-Ray (service map, trace search).
- **Metrics:** the `StreamPilot` CloudWatch dashboard.
- **Logs:** CloudWatch Logs, `/streampilot/<service>`.
- **Alarms:** they go to the `streampilot-alerts` SNS topic, and to `ALERT_EMAIL` when set.
- **A message in a dead-letter queue** means a consumer failed it five times.
  1. Read it in the SQS console.
  2. Fix the cause.
  3. Move it back to its queue:

     ```bash
     aws sqs start-message-move-task --source-arn <dlq-arn>
     ```

- **Camunda** runs as one task with its state on EFS. A restart pauses workflows for about two
  minutes; process instances resume afterwards.

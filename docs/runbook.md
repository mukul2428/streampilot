# Runbook

What to do when StreamPilot misbehaves: where to look, each alarm and symptom with its likely
cause and fix, and the templates for an incident and its review.

How the system fits together: [architecture.md](architecture.md). What each service does when a
dependency fails: [ADR 0013](adr/0013-graceful-degradation.md).

## Where to look

|                 | Locally                                                     | On AWS                                             |
| --------------- | ----------------------------------------------------------- | -------------------------------------------------- |
| Dashboards      | Grafana, http://localhost:3002                              | CloudWatch dashboard `StreamPilot`                 |
| Traces          | Grafana → Explore → Tempo                                   | X-Ray (service map, trace search)                  |
| Logs            | Grafana → Explore → Loki, or the service console            | CloudWatch Logs, `/streampilot/<service>`          |
| Queues          | LocalStack (`awslocal sqs ...`), Kafka CLI in its container | SQS console; dead-letter queues alarm on their own |
| Workflows       | Camunda Operate, http://localhost:8088                      | Operate on the Camunda task                        |
| AI calls, spend | Grafana, _StreamPilot · AI and models_                      | the same metrics in CloudWatch                     |

Grafana dashboards:

- **StreamPilot · Services**: requests, error ratio and p95 per service, who calls whom, BFF
  cache hit rate, queue depth, the slowest and failed requests, warnings and errors.
- **StreamPilot · AI and models**: spend, tokens, model latency, semantic cache hit rate,
  enrichment and moderation jobs.
- **StreamPilot · Events and queues**: waiting, in-flight and dead-lettered messages, handler
  errors and handling time.

Every log line carries a trace id. Start from the failing request's trace: it shows which hop
failed and how long each took, down to SQL and model calls.

## First ten minutes

1. **Is it real, and how big?** Check the error ratio and p95 on _Services_. Which service,
   which operation, since when?
2. **What changed?** A deploy (GitHub Actions **Deploy** runs, ECS deployments), a config
   change, a spike in traffic, an upstream outage (AWS Health Dashboard, Bedrock).
3. **Stop the bleeding before finding the cause.**
   - A bad BFF release rolls back by itself on the 5xx alarm. Any other service: redeploy the
     previous image tag.
   - Scale out if the BFF is CPU-bound (it is, under heavy load: see
     [load/README.md](../load/README.md)).
   - Turn off a failing optional feature (see below) rather than letting it fail requests.
4. **Open an incident** (template below) once users are affected for more than a few minutes.
   Write down times as you go; they are hard to rebuild later.

## Alarms

| Alarm                               | Means                                          | Do                                                                                                                                                                                                                        |
| ----------------------------------- | ---------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `streampilot-public-5xx`            | web or ops answered 5xx 10+ times in 5 minutes | Check the apps' logs first, then the BFF. If the BFF is fine, the apps' sign-in (Cognito, `AUTH_SECRET`) is the usual suspect.                                                                                            |
| `streampilot-bff-5xx`               | the BFF answers 5xx                            | During a release ECS rolls back by itself. Otherwise open a failed trace: which downstream call failed? A 5xx from the BFF means a dependency it cannot do without (the catalog) or a bug.                                |
| `streampilot-bff-p95`               | BFF p95 above 1.5 s for 15 minutes             | Look at the BFF's CPU (ECS metrics) and the downstream spans in a slow trace. CPU-bound: scale out (auto scaling adds tasks at 60% CPU, up to 4). One slow service: see its own logs and database.                        |
| `streampilot-<queue>-dlq-not-empty` | a consumer failed a message 5 times            | Read the message in the SQS console, find the error in the consumer's logs by its event id, fix the cause, then `aws sqs start-message-move-task --source-arn <dlq-arn>`. Consumers are idempotent, so a redrive is safe. |
| `streampilot-llm-cost-per-day`      | LLM spend above the daily limit                | _AI and models_ → spend by feature. A loop (agent retries), abuse of the copilot (check `streampilot.rate_limit.rejections` and the users), or a model change. Lower the limit or switch the feature's model.             |
| `streampilot-on-upload-errors`      | the on-upload Lambda fails                     | During a canary, CodeDeploy rolls back by itself. Otherwise check its logs: usually a bad S3 key or EventBridge permissions.                                                                                              |
| Budget (80% actual, 100% forecast)  | the month will cost more than planned          | Cost Explorer by service. Scale services to zero between demos (aws-deployment.md), or `cdk destroy`.                                                                                                                     |

## Symptoms

### "Search says matched by keyword"

Semantic search fell back because the AI service failed or its circuit breaker is open
(BFF log: `Circuit breaker changed state`, client `ai`).

- Check the AI service's health and logs. The usual causes: the embedding model failed to
  load, Postgres is slow, or Bedrock (Ollama locally) is down or throttling.
- The breaker lets one trial call through every 10 s and closes by itself once a call works.
  Nothing to reset.

### Every title is locked: "Can't check your plan right now"

The entitlement service is failing; the BFF shows titles locked with reason `UNAVAILABLE`
instead of failing the page. Playback is refused too, which is intended.

- Check the entitlement service's logs and DynamoDB (throttling shows as
  `ProvisionedThroughputExceeded` or `ThrottlingException`; the table is on demand, so this
  means a hot key).

### Users get `RATE_LIMITED`

A user went over 20 requests a second (bursts of 60). Check
`streampilot.rate_limit.rejections` and which users: one user means a client bug or abuse; many
users mean the limit is too low for a new screen. Raise `RATE_LIMIT_USER_PER_SEC` /
`RATE_LIMIT_USER_BURST` on the BFF. A 403 from the load balancer instead means the WAF blocked
an IP (600 requests a minute; WAF metrics `rate-limit-per-ip`).

### Pages are slow, no errors

- Cache hit rate on _Services_ dropped: Redis (ElastiCache) is unwell. Pages are served from
  the origin, so they are slower but still work.
- One service's p95 rose: its database. Postgres: slow queries in the trace's SQL spans.
- The BFF's CPU is high: scale out.

### An upload is stuck in "AI enriching" or "AI moderating"

In Operate, find the process instance by title id.

- Waiting at _Await enrichment_ or _Await moderation_: the AI job or its answer was lost. The
  process asks again after `AI_RESPONSE_TIMEOUT` (10 minutes). Check the `ai-jobs` queue and its
  DLQ, and the AI service's job logs.
- An incident on a service task: read its message in Operate, fix the cause, and retry it there.
- Reviews overdue (48 hours) notify admins; the review stays open.

### Analytics stopped updating

The catalog's Kafka consumer (Kinesis on AWS) is not keeping up or has stopped. Check the
catalog logs for `playback.events`, the consumer lag, and `playback.events.dlq`: a bad record
goes there instead of blocking the partition.

### Camunda restarted

On AWS Camunda is one task with its data on EFS. Workflows pause for about two minutes and
then resume. Nothing to do unless it keeps restarting (check the task's memory).

## Turning features off

| Feature         | How                                                        | Effect                                  |
| --------------- | ---------------------------------------------------------- | --------------------------------------- |
| Response cache  | `CACHE_HOME_TTL_SEC=0`, `CACHE_TITLE_TTL_SEC=0` on the BFF | every page from the origin              |
| Rate limit      | `RATE_LIMIT_USER_PER_SEC=0` on the BFF                     | no per-user limit (the WAF still works) |
| Semantic search | stop or scale the AI service to 0                          | keyword search, said so in results      |
| Copilot         | scale the AI service to 0                                  | the copilot shows an error              |

## Incident template

Copy into the incident channel or a new doc when an incident starts; keep it updated.

```markdown
# Incident: <short title>

- Status: investigating | mitigated | resolved
- Severity: SEV1 (all users can't watch) | SEV2 (a feature is down or most users are slowed) |
  SEV3 (degraded, workaround exists)
- Started: <UTC time> Detected: <UTC time, and how: alarm, user report>
- Incident lead: <name> Comms: <name>

## Impact

Who is affected and how (e.g. "search falls back to keyword for everyone", "uploads stuck").

## Timeline (UTC)

- hh:mm what was seen or done, by whom

## Current theory and next step

## Mitigation

What stopped the impact, and when.
```

## Post-incident review (RCA) template

Write it within a week, blameless: describe what the system and the people did and why it made
sense at the time.

```markdown
# Post-incident review: <short title> (<date>)

## Summary

Two or three sentences: what happened, impact, duration, how it was fixed.

## Impact

- Duration: <start> to <end> (<minutes>)
- Users or requests affected, features affected, data lost (if any)
- Detection: how long from start to alarm or report

## Timeline (UTC)

## Root cause

What failed, and why it failed then. Use "5 whys" to go past the first answer.

## What went well

## What went badly

## Where we got lucky

## Action items

| Action | Type (prevent / detect / mitigate) | Owner | Due |
| ------ | ---------------------------------- | ----- | --- |
```

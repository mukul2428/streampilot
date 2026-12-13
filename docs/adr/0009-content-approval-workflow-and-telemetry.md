# ADR 0009: Content approval on Camunda 8, event-driven ingestion and playback telemetry

- Status: accepted
- Date: 2026-12-13

## Context

Phase 4 adds the content-approval workflow, event-driven ingestion, the playback telemetry
pipeline and the ops dashboard (spec sections 7.3, 10 and Phase 4). The acceptance test is:
upload a file, the AI enriches and moderates it, an editor approves it, and the title appears
on the viewer's home page.

Some spec choices do not fit a free, offline `pnpm dev:up`. The spec also leaves several
details open:

- A full Camunda 8 stack (Zeebe, Operate, Tasklist, Identity, Elasticsearch, Keycloak
  integration) needs several GB of RAM.
- The spec names `@camunda8/sdk`. Camunda now ships `@camunda8/orchestration-cluster-api` as
  its successor for the 8.8+ REST API.
- The spec draws an `event-router` Lambda and a `catalog-events` queue. With EventBridge rules
  in place, neither has a job left to do.
- Transcoding (MediaConvert) is not available in LocalStack's free tier.
- The spec says "Kafka or Kinesis" for telemetry and names no Kafka client.

## Decision

### Camunda 8.10, lightweight: one container with H2

- `docker-compose.yml` runs the single `camunda/camunda` image (broker, REST API, Operate and
  Tasklist in one process) with H2 storage. It needs about 1 GB of RAM instead of a cluster
  with Elasticsearch. The config is in `docker/camunda/application.yaml`.
- **Basic auth (`demo` / `demo`), not OIDC.** Only the workflow service calls Camunda. Wiring
  Camunda Identity to Keycloak would add a second auth setup for no user-facing gain. Editors
  never call Camunda: they reach review tasks through the BFF and the workflow service, which
  check their Keycloak token and role. In the cloud (Phase 6) this becomes SaaS or
  Self-Managed with client credentials, set by `CAMUNDA_*` variables only.
- **SDK:** `@camunda8/orchestration-cluster-api`. It targets the unified v2 REST API that
  replaces the separate Zeebe gRPC, Operate and Tasklist APIs, and it has typed, branded ids.
  Job workers poll over REST.

### The process (`services/workflow/bpmn/content-approval.bpmn`)

`TitleUploaded` (message start) → set status ENRICHING → request enrichment → wait for
`TitleEnriched` → request moderation → wait for `TitleModerated` → gateway:

- **BLOCKED** → reject automatically. Only the deterministic rules (unsafe content, PII, text
  aimed at AI systems) can produce BLOCKED. If the model itself says BLOCK, the result is
  NEEDS_ATTENTION with a HIGH flag, and an editor decides. In testing, the 4B local model
  flagged a "spoiler" that was not there and an allowed genre as "not allowed". Rejecting
  with no person involved needs a check that cannot hallucinate.
- **OK / NEEDS_ATTENTION** → user task "Review metadata" (48 h timer, then escalate to admins).
  - **APPROVE** → publish (with the editor's edits).
  - **REQUEST_CHANGES** → enrichment again with the editor's notes. At most two rounds; after
    that only approve and reject are offered.
  - **REJECT** → status REJECTED.

### How messages find the right process instance

- **Start:** the message `TitleUploaded`, correlation key = `titleId`, `messageId` = the
  event's envelope id, TTL 0. Camunda drops a second start message with the same id, so a
  re-delivered SQS message or S3 notification never starts two instances.
- **AI results:** correlation key = the job id the workflow put in the request
  (`enrichJobId`, `moderateJobId`), TTL 1 hour. A result that arrives before the process
  reaches the catch event is buffered rather than lost. A late result from an earlier request
  matches no open subscription and expires harmlessly.
- **AI timeouts:** if no result arrives within `AI_RESPONSE_TIMEOUT` (10 minutes), the process
  requests the job again with a new job id. The counters `enrichRequests` and
  `moderateRequests` cap this at three requests. The fourth attempt fails the job with
  `retries: 0`, which raises a Camunda incident for an operator to resolve in Operate.
- **Worker errors:** temporary failures (catalog down) are retried with exponential backoff.
  Permanent ones (`PermanentJobError`, such as a 404 for the title) raise an incident at once.

### Ingestion: S3 → Lambda → EventBridge → SQS, without an event router

- The ops console asks the BFF for an upload ticket. The workflow service creates the DRAFT
  title and returns a pre-signed S3 PUT. The signature covers content type, content length
  and the uploader's id. The browser uploads directly to S3, so the file never passes through
  our servers.
- The S3 notification on `uploads/` triggers the `on-upload` Lambda. It reads the object's
  metadata and puts `TitleUploaded.v1` on the event bus. Its event id is derived from the
  bucket, key and ETag, so S3's at-least-once notifications produce the same id.
- **No `event-router` Lambda, no `catalog-events` queue.** EventBridge rules already route each
  event type to its queues (`to-workflow`, `to-ai-jobs`, `to-bff`). The catalog only ever
  receives commands from the workflow over REST (set status, apply metadata, publish), so it
  needs no queue. One less component to deploy, monitor and explain.
- **LocalStack caveat:** LocalStack does not enforce the signed content length on pre-signed
  PUTs, so a wrong-size upload succeeds locally. Real S3 rejects it. The test documents this
  rather than asserting it.

### The AI side: an `ai-jobs` consumer

- The AI service long-polls `ai-jobs` (visibility timeout 300 s, DLQ after 5 receives). It
  runs the existing metadata and moderation workflows and publishes `TitleEnriched.v1` /
  `TitleModerated.v1` with the request's job id.
- It dedupes on the envelope id in `ai.processed_event`. Its result event ids are
  `uuid5(request id + type)`, so a re-run produces the same id.
- `TitlePublished.v1` also arrives on `ai-jobs` and re-embeds the title, so a newly published
  title is searchable at once.

### Publishing: after the commit, not through an outbox

- The catalog publishes `TitlePublished.v1` after the database commit. If EventBridge is
  unreachable, the title stays published and the failure is logged. Home-page caches still
  expire within their TTL, and the AI service re-embeds changed titles at startup.
- A transactional outbox would close this gap. It is deferred: it needs a relay process and a
  table, and the gap only delays a cache refresh.
- Consumers: the BFF (`bff-events`) deletes the home-rail cache for every device and the
  title's cache entry. The AI service re-embeds. An EventBridge rule also forwards it to the
  `streampilot-notifications` SNS topic, which the workflow's review escalation uses too.

### Media: a sample stream, no transcoding

New titles get `mediaKey = sample:tears-of-steel` (`DEFAULT_MEDIA_KEY`), the same public
HLS stream the seed uses. The upload is stored but not transcoded: MediaConvert is not in
LocalStack's free tier, and transcoding is not what this project demonstrates. Phase 6 can
add a MediaConvert step to the BPMN between upload and enrichment.

### Telemetry: Kafka with `@platformatic/kafka`, deduped daily rollups

- Kafka (KRaft, already in docker-compose), not Kinesis. It runs locally without an AWS
  emulator quirk, and it is the more common interview topic. The playback service produces
  player events to `playback.events`, keyed by title id, so all events for one title land on one
  partition, and that title's daily rows are updated by one consumer.
- Client: `@platformatic/kafka`. It is maintained, promise-based and written in TypeScript.
  `kafkajs` has had no release since 2023.
- The catalog consumes the topic and upserts `PlaybackDailyStats` / `PlaybackErrorDailyStats`.
  Offsets are committed after the counts. Delivery is at least once, so a crash re-reads
  records. `ProcessedPlaybackEvent` (event id, pruned after a few days) makes re-reads
  harmless. A bad or repeatedly failing record goes to `playback.events.dlq`.
- When a title's error rate for the day first crosses the threshold, the consumer publishes
  `PlaybackError.v1` to the alerts topic.
- **Additive seed:** the analytics seed uses `skipDuplicates`, so re-running it never
  overwrites counts that real telemetry has added.

## Consequences

- The demo runs on a laptop. Camunda's lightweight mode is not for production. Phase 6
  replaces it with Camunda SaaS or Self-Managed, through configuration only.
- Every hop is idempotent (start message id, job-id correlation, `processed_event` tables,
  deterministic event ids), so SQS and S3 redeliveries are safe.
- Two known gaps, both written down: publish events can be lost without an outbox, and
  LocalStack does not enforce upload size.

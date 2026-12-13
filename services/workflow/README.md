# Workflow service (Camunda 8)

Runs content approval for new titles: it deploys the BPMN process, runs its job workers, turns
StreamPilot events into Camunda messages, issues upload tickets, and serves the editors' review
tasks. Design notes and spec deviations: [ADR 0009](../../docs/adr/0009-content-approval-workflow-and-telemetry.md).

```bash
cp .env.example .env     # pnpm dev:up does this for you
pnpm dev                 # http://localhost:4004/docs (needs Camunda on 8088 and LocalStack)
pnpm test                # unit tests + e2e against real Camunda and LocalStack containers
```

## The process

[`bpmn/content-approval.bpmn`](bpmn/content-approval.bpmn) (open it in Camunda Modeler, or
watch instances in Operate at http://localhost:8088, `demo` / `demo`):

```
TitleUploaded ─► status ENRICHING ─► request enrichment ─► wait TitleEnriched ─┐
                                        ▲ (timeout: ask again, max 3)            │
                                        │                                        ▼
                     REQUEST_CHANGES ───┤            request moderation ─► wait TitleModerated
                     (max 2 rounds)     │                                        │
                                        │              BLOCKED ─► status REJECTED│
                                        │                                        ▼
       status REJECTED ◄─ REJECT ─ Review metadata (user task, 48 h ─► escalate to admins)
                                        │ APPROVE
                                        ▼
                         publish (catalog) ─► TitlePublished
```

## Job workers

| Job type          | Does                                                                      |
| ----------------- | ------------------------------------------------------------------------- |
| `title-status`    | Sets the title's status in the catalog (ENRICHING, IN_REVIEW, REJECTED)   |
| `ai-enrich`       | Publishes `TitleEnrichmentRequested.v1` (with the editor's notes, if any) |
| `ai-moderate`     | Publishes `TitleModerationRequested.v1` for the proposed metadata         |
| `publish-title`   | Applies the approved metadata (with edits) and publishes the title        |
| `escalate-review` | Tells admins over SNS that a review has waited longer than 48 hours       |

Temporary failures (a service down) are retried with exponential backoff. A permanent one
(the title no longer exists) raises a Camunda incident at once, for an operator to resolve in
Operate.

## Events in, messages out

The service long-polls the `workflow-events` queue and publishes each event as a Camunda
message:

| Event               | Message          | Correlation key | Why                                        |
| ------------------- | ---------------- | --------------- | ------------------------------------------ |
| `TitleUploaded.v1`  | `TitleUploaded`  | title id        | Starts the process; message id = event id  |
| `TitleEnriched.v1`  | `TitleEnriched`  | enrich job id   | Only the request still waiting matches     |
| `TitleModerated.v1` | `TitleModerated` | moderate job id | A late answer to an old request is ignored |

A redelivered event publishes a message with the same id, which Camunda drops, so duplicates
never start a second process.

## Endpoints

Every endpoint except health requires the BFF's internal token, with the `editor` or `admin`
role.

| Method | Path                            | Does                                                                     |
| ------ | ------------------------------- | ------------------------------------------------------------------------ |
| POST   | `/uploads`                      | Creates the DRAFT title, returns a pre-signed S3 PUT (type, size signed) |
| GET    | `/reviews`                      | Open review tasks, oldest first, with moderation summary                 |
| GET    | `/reviews/{taskKey}`            | Current metadata, the AI proposal, flags, model and confidence           |
| POST   | `/reviews/{taskKey}/decision`   | APPROVE (with optional edits), REQUEST_CHANGES (notes) or REJECT         |
| GET    | `/health/live`, `/health/ready` | Liveness; readiness checks Camunda                                       |

OpenAPI: http://localhost:4004/docs.

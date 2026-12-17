# ADR 0015: The approval process on Camunda 8, not AWS Step Functions

- Status: accepted
- Date: 2026-12-17

## Context

A title goes from upload to published through AI enrichment, AI moderation and an editor's
review, with retries, timeouts, a review that may wait days, an escalation when it does, and
"request changes" loops (architecture.md). Something has to hold that state for days and
survive restarts.

On AWS the natural candidate is **Step Functions**: serverless, pay per state transition,
native integrations with SQS, Lambda and EventBridge, and a "wait for callback" token for
human steps. The spec names **Camunda 8** (BPMN), which the target roles also list.

## Decision

Camunda 8, with job workers in `services/workflow` (ADR 0009 covers the details):

- **Human work is built in.** A BPMN user task has a candidate group, a due date, a form's
  variables and a task API (Tasklist). With Step Functions the review queue, assignment and
  history would all be ours to build around callback tokens.
- **The model is the documentation.** The BPMN file is the process an editor or product owner
  reads, and Operate shows each title's position in it, with incidents to retry by hand.
- **Correlation by business keys.** AI answers arrive as events and are matched to the waiting
  instance by job id, with timers that ask again if no answer comes. Step Functions can do this
  with task tokens, but the token has to travel through every event.
- **Portable.** The same process runs locally, in CI tests and on AWS.

## Consequences

- Camunda is one more thing to run: locally a single lightweight container, on AWS one Fargate
  task with its data on EFS (about $30 a month), restarting in about two minutes. Production
  would use Camunda SaaS or a clustered install (ADR 0011).
- Step Functions would cost almost nothing at this volume and need no server. For short,
  fully automated flows (no people, minutes not days) it is the better choice, and the
  on-upload step already is serverless (a Lambda).
- Workers must be idempotent, because Camunda and SQS deliver at least once. They are:
  messages carry ids and are correlated by title or job id, so a repeat changes nothing.

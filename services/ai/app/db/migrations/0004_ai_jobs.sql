-- Phase 4: jobs from the ai-jobs queue (enrichment, moderation, re-embedding).

-- Events already handled. SQS delivers at least once; a redelivered event is skipped here.
CREATE TABLE ai.processed_event (
    event_id     uuid PRIMARY KEY,
    event_type   text NOT NULL,
    processed_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX processed_event_processed_at_idx ON ai.processed_event (processed_at);

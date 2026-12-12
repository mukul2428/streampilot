-- Every model call (embeddings and chat), with tokens and cost: the basis for cost reports.
CREATE TABLE ai.llm_call (
    id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    trace_id       text,
    agent          text NOT NULL,              -- which feature made the call, e.g. "semantic_search"
    operation      text NOT NULL CHECK (operation IN ('embedding', 'chat')),
    provider       text NOT NULL,
    model          text NOT NULL,
    prompt_version text,
    input_tokens   integer NOT NULL CHECK (input_tokens >= 0),
    output_tokens  integer NOT NULL DEFAULT 0 CHECK (output_tokens >= 0),
    cost_usd       numeric(14, 8) NOT NULL CHECK (cost_usd >= 0),
    latency_ms     integer NOT NULL CHECK (latency_ms >= 0),
    cache_hit      boolean NOT NULL DEFAULT false,
    created_at     timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX llm_call_created_at_idx ON ai.llm_call (created_at);

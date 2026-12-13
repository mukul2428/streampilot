-- Phase 3: cache savings, guardrail log, copilot threads, agent outputs, prompt registry.

-- What a semantic-cache hit saved (the cost of the answer it reused).
ALTER TABLE ai.llm_call ADD COLUMN IF NOT EXISTS saved_usd numeric(14, 8) NOT NULL DEFAULT 0;

-- Every guardrail that fired: blocked input, redacted PII, suspicious tool output.
CREATE TABLE ai.guardrail_event (
    id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    stage      text NOT NULL CHECK (stage IN ('input', 'output', 'tool')),
    rule       text NOT NULL,
    action     text NOT NULL CHECK (action IN ('blocked', 'redacted', 'flagged')),
    detail     text NOT NULL,
    user_id    text,
    thread_id  uuid,
    created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX guardrail_event_created_at_idx ON ai.guardrail_event (created_at);

-- Copilot conversations (the agent state itself lives in the LangGraph checkpointer).
CREATE TABLE ai.chat_thread (
    id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id    text NOT NULL,
    title      text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX chat_thread_user_idx ON ai.chat_thread (user_id, updated_at DESC);

CREATE TABLE ai.chat_message (
    id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    thread_id  uuid NOT NULL REFERENCES ai.chat_thread (id) ON DELETE CASCADE,
    role       text NOT NULL CHECK (role IN ('user', 'assistant')),
    content    text NOT NULL,
    tool_calls jsonb NOT NULL DEFAULT '[]',
    citations  jsonb NOT NULL DEFAULT '[]',
    created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX chat_message_thread_idx ON ai.chat_message (thread_id, created_at);

-- Metadata the AI proposed for a title. A person accepts or edits it (review, Phase 4).
CREATE TABLE ai.metadata_proposal (
    id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    title_id     uuid NOT NULL,
    proposal     jsonb NOT NULL,
    checks       jsonb NOT NULL,
    status       text NOT NULL DEFAULT 'PROPOSED'
                 CHECK (status IN ('PROPOSED', 'ACCEPTED', 'REJECTED')),
    requested_by text NOT NULL,
    created_at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX metadata_proposal_title_idx ON ai.metadata_proposal (title_id, created_at DESC);

-- Results of moderation runs.
CREATE TABLE ai.moderation_result (
    id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    title_id     uuid NOT NULL,
    verdict      text NOT NULL CHECK (verdict IN ('PASS', 'REVIEW', 'BLOCK')),
    issues       jsonb NOT NULL,
    requested_by text NOT NULL,
    created_at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX moderation_result_title_idx ON ai.moderation_result (title_id, created_at DESC);

-- Every prompt file, registered at startup, so ai.llm_call.prompt_version always points
-- at a template that can be looked up.
CREATE TABLE ai.prompt_version (
    name       text NOT NULL,
    version    text NOT NULL,
    template   text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (name, version)
);

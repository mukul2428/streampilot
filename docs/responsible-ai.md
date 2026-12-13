# Responsible AI in StreamPilot

This page lists what the AI features may do, what they may not do, and how that is
enforced and logged. It covers the copilot, the enrichment and moderation workflows, and
semantic search (services/ai), plus the MCP server (services/mcp-server).

## Principles

1. **Humans decide.** AI output is a proposal or an answer, never a silent change.
   - Metadata enrichment stores a proposal for an editor to review.
   - The copilot's only write (`update_title_tags`) pauses until the user explicitly
     approves it in the ops console.
2. **Least privilege.**
   - Each agent sees only the tools on its allow-list.
   - Analytics tools are read-only and parameterized (no SQL from the model).
   - Write tools need the editor or admin role, which comes from the signed internal token.
   - The MCP server is read-only.
3. **Grounded answers.**
   - The copilot cites the titles and guideline chunks it used.
   - Moderation citations must come from retrieved guideline text, or they are dropped.
4. **Nothing sensitive leaves or stays.**
   - PII is redacted before the model sees it.
   - Guardrail logs store rule names and redacted text only.
5. **Fail safe.**
   - If a guardrail component fails, the request falls back to the stricter rules that
     already ran.
   - If the LLM is unavailable, the agents say so instead of guessing.

## Guardrails

| Stage  | Check                                                                                                                              | Action                             | Code                                 |
| ------ | ---------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------- | ------------------------------------ |
| input  | Length limit (`MAX_INPUT_CHARS`, 2000)                                                                                             | block                              | `guardrails/service.py`              |
| input  | Prompt-injection rules (override instructions, reveal the system prompt, role-play jailbreaks, fake system tags, encoded payloads) | block                              | `guardrails/injection.py`            |
| input  | PII (email, card with Luhn check, Aadhaar, PAN, SSN, phone, IP address)                                                            | redact                             | `guardrails/pii.py`                  |
| input  | Injection classifier (small model, `injection_check.v1`; `GUARDRAIL_CLASSIFIER`)                                                   | block                              | `guardrails/service.py`              |
| tool   | Injection rules on tool results (indirect injection through catalog text)                                                          | flag                               | `guardrails/service.py`              |
| tool   | PII in tool results                                                                                                                | redact                             | `guardrails/service.py`              |
| output | Unsafe content (self-harm, weapon instructions, threats)                                                                           | replace the answer                 | `guardrails/content.py`              |
| output | PII                                                                                                                                | redact                             | `guardrails/service.py`              |
| output | Structured output (enrichment, moderation, routing) checked with Pydantic                                                          | retry once, then fail or fall back | `workflows/*.py`, `copilot/graph.py` |

On Bedrock, Bedrock Guardrails (content filters, denied topics) is also applied when
`BEDROCK_GUARDRAIL_ID` is set. The content rules above are a small safety net for the
other providers, not a classifier.

The agent prompts treat tool output as untrusted data. A tool result never changes the
tool allow-list, the user's role or the confirmation requirement.

## Agent limits

- At most `COPILOT_MAX_TOOL_CALLS` (6) tool calls per question. After that, the model
  gets `TOOL_BUDGET_EXHAUSTED` and must answer with what it has.
- Each tool has a timeout (`TOOL_TIMEOUT_SEC`, 15 s).
- Tool errors go back to the model as structured errors: `FORBIDDEN`,
  `INVALID_ARGUMENTS`, `TOOL_TIMEOUT`, `DEPENDENCY_UNAVAILABLE` and so on. Stack traces
  are never included.
- The conversation history sent to the model is capped at the last three turns.

## Logging and review

- Every guardrail trigger is written to `ai.guardrail_event`: stage, rule, action, redacted
  detail, user and thread. It is also logged as `guardrail_triggered`.
- The ops console's **AI usage** page shows trigger counts by rule and stage, alongside
  model calls, tokens, cost and cache hit rate.
- Every LLM call is recorded in `ai.llm_call` with its agent, prompt version, model, tokens,
  latency and cost. Prompts are versioned files (`app/prompts/*.vN.md`), and each version
  is registered in `ai.prompt_version`.
- Moderation results and metadata proposals are stored with their checks and citations, so
  a reviewer can see why the model said what it said.

## Known limits

- The regex rules catch common attacks, not all attacks. The classifier helps, but a small
  local model can be fooled. The real protection is structural: least-privilege tools,
  role checks downstream, and human confirmation for writes.
- PII detection is pattern-based and tuned for the formats above. Names and addresses are
  not detected.
- Analytics are synthetic seed data until the telemetry pipeline exists (Phase 4).
- The default local model (`qwen3:4b-instruct`) is small. Expect simpler answers than from
  a hosted large model.

## Testing

- `services/ai/tests/test_agents_units.py`: guardrail rules, PII redaction, routing, tool
  checks, moderation rules, proposal validation.
- `services/ai/tests/test_copilot.py`: end-to-end copilot runs with scripted models
  (injection blocked and logged, PII redacted, confirm and decline, tool budget, roles,
  enrichment retry).
- `services/mcp-server/test`: read-only tools, role-filtered tool lists, auth on HTTP.

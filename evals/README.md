# Evals

Offline evaluation of the AI features. The datasets here are plain JSON, so a change to a
label is reviewed like a change to code. The runner lives in the AI service
([`services/ai/evals/`](../services/ai/evals/)), so it uses the real search, moderation and
copilot code instead of a copy.

```bash
cd services/ai
uv run python -m evals --suite fast   # no model: search relevance + moderation rules (~5 s)
uv run python -m evals --suite llm    # needs Ollama with qwen3:4b-instruct (several minutes)
uv run python -m evals --suite llm --only copilot_tools   # one suite
```

Each run starts a throwaway Postgres + pgvector container (Docker), so it never touches the
development database. Pass `--database-url` to use an existing one, and `--report out.json`
to keep the results. The run fails (exit code 1) if any metric is below its minimum in
[`thresholds.yaml`](thresholds.yaml).

## What is measured

| Suite              | Dataset                                                                | Metrics                                                                                                 | Runs                |
| ------------------ | ---------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------- | ------------------- |
| `search`           | 62 queries over 42 titles ([catalog](datasets/search-catalog.json))    | recall@5, recall@10, MRR; broken down by query kind (title, typo, theme, genre/mood, cast)              | every PR (`ci.yml`) |
| `moderation_rules` | the 26 rule-checkable cases of [moderation](datasets/moderation.jsonl) | verdict and rule-set accuracy, precision/recall of "needs attention" and of "block"                     | every PR (`ci.yml`) |
| `copilot_tools`    | 33 questions ([copilot-tools](datasets/copilot-tools.jsonl))           | routing accuracy (supervisor → specialist), first-tool accuracy                                         | `evals.yml`         |
| `moderation_model` | all 36 moderation cases                                                | verdict accuracy, precision/recall of "needs attention", recall on reader-only cases, schema-valid rate | `evals.yml`         |
| `enrichment_judge` | 8 catalog titles                                                       | mean 1–5 grade from an LLM judge ([prompt](prompts/enrichment-judge.v1.md)), valid-proposal rate        | `evals.yml`         |

- **Recall@k**: the share of a query's relevant titles in the first k results.
  **MRR**: mean of 1 / (position of the first relevant result); it rewards ranking a right
  answer first.
- **Precision / recall** of "needs attention" (REVIEW or BLOCK): precision counts false
  alarms, recall counts misses. For BLOCK, precision matters most: a wrong block hides a good
  title.
- **Reader-only cases** (`needsModel: true`): issues the deterministic rules cannot see by
  design, such as spoilers, defamation or graphic detail. They measure what the model adds.
- **Copilot**: the graph runs up to the tools node and stops, so the eval scores the choice
  of agent and tool without calling the catalog. When a question names a title instead of an
  id, `semantic_search` first is a correct move.

The metrics are small functions in [`metrics.py`](../services/ai/evals/metrics.py) with their
own unit tests, rather than a framework like Ragas or DeepEval. The reasons are in
[ADR 0010](../docs/adr/0010-observability-stack-and-evals.md).

## Changing things

- **A new case**: add a line to the dataset. `tests/test_evals.py` checks every label points at
  a real title, agent or tool.
- **A threshold**: set it a little below the measured score, so a real regression fails but
  run-to-run noise does not. The model suites vary more than the fast ones.
- **A prompt or model**: run `--suite llm` before and after and compare the reports.

"""The eval suites. Each returns its metrics and the cases it got wrong, so a failing run says why.

fast (every pull request, no language model):
- search: hybrid search with the real local embedding model on the eval catalog.
- moderation_rules: the deterministic moderation rules on the cases they are meant to catch.

llm (Ollama in evals.yml, or any configured provider):
- copilot_tools: does the supervisor pick the right specialist, and the specialist the right
  first tool? Tools are not run: the graph stops before the tools node.
- moderation_model: rules + model on every case, including those only a reader can judge.
- enrichment_judge: a small LLM-as-judge score for metadata proposals.
"""

import json
from collections import defaultdict
from dataclasses import dataclass, field
from typing import Any
from uuid import uuid4

from langchain_core.messages import AIMessage, HumanMessage
from langchain_core.runnables import RunnableConfig
from pydantic import BaseModel, Field, ValidationError

from app.services import Services
from app.workflows.moderation import rule_issues, verdict_of
from evals.datasets import (
    EVALS_DIR,
    copilot_cases,
    moderation_cases,
    search_cases,
    search_catalog,
)
from evals.metrics import Counts, accuracy, mean, recall_at_k, reciprocal_rank


@dataclass
class SuiteResult:
    name: str
    cases: int
    metrics: dict[str, float]
    breakdown: dict[str, dict[str, float]] = field(default_factory=dict)
    failures: list[str] = field(default_factory=list)


async def embed_catalog(services: Services) -> dict[str, str]:
    """Index the eval catalog; returns title id -> slug."""
    slugs: dict[str, str] = {}
    for title in search_catalog():
        await services.backfill.embed_title(title)
        slugs[title["id"]] = title["slug"]
    return slugs


# ----------------------------------------------------------------------------- fast


async def search_suite(services: Services) -> SuiteResult:
    slugs = await embed_catalog(services)
    per_kind: dict[str, list[tuple[float, float, float]]] = defaultdict(list)
    failures: list[str] = []
    for case in search_cases():
        hits = await services.search.search(case.query, limit=10)
        ranked = [slugs.get(hit.title_id, hit.title_id) for hit in hits]
        scores = (
            recall_at_k(ranked, case.relevant, 5),
            recall_at_k(ranked, case.relevant, 10),
            reciprocal_rank(ranked, case.relevant),
        )
        per_kind[case.kind].append(scores)
        if scores[2] < 1:  # the best answer was not first
            failures.append(
                f"{case.id} [{case.kind}] {case.query!r}: wanted {list(case.relevant)}, "
                f"got {ranked[:5]}"
            )
    every = [scores for kind in per_kind.values() for scores in kind]

    def summary(rows: list[tuple[float, float, float]]) -> dict[str, float]:
        return {
            "recall_at_5": mean([r[0] for r in rows]),
            "recall_at_10": mean([r[1] for r in rows]),
            "mrr": mean([r[2] for r in rows]),
        }

    return SuiteResult(
        "search",
        len(every),
        summary(every),
        {kind: summary(rows) for kind, rows in sorted(per_kind.items())},
        failures,
    )


def moderation_rules_suite() -> SuiteResult:
    cases = [case for case in moderation_cases() if not case.needs_model]
    attention, blocked = Counts(), Counts()
    verdicts: list[bool] = []
    rule_sets: list[bool] = []
    failures: list[str] = []
    for case in cases:
        issues = rule_issues(case.title)
        verdict = verdict_of(issues)
        rules = sorted({issue.rule for issue in issues})
        attention = attention.add(expected=case.verdict != "PASS", predicted=verdict != "PASS")
        blocked = blocked.add(expected=case.verdict == "BLOCK", predicted=verdict == "BLOCK")
        verdicts.append(verdict == case.verdict)
        rule_sets.append(rules == sorted(case.rules))
        if verdict != case.verdict or rules != sorted(case.rules):
            failures.append(
                f"{case.id} [{case.kind}] {case.title['name']!r}: wanted {case.verdict} "
                f"{list(case.rules)}, got {verdict} {rules}"
            )
    return SuiteResult(
        "moderation_rules",
        len(cases),
        {
            "verdict_accuracy": accuracy(verdicts),
            "rule_accuracy": accuracy(rule_sets),
            "attention_precision": attention.precision,
            "attention_recall": attention.recall,
            "block_precision": blocked.precision,
            "block_recall": blocked.recall,
        },
        failures=failures,
    )


# ----------------------------------------------------------------------------- llm


def _config(role: str) -> RunnableConfig:
    return {
        "configurable": {
            "thread_id": f"eval-{uuid4()}",
            "user_id": "eval-user",
            "username": "eval",
            "roles": role,
        },
        "recursion_limit": 40,
    }


async def copilot_tools_suite(services: Services) -> SuiteResult:
    graph = services.copilot_graph
    if graph is None:
        raise RuntimeError("the copilot needs a chat model: set LLM_PROVIDER")
    routes: list[bool] = []
    tools: list[bool] = []
    failures: list[str] = []
    cases = copilot_cases()
    for case in cases:
        # Stop before the tools node: we score the choice of tool, not the tool's result.
        state: dict[str, Any] = await graph.graph.ainvoke(
            {"messages": [HumanMessage(case.question)]},
            _config(case.role),
            interrupt_before=["tools"],
        )
        agent = str(state.get("agent", ""))
        last = state["messages"][-1]
        calls = last.tool_calls if isinstance(last, AIMessage) else []
        first = calls[0]["name"] if calls else None
        route_ok = agent in case.agents
        tool_ok = (first in case.first_tools) if case.first_tools else first is None
        routes.append(route_ok)
        tools.append(tool_ok)
        if not (route_ok and tool_ok):
            failures.append(
                f"{case.id} {case.question!r}: wanted {list(case.agents)} -> "
                f"{list(case.first_tools) or 'no tool'}, got {agent} -> {first or 'no tool'}"
            )
    return SuiteResult(
        "copilot_tools",
        len(cases),
        {"routing_accuracy": accuracy(routes), "first_tool_accuracy": accuracy(tools)},
        failures=failures,
    )


async def moderation_model_suite(services: Services) -> SuiteResult:
    cases = moderation_cases()
    attention, reader_only = Counts(), Counts()
    verdicts: list[bool] = []
    checked: list[bool] = []
    failures: list[str] = []
    for case in cases:
        report = await services.moderation.run(case.title, requested_by="eval")
        expected, predicted = case.verdict != "PASS", report.verdict != "PASS"
        attention = attention.add(expected=expected, predicted=predicted)
        if case.needs_model:
            reader_only = reader_only.add(expected=expected, predicted=predicted)
        verdicts.append(report.verdict == case.verdict)
        checked.append(report.model_checked)
        if report.verdict != case.verdict:
            rules = sorted({issue.rule for issue in report.issues})
            failures.append(
                f"{case.id} [{case.kind}] {case.title['name']!r}: wanted {case.verdict}, "
                f"got {report.verdict} {rules}"
            )
    return SuiteResult(
        "moderation_model",
        len(cases),
        {
            "verdict_accuracy": accuracy(verdicts),
            "attention_precision": attention.precision,
            "attention_recall": attention.recall,
            "reader_only_recall": reader_only.recall,
            "model_checked_rate": accuracy(checked),
        },
        failures=failures,
    )


class Judgement(BaseModel):
    faithfulness: int = Field(ge=1, le=5)
    style: int = Field(ge=1, le=5)
    reason: str = Field(max_length=600)


JUDGE_PROMPT = (EVALS_DIR / "prompts" / "enrichment-judge.v1.md").read_text()
JUDGED_TITLES = 8


async def enrichment_judge_suite(services: Services) -> SuiteResult:
    """Generate proposals for a few eval titles; a model grades them 1-5 against the source."""
    await embed_catalog(services)  # the enrichment workflow retrieves similar titles
    scores: list[float] = []
    valid: list[bool] = []
    failures: list[str] = []
    for title in search_catalog()[:JUDGED_TITLES]:
        try:
            result = await services.enrichment.run(title, requested_by="eval")
        except Exception as error:
            valid.append(False)
            scores.append(1.0)  # no usable proposal: the lowest grade
            failures.append(f"{title['slug']}: no valid proposal ({error})")
            continue
        valid.append(True)
        source = {key: title[key] for key in ("name", "releaseYear", "synopsis", "cast")}
        reply = await services.chat.complete(
            JUDGE_PROMPT,
            json.dumps({"source": source, "proposal": result.proposal.model_dump()}),
            tier="large",
            agent="eval_judge",
            prompt_version="enrichment-judge.v1",
            json_output=True,
        )
        try:
            judgement = Judgement.model_validate_json(reply.text)
        except ValidationError as error:
            failures.append(f"{title['slug']}: unreadable judgement ({error.error_count()} errors)")
            continue
        score = (judgement.faithfulness + judgement.style) / 2
        scores.append(score)
        if score < 4:
            failures.append(f"{title['slug']}: {score} - {judgement.reason}")
    return SuiteResult(
        "enrichment_judge",
        JUDGED_TITLES,
        {"mean_score": mean(scores), "valid_proposal_rate": accuracy(valid)},
        failures=failures,
    )

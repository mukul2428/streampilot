"""The eval metrics, and sanity checks on the eval datasets (sizes, labels that can be met)."""

import pytest

from app.copilot.tools import AGENT_TOOLS, TOOLS
from app.workflows.vocabulary import GENRES
from evals.datasets import (
    copilot_cases,
    moderation_cases,
    search_cases,
    search_catalog,
    thresholds,
)
from evals.metrics import Counts, accuracy, mean, recall_at_k, reciprocal_rank


def test_recall_at_k_counts_relevant_items_in_the_top_k() -> None:
    ranked = ["a", "b", "c", "d"]
    assert recall_at_k(ranked, ["a"], 1) == 1
    assert recall_at_k(ranked, ["c", "x"], 2) == 0
    assert recall_at_k(ranked, ["c", "x"], 3) == 0.5
    with pytest.raises(ValueError, match="relevant"):
        recall_at_k(ranked, [], 3)


def test_reciprocal_rank_is_one_over_the_first_relevant_position() -> None:
    assert reciprocal_rank(["a", "b", "c"], ["a"]) == 1
    assert reciprocal_rank(["a", "b", "c"], ["c", "b"]) == 0.5
    assert reciprocal_rank(["a", "b"], ["z"]) == 0


def test_precision_and_recall_from_counts() -> None:
    counts = Counts()
    for expected, predicted in [(True, True), (True, False), (False, True), (False, False)]:
        counts = counts.add(expected=expected, predicted=predicted)
    assert (counts.precision, counts.recall) == (0.5, 0.5)
    assert Counts().precision == 1  # flagged nothing: no false alarms
    assert Counts().recall == 1  # nothing to find: nothing missed


def test_accuracy_and_mean() -> None:
    assert accuracy([True, False, True, True]) == 0.75
    assert mean([1.0, 0.5]) == 0.75
    assert (accuracy([]), mean([])) == (0, 0)


def test_the_datasets_are_large_enough() -> None:
    assert len(search_cases()) >= 50
    assert len(copilot_cases()) >= 30
    assert len(moderation_cases()) >= 30


def test_search_labels_name_catalog_titles() -> None:
    catalog = search_catalog()
    slugs = {title["slug"] for title in catalog}
    assert len(slugs) == len(catalog)
    assert all(set(title["genres"]) <= set(GENRES) for title in catalog)
    for case in search_cases():
        assert case.relevant, case.id
        assert set(case.relevant) <= slugs, case.id


def test_copilot_labels_name_real_agents_and_tools() -> None:
    for case in copilot_cases():
        assert set(case.agents) <= set(AGENT_TOOLS), case.id
        assert set(case.first_tools) <= set(TOOLS), case.id
        # The expected tool must be one that some expected agent is allowed to use.
        allowed = {
            tool for name, tools in AGENT_TOOLS.items() if name in case.agents for tool in tools
        }
        assert set(case.first_tools) <= allowed, case.id


def test_moderation_labels_are_valid() -> None:
    cases = moderation_cases()
    assert {case.verdict for case in cases} == {"PASS", "REVIEW", "BLOCK"}
    assert sum(case.needs_model for case in cases) >= 8


def test_every_threshold_names_a_known_metric() -> None:
    known = {
        "fast": {
            "search": {"recall_at_5", "recall_at_10", "mrr"},
            "moderation_rules": {
                "verdict_accuracy",
                "rule_accuracy",
                "attention_precision",
                "attention_recall",
                "block_precision",
                "block_recall",
            },
        },
        "llm": {
            "copilot_tools": {"routing_accuracy", "first_tool_accuracy"},
            "moderation_model": {
                "verdict_accuracy",
                "attention_precision",
                "attention_recall",
                "reader_only_recall",
                "model_checked_rate",
            },
            "enrichment_judge": {"mean_score", "valid_proposal_rate"},
        },
    }
    for group, suites in thresholds().items():
        for suite, metrics in suites.items():
            assert set(metrics) <= known[group][suite], f"{group}.{suite}"
            assert all(0 <= value <= 5 for value in metrics.values())

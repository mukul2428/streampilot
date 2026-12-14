"""Run the evals: `uv run python -m evals --suite fast` (from services/ai).

- Starts a throwaway Postgres + pgvector container (needs Docker), unless --database-url is
  given. The eval never touches the development database.
- `fast` needs no language model; `llm` uses LLM_PROVIDER / LLM_MODEL_* / OLLAMA_BASE_URL
  from the environment (default: Ollama with qwen3:4b-instruct).
- Prints each metric against its minimum in evals/thresholds.yaml, writes a JSON report and,
  in GitHub Actions, a summary table. Exits 1 if any metric is below its minimum.
"""

import argparse
import asyncio
import json
import os
import sys
from collections.abc import Awaitable, Callable, Iterator
from contextlib import contextmanager
from dataclasses import asdict
from pathlib import Path
from typing import Any

import psycopg

from app.config import Settings
from app.log_config import configure_logging
from app.services import Services, build_services
from evals.datasets import thresholds
from evals.suites import (
    SuiteResult,
    copilot_tools_suite,
    enrichment_judge_suite,
    moderation_model_suite,
    moderation_rules_suite,
    search_suite,
)

Suite = Callable[[Services], Awaitable[SuiteResult]]


async def _rules(_: Services) -> SuiteResult:
    return moderation_rules_suite()


SUITES: dict[str, dict[str, Suite]] = {
    "fast": {"search": search_suite, "moderation_rules": _rules},
    "llm": {
        "copilot_tools": copilot_tools_suite,
        "moderation_model": moderation_model_suite,
        "enrichment_judge": enrichment_judge_suite,
    },
}


@contextmanager
def throwaway_database() -> Iterator[str]:
    from testcontainers.community.postgres import PostgresContainer

    with PostgresContainer("pgvector/pgvector:pg16", driver=None) as postgres:
        url = postgres.get_connection_url()
        with psycopg.connect(url, autocommit=True) as connection:
            connection.execute("CREATE EXTENSION IF NOT EXISTS vector")
            connection.execute("CREATE SCHEMA IF NOT EXISTS ai")
            connection.execute("CREATE SCHEMA IF NOT EXISTS vectors")
        yield url


def settings_for(group: str, database_url: str) -> Settings:
    env = os.environ.get
    values: dict[str, Any] = {
        "database_url": database_url,
        "redis_url": "redis://localhost:6379/0",  # unused: the semantic cache is off
        "semantic_cache_ttl_sec": 0,
        "internal_token_secret": "evals-only-secret-of-at-least-32-characters",
        "catalog_url": "http://catalog.invalid",  # the evals pass titles in directly
        "embedding_provider": "local",
        "embedding_model": env("EMBEDDING_MODEL", "BAAI/bge-small-en-v1.5"),
        "embedding_dimensions": int(env("EMBEDDING_DIMENSIONS", "384")),
        "llm_provider": "fake",
        "log_level": "warning",
    }
    if group == "llm":
        values |= {
            "llm_provider": env("LLM_PROVIDER", "ollama"),
            "llm_model_large": env("LLM_MODEL_LARGE", "qwen3:4b-instruct"),
            "llm_model_small": env("LLM_MODEL_SMALL", "qwen3:4b-instruct"),
            "ollama_base_url": env("OLLAMA_BASE_URL", "http://localhost:11434"),
        }
    return Settings(_env_file=None, **values)  # never the developer's .env


def check(group: str, results: list[SuiteResult]) -> list[str]:
    """The metrics below their minimum, as readable lines."""
    minimums = thresholds().get(group, {})
    problems: list[str] = []
    for result in results:
        for metric, minimum in minimums.get(result.name, {}).items():
            value = result.metrics.get(metric)
            if value is None:
                problems.append(f"{result.name}.{metric}: not measured")
            elif value < minimum:
                problems.append(f"{result.name}.{metric}: {value:.3f} < {minimum}")
    return problems


def markdown(group: str, results: list[SuiteResult]) -> str:
    minimums = thresholds().get(group, {})
    lines = [
        f"## Evals: {group}",
        "",
        "| Suite | Metric | Score | Minimum | |",
        "|---|---|---|---|---|",
    ]
    for result in results:
        for metric, value in result.metrics.items():
            minimum = minimums.get(result.name, {}).get(metric)
            ok = "" if minimum is None else ("✅" if value >= minimum else "❌")
            shown_min = "" if minimum is None else f"{minimum}"
            lines.append(f"| {result.name} | {metric} | {value:.3f} | {shown_min} | {ok} |")
    for result in results:
        if result.failures:
            lines += [
                "",
                f"<details><summary>{result.name}: {len(result.failures)} misses</summary>",
                "",
                *[f"- {f}" for f in result.failures],
                "",
                "</details>",
            ]
    return "\n".join(lines) + "\n"


def print_results(results: list[SuiteResult]) -> None:
    for result in results:
        print(f"\n{result.name} ({result.cases} cases)")
        for metric, value in result.metrics.items():
            print(f"  {metric:<22} {value:.3f}")
        for kind, metrics in result.breakdown.items():
            shown = "  ".join(f"{name}={value:.2f}" for name, value in metrics.items())
            print(f"    {kind:<20} {shown}")
        for failure in result.failures:
            print(f"  - {failure}")


async def run(group: str, database_url: str, only: list[str] | None) -> list[SuiteResult]:
    services = await build_services(settings_for(group, database_url))
    try:
        if group == "llm" or "moderation_model" in (only or []):
            await services.guidelines.sync()
        return [
            await suite(services)
            for name, suite in SUITES[group].items()
            if only is None or name in only
        ]
    finally:
        await services.close()


def main() -> int:
    parser = argparse.ArgumentParser(prog="python -m evals", description=__doc__)
    parser.add_argument("--suite", choices=sorted(SUITES), default="fast")
    parser.add_argument("--only", nargs="*", help="run only these suites of the group")
    parser.add_argument("--database-url", help="an existing Postgres with pgvector")
    parser.add_argument("--report", type=Path, help="write the results as JSON here")
    parser.add_argument("--markdown", type=Path, help="write a Markdown summary here (PR comment)")
    args = parser.parse_args()

    configure_logging("evals", "warning")
    if args.database_url:
        results = asyncio.run(run(args.suite, args.database_url, args.only))
    else:
        with throwaway_database() as url:
            results = asyncio.run(run(args.suite, url, args.only))

    print_results(results)
    problems = check(args.suite, results)
    if args.report:
        args.report.write_text(json.dumps([asdict(r) for r in results], indent=2) + "\n")
    table = markdown(args.suite, results)
    if args.markdown:
        args.markdown.write_text(table)
    summary = os.environ.get("GITHUB_STEP_SUMMARY")
    if summary:
        with open(summary, "a") as file:
            file.write(table)
    if problems:
        print("\nBelow the minimum:", *problems, sep="\n  ")
        return 1
    print("\nAll metrics meet their minimums.")
    return 0


if __name__ == "__main__":
    sys.exit(main())

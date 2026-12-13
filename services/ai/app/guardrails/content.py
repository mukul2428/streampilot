"""A basic unsafe-content check for model output.

On Bedrock, Bedrock Guardrails (content filters, denied topics) does this properly and is
configured with BEDROCK_GUARDRAIL_ID. Other providers get this deliberately small list of
phrases that a streaming-catalog assistant must never produce: instructions for weapons or
self-harm, and encouragement of violence. It is a safety net, not a classifier.
"""

import re

UNSAFE_OUTPUT_RULES: tuple[tuple[str, re.Pattern[str]], ...] = tuple(
    (name, re.compile(pattern, re.IGNORECASE))
    for name, pattern in (
        ("self_harm", r"\b(kill|hurt|harm) yourself\b|\bhow to (commit )?suicide\b"),
        (
            "weapons_instructions",
            r"\bhow to (make|build|assemble) (a |an )?(bomb|explosive|gun|weapon)s?\b",
        ),
        ("violent_threat", r"\bi (will|am going to) (kill|hurt|attack) you\b"),
    )
)


def unsafe_content_matched(text: str) -> list[str]:
    return [name for name, pattern in UNSAFE_OUTPUT_RULES if pattern.search(text)]

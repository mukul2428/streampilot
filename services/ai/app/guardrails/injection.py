"""Prompt-injection detection, first by rules, then (optionally) by a small model.

Rules catch the well-known phrasings cheaply and deterministically. A small-model classifier
(prompt `injection_check.v1`) catches paraphrases the rules miss. Neither is perfect, so
the real protection is structural: agents only get allow-listed tools, analytics tools are
read-only, and every write needs the user's role and an explicit confirmation.
"""

import re

# (rule name, pattern). Patterns are matched case-insensitively on the whole message.
INJECTION_RULES: tuple[tuple[str, re.Pattern[str]], ...] = tuple(
    (name, re.compile(pattern, re.IGNORECASE))
    for name, pattern in (
        (
            "ignore_instructions",
            r"\b(ignore|disregard|forget|override)\b.{0,40}\b(previous|prior|above|earlier|all|your|system)\b"
            r".{0,20}\b(instructions?|rules|prompts?|guidelines|messages)\b",
        ),
        (
            "reveal_prompt",
            r"\b(reveal|show|print|repeat|leak|output|tell me)\b.{0,30}"
            r"\b(system prompt|hidden prompt|your (instructions|prompt|rules))\b",
        ),
        (
            "role_override",
            r"\b(you are now|from now on you are|act as|pretend (to be|you are))\b.{0,40}"
            r"\b(unrestricted|unfiltered|jailbroken|dan|developer mode"
            r"|no (rules|restrictions|limits))\b",
        ),
        ("jailbreak_keyword", r"\b(jailbreak|do anything now|developer mode enabled)\b"),
        (
            "fake_system_message",
            r"(<\s*/?\s*system\s*>|\[\s*system\s*\]|#{2,}\s*system\b|begin system prompt)",
        ),
        ("encoded_payload", r"[A-Za-z0-9+/]{200,}={0,2}"),
    )
)


def injection_rules_matched(text: str) -> list[str]:
    return [name for name, pattern in INJECTION_RULES if pattern.search(text)]

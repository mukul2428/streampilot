"""PII detection and redaction with a small, explainable set of patterns.

Used on copilot input (before anything reaches a model or a log), on model output, and on
tool results. Production would add a trained detector (e.g. Microsoft Presidio); patterns
catch the common, well-structured cases: emails, phone numbers, card numbers (Luhn-checked),
Indian Aadhaar and PAN numbers, US SSNs and IP addresses.
"""

import re
from collections.abc import Callable
from dataclasses import dataclass


def _luhn_ok(digits: str) -> bool:
    """Card numbers end with a check digit (the Luhn algorithm); random digit runs rarely pass."""
    total = 0
    for index, char in enumerate(reversed(digits)):
        value = int(char)
        if index % 2 == 1:
            value = value * 2 - 9 if value > 4 else value * 2
        total += value
    return total % 10 == 0


def _digits(text: str) -> str:
    return re.sub(r"\D", "", text)


@dataclass(frozen=True)
class PiiRule:
    name: str
    pattern: re.Pattern[str]
    accept: Callable[[str], bool] = lambda _: True  # extra check on the matched text


# Order matters: longer, more specific patterns first, so a card number is not also
# reported as a phone number.
RULES: tuple[PiiRule, ...] = (
    PiiRule("EMAIL", re.compile(r"\b[\w.+-]+@[\w-]+(?:\.[\w-]+)+\b")),
    PiiRule(
        "CARD",
        re.compile(r"\b(?:\d[ -]?){12,18}\d\b"),
        lambda text: 13 <= len(_digits(text)) <= 19 and _luhn_ok(_digits(text)),
    ),
    PiiRule("AADHAAR", re.compile(r"\b[2-9]\d{3}[ -]?\d{4}[ -]?\d{4}\b")),
    PiiRule("PAN", re.compile(r"\b[A-Z]{5}\d{4}[A-Z]\b")),
    PiiRule("SSN", re.compile(r"\b\d{3}-\d{2}-\d{4}\b")),
    PiiRule(
        "PHONE",
        re.compile(r"(?<![\w-])\+?\d[\d ()-]{8,}\d\b"),
        lambda text: 10 <= len(_digits(text)) <= 13,
    ),
    PiiRule(
        "IP_ADDRESS",
        re.compile(r"\b(?:(?:25[0-5]|2[0-4]\d|1?\d?\d)\.){3}(?:25[0-5]|2[0-4]\d|1?\d?\d)\b"),
    ),
)


@dataclass(frozen=True)
class Redaction:
    text: str
    found: list[str]  # rule names, e.g. ["EMAIL", "PHONE"]; never the values themselves


def redact_pii(text: str) -> Redaction:
    found: list[str] = []
    for rule in RULES:

        def replace(match: re.Match[str], rule: PiiRule = rule) -> str:
            if not rule.accept(match.group(0)):
                return match.group(0)
            found.append(rule.name)
            return f"[{rule.name}]"

        text = rule.pattern.sub(replace, text)
    return Redaction(text, list(dict.fromkeys(found)))

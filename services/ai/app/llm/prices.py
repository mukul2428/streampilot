"""Model prices for cost tracking, in USD per 1 million tokens.

Prices change: check the provider's pricing page before relying on a report, and add or
override entries with MODEL_PRICES_JSON instead of editing code for chat models, whose
ids come from the environment. A model with no price costs 0 and is logged once.
"""

import json
from dataclasses import dataclass

import structlog

log = structlog.get_logger(__name__)


@dataclass(frozen=True)
class ModelPrice:
    input_per_million: float
    output_per_million: float = 0.0


# Published list prices for the embedding models in the spec (on-demand, us-east-1).
DEFAULT_PRICES: dict[str, ModelPrice] = {
    "amazon.titan-embed-text-v2:0": ModelPrice(0.02),
    "text-embedding-3-small": ModelPrice(0.02),
    "text-embedding-3-large": ModelPrice(0.13),
}

# Runs on this machine: no per-token charge.
FREE_PROVIDERS = {"local", "ollama", "fake"}


class PriceTable:
    def __init__(self, overrides_json: str | None = None) -> None:
        self._prices = dict(DEFAULT_PRICES)
        self._unknown_logged: set[str] = set()
        if overrides_json:
            for model, price in json.loads(overrides_json).items():
                self._prices[model] = ModelPrice(
                    float(price["input"]), float(price.get("output", 0.0))
                )

    def cost_usd(self, provider: str, model: str, input_tokens: int, output_tokens: int) -> float:
        if provider in FREE_PROVIDERS:
            return 0.0
        price = self._prices.get(model)
        if price is None:
            if model not in self._unknown_logged:
                self._unknown_logged.add(model)
                log.warning("model_price_unknown", model=model, hint="set MODEL_PRICES_JSON")
            return 0.0
        return (
            input_tokens * price.input_per_million + output_tokens * price.output_per_million
        ) / 1_000_000

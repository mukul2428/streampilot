"""Prompts live in versioned files (name.vN.md) so a change is reviewable and every model
call records which version produced it (ai.llm_call.prompt_version)."""

from dataclasses import dataclass
from importlib import resources


@dataclass(frozen=True)
class Prompt:
    name: str
    version: str
    text: str

    @property
    def id(self) -> str:
        return f"{self.name}.{self.version}"


def load_prompt(name: str, version: str) -> Prompt:
    text = resources.files("app.prompts").joinpath(f"{name}.{version}.md").read_text("utf-8")
    return Prompt(name, version, text)


def all_prompts() -> list[Prompt]:
    """Every prompt file in this package (name.vN.md), for the prompt registry."""
    prompts: list[Prompt] = []
    for entry in resources.files("app.prompts").iterdir():
        parts = entry.name.rsplit(".", 2)
        if len(parts) == 3 and parts[2] == "md" and parts[1].startswith("v"):
            prompts.append(Prompt(parts[0], parts[1], entry.read_text("utf-8")))
    return sorted(prompts, key=lambda prompt: prompt.id)

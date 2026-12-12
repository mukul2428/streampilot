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

"""The ops copilot: a supervisor routes each question to one specialist agent, and the agent
answers with its own allow-listed tools.

    guard_input --(blocked)--> END
         |
     supervisor          small model, JSON {"agent": ...}; keyword rules if it fails
         |
       agent  <-------+  large model with the agent's tools bound
         |            |
         +--(tool calls, budget left)--> tools --+   max 6 tool calls per question;
         |                                           writes wait for the user (interrupt)
    guard_output -> END

State is checkpointed in Postgres per thread, so a conversation continues across requests
and a pending confirmation survives a restart. The graph emits custom stream events
(route, tool_call, tool_result, blocked) through LangGraph's stream writer; model tokens
come from the "messages" stream mode.
"""

import json
import re
import time
from collections.abc import Sequence
from contextlib import suppress
from typing import Annotated, Any, TypedDict, cast

import structlog
from langchain_core.messages import (
    AIMessage,
    AnyMessage,
    BaseMessage,
    HumanMessage,
    SystemMessage,
    ToolMessage,
)
from langchain_core.runnables import RunnableConfig
from langgraph.checkpoint.base import BaseCheckpointSaver
from langgraph.config import get_stream_writer
from langgraph.graph import END, START, StateGraph
from langgraph.graph.message import add_messages
from langgraph.types import interrupt

from app.auth import ROLES, Principal, Role
from app.copilot.tools import AGENT_TOOLS, TOOLS, AgentName, ToolDeps, run_tool
from app.guardrails.service import BLOCKED_REPLY, Guardrails, Who
from app.llm.chat import Chat, message_text
from app.prompts import load_prompt

log = structlog.get_logger(__name__)

SUPERVISOR_PROMPT = load_prompt("copilot_supervisor", "v1")
AGENT_PROMPT = load_prompt("copilot_agent", "v1")
MAX_TOOL_RESULT_CHARS = 6000
HISTORY_TURNS = 3  # earlier questions kept in the model's context

AGENT_ROLES: dict[AgentName, str] = {
    "search": "catalog search. Find titles and describe them.",
    "analytics": "playback analytics and AI usage. Report numbers exactly as the tools give them.",
    "metadata": "metadata. Propose synopses, genres, moods and tags; change tags when asked.",
    "moderation": "moderation. Check titles against the editorial guidelines and flag problems.",
}

# Fallback routing when the supervisor model fails or answers nonsense.
KEYWORDS: list[tuple[AgentName, re.Pattern[str]]] = [
    (
        "analytics",
        re.compile(
            r"\b(error|errors|analytics|views?|starts?|plays?|playback|completion|rebuffer\w*|startup|cost|spend|usage|tokens?|cache)\b"
        ),
    ),
    (
        "moderation",
        re.compile(
            r"\b(moderat\w*|guideline\w*|rating|rated|maturity|appropriate|flag\w*|policy|standards?)\b"
        ),
    ),
    (
        "metadata",
        re.compile(
            r"\b(synopsis|metadata|tags?|genres?|moods?|enrich\w*|propos\w*|rewrite|describe)\b"
        ),
    ),
]


def route_by_keywords(text: str) -> AgentName:
    lower = text.lower()
    for agent, pattern in KEYWORDS:
        if pattern.search(lower):
            return agent
    return "search"


class CopilotState(TypedDict, total=False):
    messages: Annotated[list[AnyMessage], add_messages]
    agent: AgentName
    tool_calls_used: int
    citations: list[dict[str, str]]
    blocked: bool
    answer: str


def principal_from(config: RunnableConfig) -> Principal:
    """The caller, passed per run (never stored in the checkpoint)."""
    configurable = config.get("configurable", {})
    roles: tuple[Role, ...] = tuple(
        role for role in ROLES if role in str(configurable.get("roles", "")).split(",")
    )
    return Principal(str(configurable["user_id"]), str(configurable.get("username", "")), roles)


def who_from(config: RunnableConfig) -> Who:
    configurable = config.get("configurable", {})
    return Who(str(configurable.get("user_id")), str(configurable.get("thread_id")))


def recent_history(
    messages: Sequence[BaseMessage], turns: int = HISTORY_TURNS
) -> list[BaseMessage]:
    """The last few questions with everything after them. Starting at a question keeps every
    tool result next to the tool call it answers, which providers require."""
    starts = [i for i, message in enumerate(messages) if isinstance(message, HumanMessage)]
    return list(messages[starts[-turns] :] if len(starts) >= turns else messages)


def last_question(messages: Sequence[BaseMessage]) -> str:
    return next((message_text(m) for m in reversed(messages) if isinstance(m, HumanMessage)), "")


def _emit(event: dict[str, Any]) -> None:
    with suppress(RuntimeError):  # not streaming (e.g. a plain ainvoke in tests)
        get_stream_writer()(event)


class CopilotGraph:
    def __init__(
        self,
        chat: Chat,
        guardrails: Guardrails,
        deps: ToolDeps,
        checkpointer: BaseCheckpointSaver[Any],
        *,
        max_tool_calls: int,
    ) -> None:
        self._chat = chat
        self._guardrails = guardrails
        self._deps = deps
        self._max_tool_calls = max_tool_calls
        self.graph = self._build().compile(checkpointer=checkpointer)

    def _build(self) -> StateGraph[CopilotState]:
        graph = StateGraph(CopilotState)
        graph.add_node("guard_input", self._guard_input)
        graph.add_node("supervisor", self._supervisor)
        graph.add_node("agent", self._agent)
        graph.add_node("tools", self._tools)
        graph.add_node("guard_output", self._guard_output)
        graph.add_edge(START, "guard_input")
        graph.add_conditional_edges(
            "guard_input", lambda s: END if s.get("blocked") else "supervisor", ["supervisor", END]
        )
        graph.add_edge("supervisor", "agent")
        graph.add_conditional_edges("agent", self._after_agent, ["tools", "guard_output"])
        graph.add_edge("tools", "agent")
        graph.add_edge("guard_output", END)
        return graph

    # ----- nodes -----------------------------------------------------------------------------

    async def _guard_input(self, state: CopilotState, config: RunnableConfig) -> CopilotState:
        question = state["messages"][-1]
        verdict = await self._guardrails.check_input(message_text(question), who_from(config))
        reset: CopilotState = {
            "citations": [],
            "tool_calls_used": 0,
            "answer": "",
            "blocked": False,
        }
        if not verdict.allowed:
            _emit({"type": "blocked", "reasons": verdict.reasons})
            return {
                **reset,
                "blocked": True,
                "answer": BLOCKED_REPLY,
                "messages": [AIMessage(BLOCKED_REPLY)],
            }
        if verdict.text != message_text(question):  # PII redacted: the model sees the redacted text
            return {**reset, "messages": [HumanMessage(verdict.text, id=question.id)]}
        return reset

    async def _supervisor(self, state: CopilotState, config: RunnableConfig) -> CopilotState:
        question = last_question(state["messages"])
        agent: AgentName | None = None
        try:
            reply = await self._chat.complete(
                SUPERVISOR_PROMPT.text,
                question,
                tier="small",
                agent="copilot_supervisor",
                prompt_version=SUPERVISOR_PROMPT.id,
                json_output=True,
                cache=True,
            )
            choice = json.loads(reply.text).get("agent")
            if choice in AGENT_TOOLS:
                agent = cast(AgentName, choice)
        except Exception as error:
            log.warning("supervisor_fallback", error=str(error))
        routed_by = "model" if agent else "keywords"
        agent = agent or route_by_keywords(question)
        _emit({"type": "route", "agent": agent, "by": routed_by})
        return {"agent": agent}

    async def _agent(self, state: CopilotState, config: RunnableConfig) -> CopilotState:
        models = self._chat.require()
        agent = state["agent"]
        budget = self._max_tool_calls - state.get("tool_calls_used", 0)
        system = AGENT_PROMPT.text.replace("{role}", AGENT_ROLES[agent])
        if budget > 0:
            model: Any = models.model("large").bind_tools(
                [TOOLS[n].schema() for n in AGENT_TOOLS[agent]]
            )
        else:
            model = models.model("large")
            system += "\nThe tool budget is used up: answer now with what you have."
        started = time.perf_counter()
        message = await model.ainvoke(
            [SystemMessage(system), *recent_history(state["messages"])], config
        )
        await self._chat.record(
            message,
            tier="large",
            agent=f"copilot_{agent}",
            prompt_version=AGENT_PROMPT.id,
            started=started,
            input_preview=last_question(state["messages"]),
            trace_id=str(config.get("configurable", {}).get("thread_id")),
        )
        return {"messages": [message]}

    def _after_agent(self, state: CopilotState) -> str:
        last = state["messages"][-1]
        has_calls = isinstance(last, AIMessage) and bool(last.tool_calls)
        budget_left = state.get("tool_calls_used", 0) < self._max_tool_calls
        return "tools" if has_calls and budget_left else "guard_output"

    async def _tools(self, state: CopilotState, config: RunnableConfig) -> CopilotState:
        message = cast(AIMessage, state["messages"][-1])
        allowed = AGENT_TOOLS[state["agent"]]
        used = state.get("tool_calls_used", 0)
        budget = self._max_tool_calls - used
        calls, over_budget = message.tool_calls[:budget], message.tool_calls[budget:]

        # Human in the loop: ask before any write. interrupt() pauses here and saves the state;
        # on resume this node starts again and interrupt() returns the user's decision, so
        # nothing in this node has run twice.
        writes = [c for c in calls if c["name"] in allowed and TOOLS[c["name"]].writes]
        declined: set[str] = set()
        if writes:
            decision = interrupt(
                {
                    "actions": [
                        {"toolCallId": c["id"], "tool": c["name"], "args": c["args"]}
                        for c in writes
                    ]
                }
            )
            if not (isinstance(decision, dict) and decision.get("approved") is True):
                declined = {str(c["id"]) for c in writes}

        principal, who = principal_from(config), who_from(config)
        results: list[AnyMessage] = []
        citations = list(state.get("citations", []))
        for call in calls:
            call_id = str(call["id"])
            _emit({"type": "tool_call", "id": call_id, "tool": call["name"], "args": call["args"]})
            if call_id in declined:
                content, ok = (
                    json.dumps(
                        {
                            "error": {
                                "code": "USER_DECLINED",
                                "message": "The user declined this change",
                            }
                        }
                    ),
                    False,
                )
            else:
                outcome = await run_tool(
                    call["name"], call["args"], self._deps, principal, allowed=allowed
                )
                content, ok = outcome.content, outcome.ok
                for citation in outcome.citations:
                    if citation.to_json() not in citations:
                        citations.append(citation.to_json())
            content = await self._guardrails.check_tool_output(call["name"], content, who)
            _emit({"type": "tool_result", "id": call_id, "tool": call["name"], "ok": ok})
            results.append(
                ToolMessage(
                    content[:MAX_TOOL_RESULT_CHARS], tool_call_id=call_id, name=call["name"]
                )
            )
        for call in over_budget:
            results.append(
                ToolMessage(
                    json.dumps(
                        {
                            "error": {
                                "code": "TOOL_BUDGET_EXHAUSTED",
                                "message": "No more tool calls",
                            }
                        }
                    ),
                    tool_call_id=str(call["id"]),
                    name=call["name"],
                )
            )
        return {"messages": results, "tool_calls_used": used + len(calls), "citations": citations}

    async def _guard_output(self, state: CopilotState, config: RunnableConfig) -> CopilotState:
        last = state["messages"][-1]
        text = message_text(last).strip() or "I could not find an answer to that."
        verdict = await self._guardrails.check_output(text, who_from(config))
        update: CopilotState = {"answer": verdict.text}
        # Replace the stored reply when the guard changed it, or when it still asks for tools
        # (budget used up): a tool call without a result would break the next turn.
        if verdict.text != message_text(last) or (isinstance(last, AIMessage) and last.tool_calls):
            update["messages"] = [AIMessage(verdict.text, id=last.id)]
        return update

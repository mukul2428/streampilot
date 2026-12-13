"""Copilot conversations: threads, ownership, streaming events and the saved transcript.

A run of the graph is turned into a sequence of events (also the SSE event names):

    thread                {threadId}                       first, always
    route                 {agent, by}                      which specialist answers
    tool_call             {id, tool, args}
    tool_result           {id, tool, ok}
    token                 {text}                           live preview of the reply
    confirmation_required {actions: [{toolCallId, tool, args}]}   waiting for the user
    blocked               {reasons}                        a guardrail stopped the question
    answer                {text}                           the checked final reply
    citations             {items: [{kind, id, label}]}
    done                  {}
    error                 {code, message}

Tokens are a preview: the output guardrail runs after the model finishes, so clients show
the `answer` text as the final reply.
"""

from collections.abc import AsyncIterator
from dataclasses import dataclass
from typing import Any

import structlog
from langchain_core.messages import AIMessageChunk, HumanMessage
from langchain_core.runnables import RunnableConfig
from langgraph.types import Command
from psycopg.rows import dict_row
from psycopg.types.json import Jsonb
from psycopg_pool import AsyncConnectionPool

from app.auth import Principal
from app.copilot.graph import CopilotGraph
from app.errors import DomainError
from app.llm.chat import Chat, message_text

log = structlog.get_logger(__name__)

Event = tuple[str, dict[str, Any]]


@dataclass(frozen=True)
class Thread:
    id: str
    title: str


class CopilotService:
    def __init__(self, pool: AsyncConnectionPool, chat: Chat, graph: CopilotGraph | None) -> None:
        self._pool = pool
        self._chat = chat
        self._graph = graph

    def _require_graph(self) -> CopilotGraph:
        if self._graph is None or not self._chat.available:
            raise DomainError(
                "COPILOT_UNAVAILABLE",
                "The copilot needs a language model (set LLM_PROVIDER, e.g. ollama)",
                503,
            )
        return self._graph

    # ----- threads ---------------------------------------------------------------------------

    async def open_thread(
        self, principal: Principal, thread_id: str | None, message: str
    ) -> Thread:
        """The caller's thread (404 if it is not theirs), or a new one titled by `message`."""
        self._require_graph()
        if thread_id is None:
            async with self._pool.connection() as connection:
                row = await (
                    await connection.execute(
                        "INSERT INTO ai.chat_thread (user_id, title) VALUES (%s, %s) "
                        "RETURNING id::text",
                        (principal.user_id, " ".join(message.split())[:80]),
                    )
                ).fetchone()
            if row is None:  # INSERT ... RETURNING always returns a row
                raise RuntimeError("insert returned no row")
            return Thread(row[0], message[:80])
        thread = await self._owned_thread(principal, thread_id)
        if await self.pending_confirmation(principal, thread.id) is not None:
            raise DomainError(
                "CONFIRMATION_PENDING", "Confirm or decline the pending change first", 409
            )
        return thread

    async def _owned_thread(self, principal: Principal, thread_id: str) -> Thread:
        async with self._pool.connection() as connection:
            row = await (
                await connection.execute(
                    "SELECT id::text, title FROM ai.chat_thread WHERE id = %s AND user_id = %s",
                    (thread_id, principal.user_id),
                )
            ).fetchone()
        if row is None:  # someone else's thread looks the same as a missing one
            raise DomainError("THREAD_NOT_FOUND", "No such conversation", 404)
        return Thread(row[0], row[1])

    async def threads(self, principal: Principal, limit: int = 30) -> list[dict[str, Any]]:
        async with (
            self._pool.connection() as connection,
            connection.cursor(row_factory=dict_row) as cursor,
        ):
            await cursor.execute(
                "SELECT id::text AS id, title, created_at, updated_at FROM ai.chat_thread "
                "WHERE user_id = %s ORDER BY updated_at DESC LIMIT %s",
                (principal.user_id, limit),
            )
            return list(await cursor.fetchall())

    async def messages(self, principal: Principal, thread_id: str) -> list[dict[str, Any]]:
        await self._owned_thread(principal, thread_id)
        async with (
            self._pool.connection() as connection,
            connection.cursor(row_factory=dict_row) as cursor,
        ):
            await cursor.execute(
                "SELECT id::text AS id, role, content, tool_calls, citations, created_at "
                "FROM ai.chat_message WHERE thread_id = %s ORDER BY created_at, id",
                (thread_id,),
            )
            return list(await cursor.fetchall())

    async def pending_confirmation(
        self, principal: Principal, thread_id: str
    ) -> dict[str, Any] | None:
        graph = self._require_graph()
        snapshot = await graph.graph.aget_state(self._config(principal, thread_id))
        for pending in snapshot.interrupts:
            value: dict[str, Any] = pending.value
            return value
        return None

    # ----- runs ------------------------------------------------------------------------------

    async def ask(self, principal: Principal, thread: Thread, message: str) -> AsyncIterator[Event]:
        await self._save(thread.id, "user", message)
        async for event in self._run(principal, thread, {"messages": [HumanMessage(message)]}):
            yield event

    async def confirmable_thread(self, principal: Principal, thread_id: str) -> Thread:
        """The thread, if it is the caller's and a change in it waits for confirmation.
        Checked before streaming starts, so failures are ordinary JSON errors."""
        thread = await self._owned_thread(principal, thread_id)
        if await self.pending_confirmation(principal, thread.id) is None:
            raise DomainError("NOTHING_TO_CONFIRM", "No change is waiting for confirmation", 409)
        return thread

    async def resume(
        self, principal: Principal, thread: Thread, approved: bool
    ) -> AsyncIterator[Event]:
        async for event in self._run(principal, thread, Command(resume={"approved": approved})):
            yield event

    def _config(self, principal: Principal, thread_id: str) -> RunnableConfig:
        return {
            "configurable": {
                "thread_id": thread_id,
                "user_id": principal.user_id,
                "username": principal.username,
                "roles": ",".join(principal.roles),
            },
            "recursion_limit": 40,
        }

    async def _run(
        self, principal: Principal, thread: Thread, graph_input: Any
    ) -> AsyncIterator[Event]:
        graph = self._require_graph()
        config = self._config(principal, thread.id)
        yield "thread", {"threadId": thread.id, "title": thread.title}
        tool_calls: list[dict[str, Any]] = []
        try:
            parts: AsyncIterator[Any] = graph.graph.astream(
                graph_input, config, stream_mode=["messages", "custom"]
            )
            # With several stream modes each part is a (mode, payload) pair.
            async for mode, chunk in parts:
                if mode == "custom":
                    event = dict(chunk)
                    kind = str(event.pop("type"))
                    if kind == "tool_call":
                        tool_calls.append({"tool": event["tool"], "args": event["args"]})
                    yield kind, event
                elif mode == "messages":
                    message, metadata = chunk
                    if metadata.get("langgraph_node") == "agent" and isinstance(
                        message, AIMessageChunk
                    ):
                        text = message_text(message)
                        if text:
                            yield "token", {"text": text}
            snapshot = await graph.graph.aget_state(config)
        except Exception as error:
            log.exception("copilot_run_failed", thread_id=thread.id)
            yield "error", {"code": "COPILOT_FAILED", "message": type(error).__name__}
            return

        if snapshot.interrupts:
            yield "confirmation_required", dict(snapshot.interrupts[0].value)
            yield "done", {}
            return
        answer = str(snapshot.values.get("answer") or "")
        citations = list(snapshot.values.get("citations") or [])
        yield "answer", {"text": answer}
        yield "citations", {"items": citations}
        await self._save(thread.id, "assistant", answer, tool_calls, citations)
        yield "done", {}

    async def _save(
        self,
        thread_id: str,
        role: str,
        content: str,
        tool_calls: list[dict[str, Any]] | None = None,
        citations: list[dict[str, str]] | None = None,
    ) -> None:
        async with self._pool.connection() as connection:
            await connection.execute(
                "INSERT INTO ai.chat_message (thread_id, role, content, tool_calls, citations) "
                "VALUES (%s, %s, %s, %s, %s)",
                (thread_id, role, content, Jsonb(tool_calls or []), Jsonb(citations or [])),
            )
            await connection.execute(
                "UPDATE ai.chat_thread SET updated_at = now() WHERE id = %s", (thread_id,)
            )

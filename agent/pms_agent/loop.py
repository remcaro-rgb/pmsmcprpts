"""The Claude tool-use loop: streams one chat turn and runs tool calls on the MCP server."""

import asyncio
import base64
import json
import logging
from collections.abc import AsyncIterator
from contextlib import aclosing
from dataclasses import dataclass, field
from typing import Any

import anthropic
from mcp.client import Client
from mcp.client.streamable_http import streamable_http_client
from mcp.shared._httpx_utils import create_mcp_http_client

from . import genui
from .ai_settings import AiConfig, AiSettings
from .api_log import ApiLog, Call, reason
from .config import Settings
from .conversations import Conversation
from .prompts import (HOTEL_PROMPT, INTERFACE_PROMPT, LANGUAGE_PROMPTS, LAST_STEPS_NOTE, MESSAGES, OUT_OF_STEPS_NOTE,
                      PERIOD_PROMPT, PERIODS, SCHEDULED_PROMPT, SYSTEM_PROMPT, TASKS_PROMPT, TEST_PROMPT, strip_suggestions)

log = logging.getLogger(__name__)

MAX_TOOL_RESULT_CHARS = 60_000
PREVIEW_ROWS_FOR_UI = 50
# Tools whose pictures the model looks at. A chart's picture is for other apps: the model knows its data.
TOOLS_WITH_PICTURES = {"read_uploaded_file"}
MAX_JSON_RETRIES = 2
LAST_STEPS = 5  # when this many steps are left, the model is told to finish
TEST_TIMEOUT = 60.0
# Blocks a declining model produced before a mid-output fallback; they must not be echoed back.
DROP_BEFORE_FALLBACK = {"thinking", "redacted_thinking", "tool_use"}

Event = dict[str, Any]


class ToolFailure(Exception):
    """A local tool's failure the model can fix by asking the user; its message goes back to it."""


@dataclass(frozen=True)
class ToolContext:
    """What a local tool knows about the turn it's called in."""
    user: str | None
    language: str = "en"
    hotel: str | None = None
    timezone: str | None = None  # the user's (IANA name), as their browser says
    messages: list[dict[str, Any]] = field(default_factory=list)  # the conversation so far


def _event(kind: str, /, **data: Any) -> Event:
    return {"event": kind, "data": data}


def service_bearer(token: str, user: str | None) -> str:
    """The MCP service token, plus the signed-in website user it acts for (base64url email)."""
    if not user:
        return token
    return f"{token}:{base64.urlsafe_b64encode(user.encode()).decode().rstrip('=')}"


def _error_message(e: BaseException) -> str:
    while isinstance(e, BaseExceptionGroup) and len(e.exceptions) == 1:
        e = e.exceptions[0]
    if isinstance(e, anthropic.APIError):
        status = getattr(e, "status_code", None)
        return f"Claude API error (HTTP {status})." if status else "Claude API error. Please try again."
    if isinstance(e, TypeError) and "authentication" in str(e):
        return ("No Anthropic credentials configured: set ANTHROPIC_API_KEY for the agent service, or an API key in "
                "the Admin page.")
    return "An internal error occurred while processing the request."


def echo_content(content: list[Any]) -> list[dict[str, Any]]:
    """Assistant content to append to history, as plain dicts.

    Everything is kept unchanged, except that after a mid-output fallback the declined
    model's thinking and tool_use blocks before the last `fallback` marker are dropped.
    """
    blocks = [b.model_dump(exclude_none=True) for b in content]
    boundary = max((i for i, b in enumerate(blocks) if b["type"] == "fallback"), default=-1)
    return [b for i, b in enumerate(blocks)
            if b["type"] != "fallback" and not (i < boundary and b["type"] in DROP_BEFORE_FALLBACK)]


def tool_definitions(mcp_tools) -> list[dict[str, Any]]:
    return [
        {
            "name": t.name,
            "description": t.description or "",
            "input_schema": t.input_schema,
            # Stream tool inputs as generated; the MCP server validates them.
            "eager_input_streaming": True,
        }
        for t in mcp_tools
    ]


def _ui_result(structured: Any) -> Any:
    """Trim a tool's structured result for the browser (tables get a short preview)."""
    if isinstance(structured, dict) and isinstance(structured.get("rows"), list):
        return {**structured, "rows": structured["rows"][:PREVIEW_ROWS_FOR_UI]}
    return structured


class ChatAgent:
    def __init__(self, settings: Settings, client: anthropic.AsyncAnthropic, mcp_target: Any = None,
                 ai: AiSettings | None = None, local_tools: Any = None, calls: ApiLog | None = None):
        self.settings = settings
        # Tools that run here instead of on the MCP server (tasks.py): `definitions()` and
        # `async call(name, args, context)`, which raises ToolFailure.
        self.local_tools = local_tools
        # The client, model and effort of each turn (an administrator can change them).
        self.ai = ai or AiSettings(settings, client)
        self.calls = calls or ApiLog()
        # A URL, or an in-process MCPServer (tests).
        self.mcp_target = mcp_target or settings.mcp_url

    def _mcp(self, user: str | None = None) -> Client:
        target = self.mcp_target
        if isinstance(target, str) and self.settings.mcp_token:
            http = create_mcp_http_client(headers={"Authorization": f"Bearer {service_bearer(self.settings.mcp_token, user)}"})
            target = streamable_http_client(target, http_client=http)
        return Client(target)

    def _request(self, ai: AiConfig, system: str, tools: list[dict], messages: list[dict]) -> dict[str, Any]:
        params: dict[str, Any] = {
            "model": ai.model,
            "max_tokens": self.settings.max_tokens,
            "system": system,
            "tools": tools,
            "messages": messages,
            # Thinking blocks are only valid after the exact system prompt and tools they were made with,
            # and both can change within a conversation (the hotel, period or language picked, a new
            # version of the tools). Newer models refuse the whole request then; drop_block answers
            # without those blocks instead.
            "thinking": {"type": "adaptive", "display": "summarized",
                         "block_binding": {"prefix_mismatch_behavior": "drop_block"}},
            "output_config": {"effort": ai.effort},
            "cache_control": {"type": "ephemeral"},
            "betas": ["thinking-binding-controls-2026-08-01"],
        }
        # Haiku models have no server-side refusal fallback; the parameter would be rejected.
        if self.settings.server_fallbacks and not ai.model.startswith("claude-haiku"):
            params["betas"].append("server-side-fallback-2026-07-01")
            params["fallbacks"] = "default"
        return params

    async def run_turn(self, conv: Conversation, user_text: str, user: str | None = None,
                       language: str = "en", hotel: str | None = None,
                       period: str | None = None, timezone: str | None = None,
                       scheduled: bool = False, shown: str | None = None) -> AsyncIterator[Event]:
        """Run one user turn, yielding UI events. The caller must hold conv.lock.

        `scheduled`: a scheduled task running by itself, which can't schedule or change others, and
        whose answer is a message, with no interface to draw. `shown`: what the user wrote, when
        `user_text` has notes for the model too (for the log of calls).

        History is only kept when the turn completes; on refusal, error or disconnect it is
        rolled back to where the turn started (only the tail is removed, never earlier turns).
        """
        # The model and effort are the same for the whole turn, even if they're changed meanwhile.
        call = self.calls.start(self.ai.current(), "task" if scheduled else "chat", user, hotel, shown or user_text)
        said: list[str] = []
        failure = MESSAGES[language]["stopped"]  # unless it ends some other way
        start = len(conv.messages)
        conv.messages.append({"role": "user", "content": user_text})
        completed = False
        try:
            async with self._mcp(user) as mcp:
                # Errors are caught inside the client's context: raised through it they
                # would arrive wrapped in an ExceptionGroup by its task group.
                try:
                    tools = tool_definitions((await mcp.list_tools()).tools)
                    local = self.local_tools if user and not scheduled else None
                    if local:
                        tools += local.definitions()
                    if not scheduled:
                        tools.append({**genui.TOOL, "eager_input_streaming": True})
                    system = (SYSTEM_PROMPT + ("" if scheduled else INTERFACE_PROMPT) + LANGUAGE_PROMPTS[language]
                              + ("\n" + mcp.instructions if mcp.instructions else "")
                              + (HOTEL_PROMPT.format(hotel=hotel.upper()) if hotel else "")
                              + (PERIOD_PROMPT.format(period=PERIODS.get(period, period)) if period else "")
                              + (TASKS_PROMPT if local else "") + (SCHEDULED_PROMPT if scheduled else ""))
                    context = ToolContext(user, language, hotel, timezone, conv.messages)
                    # Closed at once when the user stops the answer, so what it used is counted.
                    async with aclosing(self._loop(conv, mcp, system, tools, MESSAGES[language], call, local,
                                                   context, answer_at_limit=not scheduled)) as events:
                        async for event in events:
                            if event["event"] == "done":
                                completed = True
                            elif event["event"] == "text":
                                said.append(event["data"]["text"])
                            elif event["event"] == "tool_call":
                                said.append("\n\n")
                            elif event["event"] in ("error", "refusal"):
                                failure = event["data"]["message"]
                            yield event
                except Exception as e:
                    log.exception("turn failed")
                    failure = reason(e, language)
                    yield _event("error", message=_error_message(e))
        except Exception as e:  # could not connect to the MCP server
            log.exception("MCP connection failed")
            yield _event("error", message=MESSAGES[language]["unreachable"].format(error=_error_message(e)))
        finally:
            if not completed:
                del conv.messages[start:]
            call.finish(strip_suggestions("".join(said)), "" if completed else failure)

    async def test(self, ai: AiConfig, user: str | None, language: str = "en") -> dict[str, Any]:
        """One short question with these settings, sent the way the chat sends its own, so what works
        here works there. The model is the one Anthropic's answer names; the answer doesn't say the
        effort, so that is the one sent (Anthropic refuses one the model doesn't have)."""
        text = MESSAGES[language]
        call = self.calls.start(ai, "test", user, None, text["test_ask"].format(model=ai.model, effort=ai.effort))
        params = self._request(ai, TEST_PROMPT + LANGUAGE_PROMPTS[language], [], [{"role": "user", "content": call.request}])
        del params["tools"]
        reply = error = ""
        try:
            async with asyncio.timeout(TEST_TIMEOUT), call.stream(**params) as stream:
                message = await stream.get_final_message()
            reply = "".join(b.text for b in message.content if b.type == "text").strip()
            error = text["refusal"] if message.stop_reason == "refusal" else "" if reply else text["no_answer"]
        except Exception as e:
            log.warning("the AI settings test failed: %s", type(e).__name__)
            error = reason(e, language)
        call.finish(reply, error)
        return {"ok": not error, "model": ai.model, "answered_by": call.answered_by, "effort": ai.effort,
                "request": call.request, "reply": reply, "error": error or None, "seconds": round(call.seconds, 3),
                "tokens": sum(call.usage.values()), "cost": call.cost}

    async def _loop(self, conv: Conversation, mcp: Client, system: str, tools: list[dict],
                    text: dict[str, str], call: Call, local: Any = None,
                    context: ToolContext | None = None, answer_at_limit: bool = True) -> AsyncIterator[Event]:
        """`answer_at_limit`: when the tool steps run out, one more request without tools answers with
        what was found; otherwise (a scheduled task, which doesn't send half an answer) it's an error."""
        json_retries = 0
        step, limit = 0, self.settings.max_tool_steps
        while step < limit or (answer_at_limit and step == limit):
            try:
                drawing, drawn = None, 0  # the interface being written, and how much of it was sent
                request = self._request(call.ai, system, tools, conv.messages)
                if step == limit:
                    request["tool_choice"] = {"type": "none"}
                async with call.stream(**request) as stream:
                    async for ev in stream:
                        if ev.type == "text":
                            yield _event("text", text=ev.text)
                        elif ev.type == "thinking":
                            yield _event("thinking", text=ev.thinking)
                        elif ev.type == "content_block_start" and ev.content_block.type == "tool_use":
                            yield _event("tool_start", id=ev.content_block.id, name=ev.content_block.name)
                            drawing, drawn = (ev.content_block.id if ev.content_block.name == genui.NAME else None), 0
                        elif ev.type == "input_json" and drawing:
                            # Each component shows as soon as it's written.
                            event = genui.surface_event(drawing, ev.snapshot, "streaming")
                            if (size := len(event["data"]["content"]["operations"])) > drawn:
                                drawn = size
                                yield event
                    message = await stream.get_final_message()
                json_retries = 0
            except ValueError:
                # Tool input the SDK could not parse at all (eager input streaming). There is no
                # complete tool_use block to answer, so re-issue the request.
                json_retries += 1
                if json_retries > MAX_JSON_RETRIES:
                    raise
                yield _event("retry", reason="unparseable tool input")
                continue

            if message.stop_reason == "refusal":
                details = getattr(message, "stop_details", None)
                yield _event("refusal", category=getattr(details, "category", None),
                             message=text["refusal"])
                return

            content = echo_content(message.content)
            conv.messages.append({"role": "assistant", "content": content})
            if message.stop_reason == "pause_turn":
                continue

            tool_uses = [b for b in content if b["type"] == "tool_use"]
            if not tool_uses:
                # Summed over every request of the turn.
                yield _event("done", stop_reason=message.stop_reason, usage=call.usage, requests=call.requests,
                             model=call.answered_by or call.ai.model)
                return
            if step == limit:
                break  # it was told not to use tools
            if message.stop_reason == "max_tokens":
                # A truncated tool input can parse as a valid partial object; don't run it.
                yield _event("error", message=text["max_tokens"], usage=call.usage, requests=call.requests)
                return

            for b in tool_uses:
                # An interface's input is what its `ui` event draws.
                yield _event("tool_call", id=b["id"], name=b["name"], input={} if b["name"] == genui.NAME else b["input"])
            results = await asyncio.gather(*(self._call_tool(mcp, b, local, context) for b in tool_uses))
            for b, (result, ui) in zip(tool_uses, results):
                failed = result.get("is_error", False)
                if b["name"] == genui.NAME:
                    yield genui.surface_event(b["id"], b["input"], "error" if failed else "ready")
                yield _event("tool_result", id=b["id"], name=b["name"], is_error=failed, result=ui)
            # All results for one assistant turn go back in a single user message.
            step += 1
            left = limit - step
            note = (OUT_OF_STEPS_NOTE if left == 0 and answer_at_limit
                    else LAST_STEPS_NOTE.format(steps=left) if left == LAST_STEPS else None)
            conv.messages.append({"role": "user", "content": [
                *(r for r, _ in results), *([{"type": "text", "text": note}] if note else [])]})

        # The turn failed, but its requests were billed: report them like done does.
        yield _event("error", message=text["max_steps"].format(steps=limit),
                     usage=call.usage, requests=call.requests)

    async def _call_tool(self, mcp: Client, block: dict[str, Any], local: Any = None,
                         context: ToolContext | None = None) -> tuple[dict[str, Any], Any]:
        args = block["input"]
        if not isinstance(args, dict):
            text = json.dumps({"INVALID_JSON": json.dumps(args)})
            return {"type": "tool_result", "tool_use_id": block["id"], "is_error": True, "content": text}, text
        if block["name"] == genui.NAME:
            text, error = genui.call(args)
            tool_result = {"type": "tool_result", "tool_use_id": block["id"], "content": text}
            return ({**tool_result, "is_error": True} if error else tool_result), text
        if local and block["name"] in {t["name"] for t in local.definitions()}:
            try:
                value = await local.call(block["name"], args, context)
                text, error = json.dumps(value, ensure_ascii=False), False
            except Exception as e:
                if not isinstance(e, ToolFailure):
                    log.exception("tool %s failed", block["name"])
                text, error = str(e) if isinstance(e, ToolFailure) else "The tool failed.", True
            tool_result = {"type": "tool_result", "tool_use_id": block["id"], "content": text}
            if error:
                tool_result["is_error"] = True
            return tool_result, (text if error else value)
        result = await mcp.call_tool(block["name"], args)
        text = "\n".join(c.text for c in result.content if getattr(c, "type", None) == "text")
        if len(text) > MAX_TOOL_RESULT_CHARS:
            text = text[:MAX_TOOL_RESULT_CHARS] + "\n[truncated: request fewer preview rows or aggregate more]"
        tool_result = {"type": "tool_result", "tool_use_id": block["id"], "content": text}
        pictures = [{"type": "image", "source": {"type": "base64", "media_type": c.mime_type, "data": c.data}}
                    for c in result.content if getattr(c, "type", None) == "image"]
        if pictures and block["name"] in TOOLS_WITH_PICTURES:
            tool_result["content"] = [{"type": "text", "text": text}, *pictures]
        if result.is_error:
            tool_result["is_error"] = True
        ui = text if result.is_error or result.structured_content is None else _ui_result(result.structured_content)
        return tool_result, ui

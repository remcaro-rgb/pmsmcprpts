"""Designing the emails by asking for it ("a dark header with the logo in the middle"): Claude, with
the API key, model and effort of the chat (ai_settings.py), hands back a whole design (mail_design.py)
to preview. Nothing changes in the emails until an administrator saves it."""

import asyncio
import dataclasses
import logging
from typing import Any

from pydantic import ValidationError

from .api_log import Call, reason
from .loop import ChatAgent, echo_content
from .mail_design import BRAND_BLUE, MAX_BLOCKS, MAX_TEXT, Design
from .prompts import MESSAGES

log = logging.getLogger(__name__)

TIMEOUT = 90.0  # the website, and a tunnel in front of it, wait little longer
MAX_STEPS = 4
MAX_NOTE = 400
SUBMIT = "set_email_design"


def _choice(field: Any, description: str = "") -> dict[str, Any]:
    return {"type": "string", "enum": list(field), **({"description": description} if description else {})}


def _object(properties: dict[str, Any]) -> dict[str, Any]:
    return {"type": "object", "properties": properties, "required": list(properties), "additionalProperties": False}


COLOR = {"type": "string", "description": "#RRGGBB"}
TOOL = {
    "name": SUBMIT,
    "description": "Hand back the whole email design, with the changes made. Call it once.",
    "strict": True,
    "input_schema": _object({
        "design": _object({
            "background": {**COLOR, "description": "#RRGGBB, around the card."},
            "card": {**COLOR, "description": "#RRGGBB, the card the email is on."},
            "accent": {**COLOR, "description": "#RRGGBB, for the button, links and numbers."},
            "font": _choice(("modern", "classic", "friendly"), "modern: Inter or Arial; classic: Georgia; friendly: Trebuchet."),
            "corners": _choice(("square", "soft", "round")),
            "blocks": {"type": "array", "description": "The parts of the email, top to bottom.", "items": _object({
                "type": _choice(("logo", "title", "text", "content", "button", "divider", "footer")),
                "align": _choice(("left", "center", "right")),
                "size": _choice(("small", "medium", "large")),
                "background": {"type": "string", "description": "#RRGGBB for a band across the card, or empty for the card's color."},
                "logo": _choice(("both", "wordmark", "icon"), "Only for logo: the icon and the name, the name, or the icon."),
                "text": {"type": "string", "description": "Only for text, button and footer; empty in the others."},
            })},
        }),
        "note": {"type": "string", "description": "One or two short sentences for the administrator: what changed, and "
                                                  "anything asked for that a design can't do."},
    }),
}
PROMPT = f"""You design the template of the emails that Goliatt's hotel reporting site sends to hotel managers: \
a daily summary with key figures and recommendations, and the reports they schedule. An administrator says how \
they want it; you change the current design and hand it back with {SUBMIT}.

An email is a card, 620 pixels wide, made of blocks from top to bottom:
- logo: the Goliatt logo, blue on light backgrounds and white on dark ones (chosen for you).
- title: the email's own title and date.
- text: a text you write, the same in every email. It takes line breaks, **bold** and [links](https://...).
- content: the figures or the report. Its layout is fixed; its colors follow the design.
- button: opens the site. Its text can be empty for the usual label, which follows each reader's language.
- divider: a thin line.
- footer: why the email was sent and how to stop it, added for you; its text goes above that.

Rules:
- logo, content and footer are always there; title, content, button and footer appear once at most. At most \
{MAX_BLOCKS} blocks, and {MAX_TEXT} characters per text.
- Text colors are worked out from each background so they can be read. Choose backgrounds and the accent only.
- Goliatt's blue is {BRAND_BLUE}. Use it unless the administrator asks for other colors.
- Keep what the administrator didn't ask to change. When they ask for a whole new look, change it freely.
- Write texts in the language the administrator writes in, and only say what they told you: no invented \
addresses, phone numbers, links or offers. The texts can't have the reader's name, the hotel or a date.
- Pictures, columns, animations and other fonts aren't possible. If they ask for one, do the closest thing and \
say so in the note."""
LANGUAGES = {"en": "Write the note in English.",
             "es": "Write the note in neutral Latin American Spanish, with \"tú\"."}


class DesignError(RuntimeError):
    """`code` picks the website's message (prompts.MESSAGES): mail_design_failed, _refused or _timeout."""

    def __init__(self, code: str, message: str = ""):
        super().__init__(message or code)
        self.code = code


async def redesign(agent: ChatAgent, instruction: str, design: Design, language: str,
                   user: str | None = None) -> tuple[Design, str]:
    """The design changed as asked by the administrator `user`, and what to tell them about it."""
    ai = agent.ai.current()
    if ai.effort not in ("low", "medium"):  # someone is waiting, and a design doesn't need more
        ai = dataclasses.replace(ai, effort="medium")
    call = agent.calls.start(ai, "email_design", user, None, instruction)
    try:
        made, note = await asyncio.wait_for(_redesign(agent, call, instruction, design, language), TIMEOUT)
    except BaseException as e:
        call.finish(error=MESSAGES[language][e.code] if isinstance(e, DesignError) else reason(e, language))
        if isinstance(e, TimeoutError):
            raise DesignError("mail_design_timeout") from None
        raise
    call.finish(note)
    return made, note


async def _redesign(agent: ChatAgent, call: Call, instruction: str, design: Design, language: str) -> tuple[Design, str]:
    messages: list[dict[str, Any]] = [{
        "role": "user",
        "content": f"<current_design>\n{design.model_dump_json()}\n</current_design>\n\n{instruction}"}]
    for _ in range(MAX_STEPS):
        async with call.stream(
                **agent._request(call.ai, f"{PROMPT}\n\n{LANGUAGES[language]}", [TOOL], messages)) as stream:
            message = await stream.get_final_message()
        if message.stop_reason == "refusal":
            raise DesignError("mail_design_refused")
        if message.stop_reason == "schema_enforcement_failed":
            continue  # output that doesn't match the tool's schema: discard it and ask again
        content = echo_content(message.content)
        messages.append({"role": "assistant", "content": content})
        if message.stop_reason == "pause_turn":
            continue
        uses = [b for b in content if b["type"] == "tool_use"]
        if message.stop_reason != "tool_use" or not uses:
            messages.append({"role": "user", "content": f"Hand the design back with {SUBMIT}."})
            continue
        given = uses[-1]["input"]
        try:
            made = Design.model_validate(given.get("design"))
            return made, str(given.get("note") or "").strip()[:MAX_NOTE]
        except ValidationError as e:
            wrong = "; ".join(f"{'.'.join(map(str, err['loc']))}: {err['msg']}" for err in e.errors()[:8])
            log.info("a design came back wrong: %s", wrong)
            messages.append({"role": "user", "content": [
                {"type": "tool_result", "tool_use_id": b["id"], "is_error": True,
                 "content": f"Not saved. Fix this and hand it back again: {wrong}"} for b in uses]})
    raise DesignError("mail_design_failed", "Too many steps.")

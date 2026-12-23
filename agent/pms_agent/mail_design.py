"""How the site's emails look: a list of blocks and a few colors, which administrators change in the
Admin page, by hand or by asking Claude (mail_ai.py). Every email (the daily one, scheduled tasks,
tests) says what it has to say as a `Mail`, and `render` puts it in the design.

A design is data, never HTML: whatever is saved, the emails keep the Goliatt logo, what they have to
say and why they were sent, their text can be read on its background, and nothing in them runs or
loads from elsewhere. The HTML is tables and inline styles, which is what email apps show."""

import base64
import html
import re
from collections.abc import Callable
from dataclasses import dataclass
from functools import cache
from itertools import groupby
from pathlib import Path
from typing import Annotated, Literal

from pydantic import BaseModel, ConfigDict, Field, StringConstraints, model_validator

BRAND_BLUE = "#0468BF"  # as in web/components/Logo.tsx
Color = Annotated[str, StringConstraints(pattern=r"^#[0-9a-fA-F]{6}$")]
MAX_BLOCKS = 16
MAX_TEXT = 600
REQUIRED = ("logo", "content", "footer")  # in every email
ONCE = ("title", "content", "button", "footer")


class Block(BaseModel):
    """One part of the email, top to bottom. `logo` counts only for the logo; `text` for text, button
    (its label; empty: the usual one; emails about an account keep theirs) and footer (added above why the email was sent). The content
    is always aligned left, in its own sizes."""
    model_config = ConfigDict(extra="forbid")
    type: Literal["logo", "title", "text", "content", "button", "divider", "footer"]
    align: Literal["left", "center", "right"] = "left"
    size: Literal["small", "medium", "large"] = "medium"
    background: Annotated[str, StringConstraints(pattern=r"^(#[0-9a-fA-F]{6})?$")] = ""  # empty: the card's
    logo: Literal["both", "wordmark", "icon"] = "both"
    text: str = Field(default="", max_length=MAX_TEXT)


class Design(BaseModel):
    model_config = ConfigDict(extra="forbid")
    background: Color = "#ECEAE7"  # around the card
    card: Color = "#FFFFFF"
    accent: Color = BRAND_BLUE  # the button, links and numbers
    font: Literal["modern", "classic", "friendly"] = "modern"
    corners: Literal["square", "soft", "round"] = "round"
    blocks: list[Block] = Field(max_length=MAX_BLOCKS, default_factory=lambda: [
        Block(type="logo"), Block(type="title"), Block(type="content"), Block(type="button", align="center"),
        Block(type="footer", align="center", size="small")])

    @model_validator(mode="after")
    def _complete(self) -> "Design":
        types = [b.type for b in self.blocks]
        if missing := [t for t in REQUIRED if t not in types]:
            raise ValueError(f"The email needs these blocks: {', '.join(missing)}.")
        if repeated := [t for t in ONCE if types.count(t) > 1]:
            raise ValueError(f"These blocks can appear only once: {', '.join(repeated)}.")
        if any(b.type == "text" and not b.text.strip() for b in self.blocks):
            raise ValueError("A text block is empty: write its text or take it out.")
        return self


# ---------- colors ----------

def _rgb(color: str) -> tuple[int, int, int]:
    return int(color[1:3], 16), int(color[3:5], 16), int(color[5:7], 16)


def _luminance(color: str) -> float:
    r, g, b = (c / 12.92 if c <= 0.04045 else ((c + 0.055) / 1.055) ** 2.4 for c in (v / 255 for v in _rgb(color)))
    return 0.2126 * r + 0.7152 * g + 0.0722 * b


def contrast(a: str, b: str) -> float:
    """WCAG contrast ratio; 4.5 is the least for normal text."""
    hi, lo = sorted((_luminance(a), _luminance(b)), reverse=True)
    return (hi + 0.05) / (lo + 0.05)


def mix(a: str, b: str, share: float) -> str:
    """`share` of b in a."""
    return "#" + "".join(f"{round(x + (y - x) * share):02X}" for x, y in zip(_rgb(a), _rgb(b)))


def on(surface: str) -> str:
    """The text color that reads best on a background."""
    # On a middling color only black reaches 4.5.
    return next((c for c in ("#1C1917", "#FFFFFF") if contrast(c, surface) >= 4.5), "#000000")


@dataclass(frozen=True)
class Palette:
    """The colors of what goes on one background, all worked out from it so they can be read."""
    surface: str
    text: str
    muted: str
    line: str
    accent: str
    on_accent: str
    link: str

    @classmethod
    def of(cls, surface: str, accent: str) -> "Palette":
        text = on(surface)
        muted = next((c for share in (0.4, 0.3, 0.2, 0.1) if contrast(c := mix(text, surface, share), surface) >= 4.5), text)
        return cls(surface, text, muted, mix(surface, text, 0.12), accent,
                   "#FFFFFF" if contrast("#FFFFFF", accent) >= 4.5 else on(accent),
                   accent if contrast(accent, surface) >= 4.5 else text)


PLAIN = Palette.of("#FFFFFF", BRAND_BLUE)


# ---------- the logo ----------

# PNG copies of web/components/Logo.tsx at three times this height: Gmail doesn't show SVG.
LOGO_HEIGHT = 48
LOGO_WIDTHS = {"both": 180, "wordmark": 120, "icon": 48}
LOGO_SIZES = {"small": 28, "medium": 36, "large": 48}
CID = re.compile(r'\bsrc="cid:goliatt-(both|wordmark|icon)-(color|white)"')


@cache
def logo_png(style: str, tone: str) -> bytes:
    return (Path(__file__).parent / "mail_logos" / f"{style}-{tone}.png").read_bytes()


def inline_images(body: str) -> list[tuple[str, bytes]]:
    """The logos an email's HTML shows, as (content id, PNG): they travel inside the email, so they
    appear also when the site can't be reached from the internet."""
    return [(f"goliatt-{style}-{tone}", logo_png(style, tone)) for style, tone in dict.fromkeys(CID.findall(body))]


def for_browser(body: str) -> str:
    """The same HTML with the logos in it, to preview it in the website."""
    return CID.sub(lambda m: f'src="data:image/png;base64,{base64.b64encode(logo_png(m[1], m[2])).decode()}"', body)


def _logo(block: Block, surface: str) -> str:
    height = LOGO_SIZES[block.size]
    width = round(LOGO_WIDTHS[block.logo] * height / LOGO_HEIGHT)
    # White on a background the blue wouldn't stand out from; 3 is WCAG's least for graphics.
    tone = "color" if contrast(BRAND_BLUE, surface) >= 3 else "white"
    # The alt text is styled, for apps that don't show images.
    return (f'<img src="cid:goliatt-{block.logo}-{tone}" width="{width}" height="{height}" alt="goliatt" '
            f'style="display:inline-block;border:0;width:{width}px;height:{height}px;font-size:20px;font-weight:700;'
            f'color:{BRAND_BLUE if tone == "color" else "#FFFFFF"}">')


# ---------- the email ----------

@dataclass(frozen=True)
class Mail:
    """What an email says. `content` is its HTML body in the colors it's given."""
    subject: str
    title: str
    subtitle: str
    content: Callable[[Palette], str]
    text: str  # the whole email in plain text
    button: str
    url: str
    note: str  # why it was sent and how to stop it
    own_button: bool = False  # it does something of this email's: the design's label doesn't replace it


FONTS = {
    "modern": "Inter,'Segoe UI',Roboto,Helvetica,Arial,sans-serif",
    "classic": "Georgia,'Times New Roman',serif",
    "friendly": "'Trebuchet MS',Verdana,Tahoma,sans-serif",
}
CORNERS = {"square": 0, "soft": 8, "round": 16}
TITLE_SIZES = {"small": 18, "medium": 21, "large": 28}
TEXT_SIZES = {"small": 13, "medium": 15, "large": 18}
LINK = re.compile(r"\[([^\]\n]+)\]\((https://[^\s()<>\"']+|mailto:[^\s()<>\"'?]+)\)")


def rich(text: str, color: str) -> str:
    """A block's text: line breaks, **bold** and [links](https://…); anything else is shown as typed."""
    out, at = [], 0
    for m in LINK.finditer(text):
        out += [html.escape(text[at:m.start()]),
                f'<a href="{html.escape(m[2])}" style="color:{color};text-decoration:underline">{html.escape(m[1])}</a>']
        at = m.end()
    out.append(html.escape(text[at:]))
    return re.sub(r"\*\*(.+?)\*\*", r"<b>\1</b>", "".join(out)).replace("\n", "<br>")


def plain(text: str) -> str:
    return re.sub(r"\*\*(.+?)\*\*", r"\1", LINK.sub(lambda m: f"{m[1]} ({m[2].removeprefix('mailto:')})", text)).strip()


def _block(block: Block, mail: Mail, design: Design, colors: Palette) -> str:
    size = TEXT_SIZES[block.size]
    if block.type == "logo":
        return _logo(block, colors.surface)
    if block.type == "title":
        subtitle = (f'<div style="font-size:{max(13, TITLE_SIZES[block.size] - 7)}px;color:{colors.muted};margin-top:3px">'
                    f'{html.escape(mail.subtitle)}</div>') if mail.subtitle else ""
        return (f'<div style="font-size:{TITLE_SIZES[block.size]}px;line-height:1.25;font-weight:700">'
                f'{html.escape(mail.title)}</div>{subtitle}')
    if block.type == "text":
        return f'<div style="font-size:{size}px">{rich(block.text.strip(), colors.link)}</div>'
    if block.type == "content":
        return mail.content(colors)
    if block.type == "button":
        radius = min(CORNERS[design.corners], 10)
        pad = {"small": "8px 16px", "medium": "11px 20px", "large": "14px 28px"}[block.size]
        label = mail.button if mail.own_button else block.text.strip() or mail.button
        return (f'<a href="{html.escape(mail.url)}" style="display:inline-block;background:{colors.accent};'
                f'color:{colors.on_accent};text-decoration:none;font-size:{size}px;font-weight:600;'
                f'border-radius:{radius}px;padding:{pad}">{html.escape(label)}</a>')
    if block.type == "divider":
        return f'<div style="border-top:1px solid {colors.line};font-size:0;line-height:0">&nbsp;</div>'
    own = f'{rich(block.text.strip(), colors.link)}<br>' if block.text.strip() else ""
    return f'<div style="font-size:{size - 1}px;color:{colors.muted}">{own}{html.escape(mail.note)}</div>'


def render(mail: Mail, design: Design | None = None) -> str:
    design = design or Design()
    rows = []
    radius, last = CORNERS[design.corners], len(design.blocks) - 1

    def surface_of(numbered: tuple[int, Block]) -> str:
        return (numbered[1].background or design.card).upper()

    # Blocks in a row with the same background share one cell: apps that shrink the email to a
    # phone's screen would show a hairline between two.
    for surface, group in groupby(enumerate(design.blocks), key=surface_of):
        blocks = list(group)
        first_radius = radius if blocks[0][0] == 0 else 0
        last_radius = radius if blocks[-1][0] == last else 0
        colors = Palette.of(surface, design.accent)
        inner = []
        for i, block in blocks:
            # A colored band has room above and below; blocks on the card itself sit closer together.
            band = surface != design.card.upper()
            top = 24 if i == 0 else 20 if band and i == blocks[0][0] else 8
            bottom = 24 if i == last else 20 if band and i == blocks[-1][0] else 8
            align = "left" if block.type == "content" else block.align
            inner.append(f'<tr><td class="pad" align="{align}" style="color:{colors.text};text-align:{align};'
                         f'padding:{top}px 28px {bottom}px;font-size:15px;line-height:1.5">'
                         f'{_block(block, mail, design, colors)}</td></tr>')
        rows.append(f'<tr><td bgcolor="{surface}" style="background:{surface};'
                    f'border-radius:{first_radius}px {first_radius}px {last_radius}px {last_radius}px">'
                    f'<table role="presentation" width="100%" cellpadding="0" cellspacing="0">{"".join(inner)}</table></td></tr>')
    font = FONTS[design.font]
    return f"""<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width">
<meta name="color-scheme" content="light"><meta name="supported-color-schemes" content="light">
<title>{html.escape(mail.subject)}</title>
<style>body,table,td,a{{font-family:{font}}} @media (max-width:480px){{.pad{{padding-left:16px!important;padding-right:16px!important}}.page{{padding:0!important}}}}</style></head>
<body style="margin:0;background:{design.background};font-family:{font}">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" bgcolor="{design.background}" style="background:{design.background}"><tr><td class="page" align="center" style="padding:24px 8px">
<table role="presentation" width="620" cellpadding="0" cellspacing="0" style="max-width:620px;width:100%;border-collapse:separate">
{"".join(rows)}
</table></td></tr></table></body></html>"""


def render_text(mail: Mail, design: Design | None = None) -> str:
    """The plain text version: what the email says, with the design's own texts before and after it."""
    before, after, seen = [], [], False
    for block in (design or Design()).blocks:
        seen = seen or block.type == "content"
        if block.type in ("text", "footer") and block.text.strip():
            (after if seen else before).append(plain(block.text))
    return "\n\n".join([*before, mail.text, *after])

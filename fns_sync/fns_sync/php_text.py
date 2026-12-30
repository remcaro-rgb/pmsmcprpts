"""Reads the answers that FNS sends as PHP's print_r text (<pre>Array ( [key] => value ... )</pre>)
instead of JSON: a trace left on in their server. The same data comes out, with every value as text."""

import json
import re
from typing import Any

START = re.compile(r"\s*(<pre[^>]*>)?\s*Array\s*\n\s*\(", re.I)
ENTRY = re.compile(r"\s*\[(.*?)\] => ?(.*)")
NESTED = re.compile(r"Array|[\w\\]+ Object")


def read(text: str) -> Any | None:
    """The data of a print_r text, or None when it isn't one, or isn't whole: part of the days must never
    pass for all of them."""
    if not START.match(text):
        return None
    end = text.lower().find("</pre>")
    dump, rest = (text, "") if end < 0 else (text[:end], text[end + 6:].strip())
    if rest:  # the real answer after the trace; anything else can't be told apart
        try:
            return json.loads(rest)
        except ValueError:
            return None
    lines = re.sub(r"^\s*<pre[^>]*>", "", dump, flags=re.I).strip().splitlines()
    root: dict[str, Any] = {}
    stack, last = [root], None
    i = 2  # "Array", "("
    while i < len(lines):
        line = lines[i]
        i += 1
        if entry := ENTRY.fullmatch(line):
            name, value = entry.groups()
            if NESTED.fullmatch(value.strip()) and i < len(lines) and lines[i].strip() == "(":
                stack[-1][name] = child = {}
                stack.append(child)
                last = None
                i += 1
            else:
                stack[-1][name], last = value, name
        elif line.strip() == ")":
            stack.pop()
            last = None
            if not stack:
                return _lists(root) if not any(x.strip() for x in lines[i:]) else None
        elif last is not None:  # a value of several lines
            stack[-1][last] += "\n" + line
        elif line.strip():
            return None
    return None  # cut


def _lists(v: Any) -> Any:
    """Arrays numbered 0, 1, 2... as lists, like PHP's JSON."""
    if not isinstance(v, dict):
        return v
    out = {k: _lists(x) for k, x in v.items()}
    return list(out.values()) if list(out) == [str(n) for n in range(len(out))] else out

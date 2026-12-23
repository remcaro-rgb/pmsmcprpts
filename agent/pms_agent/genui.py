"""Interactive answers: the assistant draws an interface in the chat (tiles, charts, tables, forms,
buttons) from the website's own components, with the show_interface tool.

What it writes is A2UI 1.0: a flat list of components, the first with id "root", and the values that
fields are bound to. The website draws it (web/components/GeneratedSurface.tsx) from the `ui` events
of the chat stream: each carries all the operations so far, so the last one for an id is the interface
and the only one worth keeping. genui_catalog.json, the components and their props, is written from
web/lib/genui-catalog.ts by the website's tests (`npm test -- -u` in web/)."""

import json
from collections.abc import Iterator
from pathlib import Path
from typing import Any

from jsonschema import Draft202012Validator

CATALOG: dict[str, Any] = json.loads(Path(__file__).with_name("genui_catalog.json").read_text(encoding="utf-8"))
COMPONENTS: dict[str, Any] = CATALOG["components"]
NAME = "show_interface"
MAX_COMPONENTS = 80
MAX_CHARS = 60_000
MAX_PROBLEMS = 8
ROOT = "root"


def _type(schema: dict[str, Any]) -> str:
    """A JSON schema as a short TypeScript-like type."""
    if "enum" in schema:
        return "|".join(json.dumps(v) for v in schema["enum"])
    if "anyOf" in schema:
        return "|".join(dict.fromkeys(_type(s) for s in schema["anyOf"]))
    kind = schema.get("type")
    if isinstance(kind, list):
        return "|".join(kind)
    if kind == "array":
        inner = _type(schema.get("items", {}))
        return f"({inner})[]" if "|" in inner else f"{inner}[]"
    if kind == "object" and schema.get("properties"):
        required = schema.get("required", [])
        return "{" + ", ".join(
            f"{name}{'' if name in required else '?'}: {_type(s)}" + (f" /* {s['description']} */" if s.get("description") else "")
            for name, s in schema["properties"].items()) + "}"
    if kind == "object":
        return "object"
    return kind or ("string" if "$ref" in schema else "any")


def _reference(name: str, component: dict[str, Any]) -> str:
    lines = [f"- {name}: {component['description']}"]
    props = component["props"]
    for prop, schema in props["properties"].items():
        about = f" - {schema['description']}" if schema.get("description") else ""
        lines.append(f"    {prop}{'' if prop in props['required'] else '?'}: {_type(schema)}{about}")
    lines += [f"    {slot}: {'component id' if kind == 'single' else 'component ids'}" for slot, kind in component["slots"].items()]
    lines += [f"    {event}?: event - {about['description']}" for event, about in component["events"].items()]
    return "\n".join(lines)


TOOL: dict[str, Any] = {
    "name": NAME,
    "description": (
        "Show an interface in the chat: key-figure tiles, charts, tables, recommendations, forms and buttons, "
        "drawn with the website's own components. Write `components` as a flat list: each has an id, the name of "
        "its component and its props side by side, and containers name their children by id. The first one has the "
        "id \"root\" and is a container; list the rest in reading order, because each appears as you write it.\n"
        "Example: [{\"id\": \"root\", \"component\": \"Column\", \"gap\": 3, \"children\": [\"tiles\", \"trend\"]}, "
        "{\"id\": \"tiles\", \"component\": \"Grid\", \"columns\": 2, \"gap\": 2, \"children\": [\"occ\", \"adr\"]}, "
        "{\"id\": \"occ\", \"component\": \"StatTile\", \"label\": \"Occupancy · September\", \"value\": \"78.4%\"}, ...]\n"
        "Events (onClick, onSelect, onAsk, onSubmit) send the user's click back to you as their next message: "
        "{\"event\": {\"name\": \"byChannel\", \"userMessage\": \"Show ADR by channel for September\"}}. "
        "`userMessage` is that message, written as the user would ask it, complete enough to stand alone.\n"
        "Fields keep what the user enters in `data`: bind a field's value with {\"@path\": \"/hotel\"}, give its "
        "starting value in data ({\"hotel\": \"FRA\"}) and send it with the submit event's context, "
        "{\"event\": {\"name\": \"compare\", \"userMessage\": \"Compare these dates\", \"context\": {\"Hotel\": "
        "{\"@path\": \"/hotel\"}}}}. The user sees the context's names, so write them in their language.\n"
        "Every other prop is a literal value. The components:\n"
        + "\n".join(_reference(name, component) for name, component in COMPONENTS.items())),
    "input_schema": {
        "type": "object",
        "properties": {
            "data": {"type": "object", "description": "Starting values of the fields. Leave it out when there are none."},
            "components": {
                "type": "array",
                "items": {
                    "type": "object",
                    "properties": {"id": {"type": "string"}, "component": {"type": "string", "enum": list(COMPONENTS)}},
                    "required": ["id", "component"],
                },
            },
        },
        "required": ["components"],
    },
}


def _operations(surface: str, args: dict[str, Any], partial: bool) -> list[dict[str, Any]]:
    """The A2UI operations for the tool's input, one for each component. They only grow while the input
    is being written: `partial` leaves out what may still be incomplete, the last thing in it."""
    ops: list[dict[str, Any]] = [{"version": "1.0", "createSurface": {"surfaceId": surface, "catalogId": CATALOG["id"]}}]
    for key, value in args.items():
        writing = partial and key == list(args)[-1]
        if key == "data" and isinstance(value, dict) and not writing:
            ops.append({"version": "1.0", "updateDataModel": {"surfaceId": surface, "path": "/", "value": value}})
        elif key == "components" and isinstance(value, list):
            ops += [{"version": "1.0", "updateComponents": {"surfaceId": surface, "components": [c]}}
                    for c in (value[:-1] if writing else value) if isinstance(c, dict)]
    return ops


def surface_event(call_id: str, args: Any, status: str) -> dict[str, Any]:
    """The `ui` event for a call: status "streaming" while it's being written, then "ready", or "error"
    when it can't be shown."""
    surface = f"ui_{call_id}"
    ops = [] if status == "error" or not isinstance(args, dict) else _operations(surface, args, status == "streaming")
    return {"event": "ui", "data": {"id": f"genui:{surface}", "activityType": "generative-ui-surface", "content": {
        "surfaceId": surface, "target": "chat", "catalogId": CATALOG["id"], "operations": ops, "status": status,
        "rejected": []}}}


def _bound(value: Any) -> bool:
    return isinstance(value, dict) and set(value) == {"@path"} and isinstance(value["@path"], str) and value["@path"].startswith("/")


def _child_ids(component: dict[str, Any]) -> Iterator[Any]:
    if isinstance(component.get("children"), list):
        yield from component["children"]
    if isinstance(component.get("tabs"), list):
        yield from (t.get("child") for t in component["tabs"] if isinstance(t, dict))


def _event_problem(value: Any) -> str | None:
    event = value.get("event") if isinstance(value, dict) and set(value) == {"event"} else None
    if not isinstance(event, dict) or not isinstance(event.get("name"), str):
        return 'must be {"event": {"name": ..., "userMessage": ..., "context": {...}}}'
    if not isinstance(event.get("userMessage"), str) or not event["userMessage"].strip():
        return "needs a userMessage: what the user asks by clicking"
    if not isinstance(event.get("context", {}), dict):
        return "context must be an object"
    return None


def problems(args: Any) -> list[str]:
    """What keeps the interface from being drawn, in words the assistant can act on."""
    components = args.get("components") if isinstance(args, dict) else None
    if not isinstance(components, list) or not components or not all(isinstance(c, dict) for c in components):
        return ["components must be a list of components."]
    if len(components) > MAX_COMPONENTS or len(json.dumps(args)) > MAX_CHARS:
        return [f"The interface is too big: use at most {MAX_COMPONENTS} components and summarize long tables."]
    if not isinstance(args.get("data", {}), dict):
        return ["data must be an object."]
    found: list[str] = []
    ids = [c.get("id") for c in components]
    if ids[0] != ROOT:
        found.append('The first component must be the container with the id "root".')
    found += [f"Two components have the id {i!r}." for i in dict.fromkeys(ids) if ids.count(i) > 1]
    parents: list[Any] = []
    for c in components:
        name, known = c.get("component"), COMPONENTS.get(str(c.get("component")))
        where = f"{c.get('id')!r} ({name})"
        if not isinstance(c.get("id"), str) or not c["id"]:
            found.append("Every component needs an id.")
            continue
        if known is None:
            found.append(f"{where}: there is no such component. Use {', '.join(COMPONENTS)}.")
            continue
        props = {}
        for prop, value in c.items():
            if prop in ("id", "component"):
                continue
            if prop in known["events"]:
                if problem := _event_problem(value):
                    found.append(f"{where}: {prop} {problem}.")
            elif prop in known["slots"]:
                if not isinstance(value, list):
                    found.append(f"{where}: {prop} must be a list of component ids.")
            elif not _bound(value):
                props[prop] = value
        # A bound prop has its value in `data`, so only literal ones can be checked.
        schema = {**known["props"], "required": [p for p in known["props"]["required"] if p not in c]}
        for e in Draft202012Validator(schema).iter_errors(props):
            at = ".".join(str(p) for p in e.absolute_path)
            found.append(f"{where}: {at + ': ' if at else ''}{e.message[:200]}.")
        children = list(_child_ids(c))
        parents += children
        found += [f"{where}: its child {child!r} is not in components." for child in children if child not in ids]
    found += [f"{i!r} is in no container's children, so it would not be shown." for i in ids if i != ROOT and i not in parents]
    if ROOT in parents or len(parents) != len(set(map(str, parents))):
        found.append("Each component can have only one parent.")
    return found


def call(args: Any) -> tuple[str, bool]:
    """The tool's result for the assistant, and whether it's an error."""
    found = problems(args)
    if not found:
        return "The interface is shown in the chat.", False
    more = f"\n(and {len(found) - MAX_PROBLEMS} more)" if len(found) > MAX_PROBLEMS else ""
    return "The interface was not shown. Fix this and call the tool again:\n- " + "\n- ".join(found[:MAX_PROBLEMS]) + more, True

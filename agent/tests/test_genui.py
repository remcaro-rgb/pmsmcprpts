"""Interfaces drawn in the chat (show_interface): what's checked, and what's streamed and saved."""

import copy
import json
from types import SimpleNamespace

import pytest
from jiter import from_json

from fakes import text_reply, tool_calls
from pms_agent import genui
from pms_agent.conversations import Conversation, compact_events
from test_loop import make_agent, names, run

pytestmark = pytest.mark.anyio

ASK = {"event": {"name": "channels", "userMessage": "Show ADR by channel"}}
DASHBOARD = {"components": [
    {"id": "root", "component": "Column", "gap": 3, "children": ["tiles", "table"]},
    {"id": "tiles", "component": "Grid", "columns": 2, "children": ["adr"]},
    {"id": "adr", "component": "StatTile", "label": "ADR", "value": "€147", "tone": "up", "series": [1, None, 2.5], "onSelect": ASK},
    {"id": "table", "component": "DataTable", "columns": [{"key": "hotel", "label": "Hotel"}], "rows": [{"hotel": "LIS"}]},
]}
FORM = {"data": {"hotel": "LIS"}, "components": [
    {"id": "root", "component": "Form", "children": ["hotel", "send"],
     "onSubmit": {"event": {"name": "go", "userMessage": "Compare", "context": {"Hotel": {"@path": "/hotel"}}}}},
    {"id": "hotel", "component": "HotelPicker", "hotels": [{"code": "LIS", "name": "Lisbon"}], "value": {"@path": "/hotel"}},
    {"id": "send", "component": "Button", "label": "Compare", "submit": True}]}


@pytest.fixture
def anyio_backend():
    return "asyncio"


def changed(change) -> list[str]:
    args = copy.deepcopy(DASHBOARD)
    change(args["components"])
    return genui.problems(args)


def test_good_interfaces_pass():
    assert genui.problems(DASHBOARD) == []
    assert genui.problems(FORM) == []


@pytest.mark.parametrize("change, problem", [
    (lambda c: c[2].update(component="Globe"), "no such component"),
    (lambda c: c[2].update(tone="great"), "'great' is not one of"),
    (lambda c: c[2].pop("value"), "'value' is a required property"),
    (lambda c: c[2].update(href="https://example.com"), "'href' was unexpected"),
    (lambda c: c[2].update(onSelect="channels"), "onSelect must be"),
    (lambda c: c[2].update(onSelect={"event": {"name": "x"}}), "needs a userMessage"),
    (lambda c: c[1].update(children="adr"), "must be a list of component ids"),
    (lambda c: c[1].update(children=["adr", "revpar"]), "child 'revpar' is not in components"),
    (lambda c: c[1].update(children=[]), "'adr' is in no container's children"),
    (lambda c: c[3].update(id="adr"), "Two components have the id 'adr'"),
    (lambda c: c[1].update(children=["adr", "table"]), "only one parent"),
    (lambda c: c.reverse(), 'The first component must be the container with the id "root"'),
])
def test_mistakes_are_named(change, problem):
    assert problem in "\n".join(changed(change))


@pytest.mark.parametrize("args", [{}, {"components": []}, {"components": "none"}, {"components": ["root"]}, [], None])
def test_input_of_the_wrong_shape(args):
    assert genui.problems(args) == ["components must be a list of components."]


@pytest.mark.parametrize("bad", [None, "", 7, ["root"], {"id": "root"}])
def test_every_component_needs_an_id(bad):
    assert "needs an id" in changed(lambda c: c[2].update(id=bad))[0]


def example(schema: dict):
    """A value that fits a schema of the catalog, with every property."""
    if "anyOf" in schema:
        return example(schema["anyOf"][-1])
    if "enum" in schema:
        return schema["enum"][0]
    kind = schema["type"] if "type" in schema else "string"
    kind = kind if isinstance(kind, str) else kind[0]
    if kind == "object":
        return {name: example(prop) for name, prop in schema.get("properties", {}).items()}
    if kind == "array":
        return [example(schema["items"])]
    return {"string": "leaf"[:schema.get("maxLength")], "number": 1, "integer": 1, "boolean": True}[kind]


@pytest.mark.parametrize("name", genui.COMPONENTS)
def test_every_component_is_checked(name):
    """With all its props set (the string "leaf" is the id of the only child), then with a wrong one."""
    known = genui.COMPONENTS[name]
    drawn = {**example(known["props"]), **{e: ASK for e in known["events"]}, "id": "it", "component": name}
    leaf = {"id": "leaf", "component": "Divider"}
    drawn.update({slot: ["leaf"] for slot in known["slots"]})
    children = ["it"] if known["slots"] or name == "Tabs" else ["it", "leaf"]
    interface = {"components": [{"id": "root", "component": "Column", "children": children}, drawn, leaf]}
    assert genui.problems(interface) == []
    for prop in known["props"]["properties"]:
        wrong = {"components": [interface["components"][0], {**drawn, prop: {"not": "this"}}, leaf]}
        assert any(f"{prop}: " in p for p in genui.problems(wrong)), prop


def test_tabs_name_their_panels():
    tabs = {"components": [
        {"id": "root", "component": "Tabs", "tabs": [{"title": "Rooms", "child": "rooms"}, {"title": "Food", "child": "food"}]},
        {"id": "rooms", "component": "Text", "text": "Rooms"}, {"id": "food", "component": "Text", "text": "Food"}]}
    assert genui.problems(tabs) == []
    tabs["components"][0]["tabs"][1]["child"] = "drinks"
    assert "child 'drinks' is not in components" in genui.problems(tabs)[0]
    tabs["components"][0]["tabs"][1]["child"] = {"id": "food"}
    assert "tabs.1.child: {'id': 'food'} is not of type 'string'" in genui.problems(tabs)[0]


def test_too_big():
    rows = {"components": [{**DASHBOARD["components"][3], "id": "root", "rows": [{"hotel": "x" * 100}] * 800}]}
    assert "too big" in genui.problems(rows)[0]


def test_the_catalog_has_no_way_out_to_other_addresses():
    for name in ("Image", "Map", "HtmlView", "Video", "Link", "LinkCard"):
        assert name not in genui.COMPONENTS
    assert "href" not in genui.COMPONENTS["Button"]["props"]["properties"]


def test_operations_only_grow_while_the_input_is_written():
    text = json.dumps({"data": FORM["data"], "components": FORM["components"]})
    before: list = []
    for end in range(1, len(text)):
        event = genui.surface_event("t1", from_json(text[:end].encode(), partial_mode=True), "streaming")
        ops = event["data"]["content"]["operations"]
        assert ops[:len(before)] == before
        before = ops
    final = genui.surface_event("t1", FORM, "ready")["data"]["content"]["operations"]
    assert final[:len(before)] == before
    assert [next(k for k in op if k != "version") for op in final] == ["createSurface", "updateDataModel", *["updateComponents"] * 3]


def drawing(call_id: str, args: dict):
    """A reply that draws an interface, its input arriving in pieces."""
    reply = tool_calls((call_id, genui.NAME, args))
    text = json.dumps(args)
    reply.events += [SimpleNamespace(type="input_json", partial_json="", snapshot=from_json(text[:end].encode(), partial_mode=True))
                     for end in range(20, len(text), 20)]
    return reply


async def test_the_interface_shows_as_it_is_written():
    agent, client = make_agent(drawing("t1", DASHBOARD), text_reply("ADR is up."))
    conv = Conversation("c1")
    events = await run(agent, conv, "How is ADR?")
    drawn = [e["data"] for e in events if e["event"] == "ui"]
    assert [d["content"]["status"] for d in drawn] == ["streaming"] * (len(drawn) - 1) + ["ready"]
    assert [len(d["content"]["operations"]) for d in drawn] == [1, 2, 3, 4, 5]
    assert {d["id"] for d in drawn} == {"genui:ui_t1"}
    assert drawn[-1]["content"]["operations"][3]["updateComponents"]["components"] == [DASHBOARD["components"][2]]
    # The steps shown under the answer don't repeat what was drawn.
    assert next(e["data"] for e in events if e["event"] == "tool_call")["input"] == {}
    assert conv.messages[2]["content"][0]["content"] == "The interface is shown in the chat."
    # Saved once, in its place before the text.
    assert names(compact_events(events)) == ["thinking", "tool_start", "ui", "tool_call", "tool_result", "text", "done"]
    assert compact_events(events)[2]["data"] == drawn[-1]
    tool = client.messages.requests[0]["tools"][-1]
    assert tool["name"] == genui.NAME and tool["eager_input_streaming"] is True
    assert "Interactive answers:" in client.messages.requests[0]["system"]


async def test_a_mistake_goes_back_to_the_assistant():
    wrong = {"components": [{"id": "root", "component": "Column", "children": ["x"]}]}
    agent, _ = make_agent(tool_calls(("t1", genui.NAME, wrong)), tool_calls(("t2", genui.NAME, DASHBOARD)), text_reply("Done."))
    conv = Conversation("c1")
    events = await run(agent, conv, "How is ADR?")
    drawn = [(e["data"]["id"], e["data"]["content"]["status"], len(e["data"]["content"]["operations"])) for e in events if e["event"] == "ui"]
    assert drawn == [("genui:ui_t1", "error", 0), ("genui:ui_t2", "ready", 5)]
    result = conv.messages[2]["content"][0]
    assert result["is_error"] is True and "child 'x' is not in components" in result["content"]


async def test_scheduled_tasks_draw_nothing():
    agent, client = make_agent(text_reply("Occupancy is 80%."))
    async for _ in agent.run_turn(Conversation("c1"), "Occupancy", scheduled=True):
        pass
    request = client.messages.requests[0]
    assert genui.NAME not in {t["name"] for t in request["tools"]} and genui.NAME not in request["system"]

import { describe, expect, it } from "vitest";
import { answerText, applyEvent, chartOf, groupConversations, isShown, splitSuggestions, httpErrorMessage, isTableResult, messagesFromSaved, shortDate, type AssistantMessage } from "./chat";

const empty = (): AssistantMessage => ({ role: "assistant", id: "a1", parts: [], status: "streaming" });

function run(events: [string, unknown][]): AssistantMessage {
  return events.reduce((m, [event, data]) => applyEvent(m, { event, data }), empty());
}

describe("applyEvent", () => {
  it("builds parts in stream order, merging consecutive deltas", () => {
    const table = { dataset_id: "ds_1", columns: [{ name: "n", type: "int8" }], rows: [[1]], row_count: 1 };
    const m = run([
      ["thinking", { text: "Need " }],
      ["thinking", { text: "KPIs." }],
      ["tool_start", { id: "t1", name: "get_kpis" }],
      ["tool_call", { id: "t1", name: "get_kpis", input: { start: "2026-07-01" } }],
      ["tool_result", { id: "t1", name: "get_kpis", is_error: false, result: table }],
      ["text", { text: "Occupancy " }],
      ["text", { text: "was high." }],
      ["done", { stop_reason: "end_turn", usage: { input_tokens: 10, output_tokens: 5 } }],
    ]);
    expect(m.status).toBe("done");
    expect(m.usage?.output_tokens).toBe(5);
    expect(m.parts).toEqual([
      { kind: "thinking", text: "Need KPIs." },
      { kind: "tool", id: "t1", name: "get_kpis", status: "done", input: { start: "2026-07-01" }, result: table },
      { kind: "text", text: "Occupancy was high." },
    ]);
  });

  it("tracks parallel tool calls and failures independently", () => {
    const m = run([
      ["tool_start", { id: "t1", name: "run_sql" }],
      ["tool_start", { id: "t2", name: "run_sql" }],
      ["tool_result", { id: "t2", name: "run_sql", is_error: true, result: "bad column" }],
    ]);
    expect(m.parts.map((p) => p.kind === "tool" && p.status)).toEqual(["running", "error"]);
  });

  it("records refusals and errors", () => {
    expect(run([["refusal", { message: "Declined." }]])).toMatchObject({ status: "refused", error: "Declined." });
    expect(run([["error", { message: "Boom" }]])).toMatchObject({ status: "error", error: "Boom" });
  });
});

describe("interfaces", () => {
  const ui = (surfaceId: string, status: string, operations: number) => ["ui", {
    id: `genui:${surfaceId}`, activityType: "generative-ui-surface",
    content: { surfaceId, target: "chat", catalogId: "goliatt/genui@1", operations: Array(operations).fill({ version: "1.0" }), status, rejected: [] },
  }] as [string, unknown];
  const shown = (m: AssistantMessage) => m.parts.flatMap((p) => (p.kind === "interface" && isShown(p, m) ? [p.id] : []));

  it("grow in place, each event with all of it", () => {
    const m = run([ui("a", "streaming", 1), ui("a", "streaming", 2), ["text", { text: "Up." }], ui("a", "ready", 3)]);
    expect(m.parts.map((p) => p.kind)).toEqual(["interface", "text"]);
    expect(m.parts[0]).toMatchObject({ id: "genui:a", content: { status: "ready" } });
    expect(answerText(m)).toBe("Up.");
  });

  it("show while they are written, and not when they failed or were cut off", () => {
    expect(shown(run([ui("a", "streaming", 1)]))).toEqual([]);
    const writing = run([ui("a", "error", 0), ui("b", "streaming", 2)]);
    expect(shown(writing)).toEqual(["genui:b"]);
    expect(shown({ ...writing, status: "stopped" })).toEqual([]);
    expect(shown({ ...applyEvent(writing, { event: ui("b", "ready", 3)[0], data: ui("b", "ready", 3)[1] }), status: "done" })).toEqual(["genui:b"]);
  });

  it("of a kind this version doesn't know are left out", () => {
    expect(run([["ui", { id: "x", activityType: "other", content: {} }]]).parts).toEqual([]);
  });
});

describe("helpers", () => {
  it("recognizes table results", () => {
    expect(isTableResult({ columns: [], rows: [] })).toBe(true);
    expect(isTableResult({ relations: [] })).toBe(false);
    expect(isTableResult("text")).toBe(false);
  });

  it("formats HTTP errors from the agent", () => {
    expect(httpErrorMessage(409, '{"detail": "Busy."}')).toBe("Busy.");
    expect(httpErrorMessage(422, '{"detail": [{"msg": "too short"}]}')).toBe("too short");
    expect(httpErrorMessage(502, "<html>")).toBe("Request failed (502).");
  });
});

describe("saved conversations", () => {
  it("replays each answer's events", () => {
    const messages = messagesFromSaved({
      id: "conv_1",
      title: "Occupancy",
      updated: 0,
      turns: [
        {
          user: "Occupancy?",
          events: [
            { event: "tool_start", data: { id: "t1", name: "get_kpis" } },
            { event: "tool_result", data: { id: "t1", name: "get_kpis", is_error: false, result: { rows: [] } } },
            { event: "text", data: { text: "It was 81%." } },
            { event: "done", data: { usage: { input_tokens: 1, output_tokens: 2 } } },
          ],
        },
        { user: "Thanks", events: [{ event: "text", data: { text: "You're welcome." } }] },
      ],
    });
    expect(messages.map((m) => m.role)).toEqual(["user", "assistant", "user", "assistant"]);
    const first = messages[1] as AssistantMessage;
    expect(first.status).toBe("done");
    expect(first.parts.map((p) => p.kind)).toEqual(["tool", "text"]);
    expect(first.usage?.output_tokens).toBe(2);
    expect((messages[3] as AssistantMessage).status).toBe("done");
    expect(new Set(messages.map((m) => m.id)).size).toBe(4);
  });

  it("formats dates for the list", () => {
    const now = new Date(2026, 9, 17, 18, 0);
    expect(shortDate(new Date(2026, 9, 17, 9, 5).getTime() / 1000, now)).toBe("09:05");
    expect(shortDate(new Date(2026, 9, 15, 9, 5).getTime() / 1000, now)).toBe("Thu");
    expect(shortDate(new Date(2026, 8, 2).getTime() / 1000, now)).toBe("2 Sept");
    expect(shortDate(new Date(2026, 9, 15, 9, 5).getTime() / 1000, now, "es")).toBe("jue");
    expect(shortDate(new Date(2026, 8, 2).getTime() / 1000, now, "es")).toBe("2 sept");
  });
});

describe("chartOf", () => {
  it("accepts Vega-Lite charts and charts saved before them, nothing else", () => {
    const vega = { kind: "vega-lite", title: "t", spec: { mark: "bar" }, config: {}, locale: {}, table: {} };
    expect(chartOf({ chart: vega })).toBe(vega);
    const legacy = { title: "t", svg_light: "<svg/>", svg_dark: "<svg/>" };
    expect(chartOf({ chart: legacy })).toBe(legacy);
    expect(chartOf({ chart: { kind: "vega-lite" } })).toBeNull();
    expect(chartOf({ rows: [] })).toBeNull();
    expect(chartOf(null)).toBeNull();
  });
});

describe("groupConversations", () => {
  it("puts pinned first, then today, yesterday, this week and earlier", () => {
    const now = new Date(2026, 9, 24, 12);
    const at = (days: number) => new Date(2026, 9, 24 - days, 9).getTime() / 1000;
    const list = [
      { id: "a", title: "A", updated: at(0) },
      { id: "b", title: "B", updated: at(1) },
      { id: "c", title: "C", updated: at(3), pinned: true },
      { id: "d", title: "D", updated: at(4) },
      { id: "e", title: "E", updated: at(30) },
    ];
    expect(groupConversations(list, now).map((g) => [g.key, g.items.map((c) => c.id).join("")])).toEqual([
      ["pinned", "c"], ["today", "a"], ["yesterday", "b"], ["week", "d"], ["earlier", "e"],
    ]);
  });
});

describe("splitSuggestions", () => {
  it("takes the follow-up questions off the end of an answer", () => {
    const text = "Occupancy is up.\n\n```suggestions\n- Break it down by channel\n- Compare with 2024\n```";
    expect(splitSuggestions(text)).toEqual({
      text: "Occupancy is up.",
      suggestions: ["Break it down by channel", "Compare with 2024"],
    });
  });

  it("hides a block that is still streaming", () => {
    expect(splitSuggestions("Done.\n\n```sugg")).toEqual({ text: "Done.", suggestions: [] });
    expect(splitSuggestions("Done.\n``")).toEqual({ text: "Done.", suggestions: [] });
    expect(splitSuggestions("Done.\n```suggestions\n- One que")).toEqual({ text: "Done.", suggestions: ["One que"] });
    expect(splitSuggestions("Code: ```sql").text).toBe("Code: ```sql");
    expect(splitSuggestions("No block here.")).toEqual({ text: "No block here.", suggestions: [] });
  });
});

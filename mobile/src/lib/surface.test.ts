import { clickText, dateOf, dateText, missing, readSurface, withValue, type Click } from "./surface";

const write = (...components: Record<string, unknown>[]) => components.map((c) => ({ version: "1.0", updateComponents: { surfaceId: "ui_1", components: [c] } }));
const FORM = [
  { version: "1.0", createSurface: { surfaceId: "ui_1", catalogId: "x" } },
  { version: "1.0", updateDataModel: { surfaceId: "ui_1", path: "/", value: { hotel: "LIS" } } },
  ...write(
    { id: "root", component: "Card", children: ["form"] },
    { id: "form", component: "Form", children: ["hotel", "note", "later"] },
    { id: "hotel", component: "HotelPicker", value: { "@path": "/hotel" }, hotels: [] },
    { id: "note", component: "TextField", label: "Note", value: { "@path": "/more/note" }, required: true },
  ),
];
const CLICK: Click = {
  event: { name: "compare", userMessage: "Compare these", context: { Hotel: { "@path": "/hotel" }, Note: { "@path": "/more/note" }, Rooms: 3 } },
};

test("an interface is read as far as it's written", () => {
  const { root, data } = readSurface(FORM);
  expect(data).toEqual({ hotel: "LIS" });
  expect(root?.children[0].children.map((c) => c.id)).toEqual(["hotel", "note"]);
  expect(readSurface(FORM.slice(0, 2)).root).toBeNull();
});

test("tabs hold their panels, and nothing holds itself", () => {
  const { root } = readSurface(
    write(
      { id: "root", component: "Tabs", tabs: [{ title: "Rooms", child: "rooms" }, { title: "Food", child: "food" }] },
      { id: "rooms", component: "Column", children: ["rooms", "root", "text"] },
      { id: "text", component: "Text", text: "Hello" },
    ),
  );
  expect(root?.children.map((c) => c.id)).toEqual(["rooms"]);
  expect(root?.children[0].children.map((c) => c.id)).toEqual(["text"]);
});

test("a click says what was entered, without what is empty", () => {
  const { root, data } = readSurface(FORM);
  expect(clickText(CLICK, data)).toBe("Compare these\n\nHotel: LIS\nRooms: 3");
  expect(missing(root!, data)).toEqual(["note"]);
  const typed = withValue(withValue(data, "/hotel", "BCN"), "/more/note", "weekends only");
  expect(clickText(CLICK, typed)).toBe("Compare these\n\nHotel: BCN\nNote: weekends only\nRooms: 3");
  expect(missing(root!, typed)).toEqual([]);
  expect(clickText({ event: { name: "more", userMessage: "Tell me more" } }, data)).toBe("Tell me more");
});

test("a field that isn't bound keeps what's entered", () => {
  const { root, data } = readSurface(write({ id: "root", component: "Form", children: ["n"] }, { id: "n", component: "TextField", value: "one" }));
  expect(root?.children[0].props.value).toEqual({ "@path": "/#n" });
  expect(withValue(data, "/#n", "two")).toEqual({ "#n": "two" });
});

test("dates and times are written as they were read", () => {
  expect(dateText(dateOf("2026-07-01")!, "date")).toBe("2026-07-01");
  expect(dateText(dateOf("09:05")!, "time")).toBe("09:05");
  expect(dateText(dateOf("2026-12-31T23:59")!, "datetime")).toBe("2026-12-31T23:59");
  expect(dateOf(undefined)).toBeNull();
  expect(dateOf("next week")).toBeNull();
});

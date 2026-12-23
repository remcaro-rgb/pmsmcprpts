// An interface the assistant drew in its answer (A2UI, agent/pms_agent/genui.py), read into a tree of
// components and the values of its fields. components/Interface.tsx draws it.

export type Props = Record<string, unknown>;
export type Part = { id: string; name: string; props: Props; children: Part[] };
export type Click = { event: { name: string; userMessage: string; context?: Props } };

const record = (v: unknown): Props => (v && typeof v === "object" && !Array.isArray(v) ? (v as Props) : {});
const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);

const FIELDS = ["TextField", "Select", "CheckBox", "RadioGroup", "SegmentedControl", "DateTimeInput", "HotelPicker"];

/** The interface so far. While it's being written, the components whose turn hasn't come are left out. */
export function readSurface(operations: Props[]): { root: Part | null; data: Props } {
  const components = new Map<string, Props>();
  let data: Props = {};
  for (const op of operations) {
    if (op.updateDataModel) data = record(record(op.updateDataModel).value);
    for (const c of list(record(op.updateComponents).components).map(record)) components.set(String(c.id), c);
  }
  const placed = new Set<string>(); // each has one place, so that nothing can hold itself
  const read = (id: unknown): Part[] => {
    const found = components.get(String(id));
    if (!found || placed.has(String(id))) return [];
    placed.add(String(id));
    const { id: _, component, children, ...props } = found;
    if (FIELDS.includes(String(component)) && pathOf(props.value) === null) {
      // Not bound to anything: it still keeps what's entered.
      data = { ...data, [`#${id}`]: props.value };
      props.value = { "@path": `/#${id}` };
    }
    const inside = component === "Tabs" ? list(props.tabs).map((tab) => record(tab).child) : list(children);
    return [{ id: String(id), name: String(component), props, children: inside.flatMap(read) }];
  };
  const [root = null] = read("root");
  return { root, data };
}

/** Where a value comes from, when it's bound to a field: {"@path": "/hotel"}. */
export const pathOf = (value: unknown): string | null => {
  const path = record(value)["@path"];
  return typeof path === "string" ? path : null;
};

const steps = (path: string) => path.split("/").filter(Boolean).map((s) => s.replace(/~1/g, "/").replace(/~0/g, "~"));

export const valueAt = (data: Props, path: string): unknown => steps(path).reduce<unknown>((at, step) => (at as Props | null | undefined)?.[step], data);

const put = (data: Props, [first, ...rest]: string[], value: unknown): Props =>
  first === undefined ? data : { ...data, [first]: rest.length ? put(record(data[first]), rest, value) : value };

export const withValue = (data: Props, path: string, value: unknown): Props => put(data, steps(path), value);

/** A prop with the values it's bound to in place, at any depth. */
export function resolved(value: unknown, data: Props): unknown {
  const path = pathOf(value);
  if (path !== null) return valueAt(data, path);
  if (Array.isArray(value)) return value.map((v) => resolved(v, data));
  return value && typeof value === "object" ? Object.fromEntries(Object.entries(value).map(([k, v]) => [k, resolved(v, data)])) : value;
}

/** What a click asks, as the website writes it: the event's message, then what was entered. */
export function clickText({ event }: Click, data: Props): string {
  const entered = Object.entries(record(resolved(event.context, data)))
    .filter(([, value]) => value !== undefined && value !== null)
    .map(([name, value]) => `${name}: ${typeof value === "object" ? JSON.stringify(value) : value}`);
  return [event.userMessage, ...(entered.length ? [entered.join("\n")] : [])].join("\n\n");
}

/** The required fields of a form that are still empty. */
export function missing(part: Part, data: Props): string[] {
  const empty = part.props.required === true && !String(resolved(part.props.value, data) ?? "").trim();
  return [...(empty ? [part.id] : []), ...part.children.flatMap((c) => missing(c, data))];
}

export type DateMode = "date" | "time" | "datetime";

const pad = (n: number) => String(n).padStart(2, "0");

/** "2026-07-01", "09:30" or "2026-07-01T09:30", on this phone's clock. */
export function dateOf(text: unknown): Date | null {
  const [, year, month, day, hour, minute] = /^(?:(\d{4})-(\d\d)-(\d\d))?T?(?:(\d\d):(\d\d))?/.exec(String(text ?? "")) ?? [];
  if (!year && !hour) return null;
  return new Date(Number(year ?? 2026), Number(month ?? 1) - 1, Number(day ?? 1), Number(hour ?? 0), Number(minute ?? 0));
}

export function dateText(date: Date, mode: DateMode): string {
  const day = `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
  const time = `${pad(date.getHours())}:${pad(date.getMinutes())}`;
  return mode === "date" ? day : mode === "time" ? time : `${day}T${time}`;
}

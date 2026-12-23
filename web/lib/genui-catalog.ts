// What the assistant can compose in an answer: this app's own components, each with a schema of its
// props and when to use it, and the standard A2UI ones it's told about. No React, CSS or browser code
// here, so another client (the mobile app) can pair the same catalog with its own components;
// app/genui.tsx pairs it with the website's. Props are plain data.
//
// The agent service reads a copy, agent/pms_agent/genui_catalog.json. After a change here or in
// app/genui.tsx, write it again with `npm test -- -u` (a test fails while it's out of date).

import { z } from "zod";

/** Surfaces are pinned to this id: raise the number when a change would break saved ones. */
export const GENUI_ID = "goliatt/genui@1";

const noArguments = z.object({});

export const catalog = {
  StatTile: {
    description:
      "One key figure with its change and a small trend line (occupancy, ADR, RevPAR, revenue). Put two to four in a Grid at the top of a dashboard.",
    props: z.object({
      label: z.string().describe('What it measures and when: "ADR · this month"'),
      value: z.string().describe('The figure as shown, with its unit: "78.4%", "€147", "COP 186.4 M"'),
      note: z.string().optional().describe('The change or a short note: "+6.1 pp vs 2025"'),
      tone: z.enum(["up", "down", "flat"]).optional().describe('Colour of the note: "up" is good, "down" is bad. Default "flat"'),
      series: z.array(z.number().nullable()).optional().describe("The figure over time, oldest first, for the trend line"),
    }),
    events: {
      onSelect: { description: "Sent when the user clicks the tile. Bind it to ask for the detail behind the figure.", parameters: noArguments },
    },
  },
  DataTable: {
    description:
      "A table of figures by hotel, channel, room type or date. It writes money, percentages and dates the way the app does and lines numbers up.",
    props: z.object({
      title: z.string().optional(),
      columns: z.array(
        z.object({
          key: z.string().describe("The field of each row"),
          label: z.string(),
          format: z
            .enum(["text", "number", "money", "percent", "date"])
            .optional()
            .describe('Default "text". "percent" takes fractions: 0.784 shows as 78.4%. "date" takes YYYY-MM-DD'),
        }),
      ),
      rows: z.array(z.record(z.string(), z.union([z.string(), z.number(), z.null()]))).describe('For example {"channel": "Direct web", "revenue": 18400}'),
      currency: z.string().length(3).optional().describe('ISO code for the money columns, the hotel\'s currency. Default "EUR"'),
    }),
  },
  RecommendationCard: {
    description: "One recommended action for the hotel: what to do, why, and what is at stake. Use it for advice, one card for each action, most valuable first.",
    props: z.object({
      title: z.string().describe("A short imperative phrase"),
      detail: z.string().describe("Why, in at most two sentences, with the figures behind it"),
      impact: z.string().optional().describe('What is at stake, in a few words: "€18,400 at risk"'),
      kind: z.enum(["money", "risk", "info"]).optional().describe('Colour of the impact. Default "info"'),
      hotel: z.string().optional().describe("The hotel's name, when there is more than one"),
    }),
    events: {
      onAsk: { description: 'Sent when the user clicks "See the analysis". Without it the card has no button.', parameters: noArguments },
    },
  },
  HotelPicker: {
    description: 'Picks one hotel from a list, with a search box. Bind value with { "@path": "/x" } to read the chosen code.',
    props: z.object({
      label: z.string().optional().describe("The visible label of the field"),
      hotels: z.array(z.object({ code: z.string(), name: z.string() })),
      value: z.string().optional().describe("The code of the chosen hotel"),
    }),
    writable: ["value"],
  },
} as const;

export type StatTileProps = z.infer<typeof catalog.StatTile.props>;
export type DataTableProps = z.infer<typeof catalog.DataTable.props>;
export type RecommendationCardProps = z.infer<typeof catalog.RecommendationCard.props>;
export type HotelPickerProps = z.infer<typeof catalog.HotelPicker.props>;

/** The standard A2UI components the assistant is told about, with the props it may set: enough to lay
 * out, label, chart and ask. Left out: anything that loads an outside address (Image, Map, HtmlView,
 * a Button's href) and the fine tuning of sizes and colours, which the theme decides. */
export const STANDARD_COMPONENTS: Record<string, { props: string[]; description?: string }> = {
  Column: { props: ["children", "gap", "align"], description: "Stacks its children. The usual root." },
  Row: { props: ["children", "gap", "align", "justify", "wrap"], description: "Puts its children side by side." },
  Grid: { props: ["children", "columns", "gap"], description: "Equal columns, fewer on a phone. For StatTiles and pairs of charts." },
  Card: { props: ["children", "gap"], description: "A bordered panel for a group of controls. Tiles, tables, charts and recommendations have their own border: never put them in one." },
  Divider: { props: [], description: "A line between two groups." },
  Tabs: { props: ["tabs"], description: 'One panel at a time, switched without asking you again: "tabs": [{"title": "By channel", "child": "channels"}].' },
  Title: { props: ["text", "size"], description: "A heading." },
  Text: { props: ["text", "color", "size"], description: "A short paragraph; takes inline markdown (**bold**)." },
  Caption: { props: ["text"], description: "Small secondary text: the period, the source, a note." },
  Badge: { props: ["label", "color"], description: "A status word. Colours only for status." },
  Button: { props: ["label", "variant", "submit", "disabled", "onClick"], description: 'Variant "primary" for the one main action. With submit it sends the Form around it, else onClick.' },
  Form: { props: ["children", "label", "gap", "onSubmit"], description: "Fields and a submit Button, stacked. Sends onSubmit." },
  TextField: { props: ["label", "value", "placeholder", "variant", "required"] },
  Select: { props: ["label", "options", "value", "placeholder", "required"] },
  CheckBox: { props: ["label", "value"] },
  RadioGroup: { props: ["label", "options", "value", "direction"] },
  SegmentedControl: { props: ["label", "options", "value"] },
  DateTimeInput: { props: ["label", "value", "enableDate", "enableTime", "min", "max", "required"] },
  Chart: {
    props: ["chartType", "data", "xKey", "series", "stacked", "layout", "yAxis", "format", "currency", "title"],
    description: 'A chart the user can switch to other types, open full screen and read as a table. "data" is a list of objects, "xKey" the field of the category (dates as YYYY-MM-DD) and "series" the value fields. At most about 60 rows.',
  },
};

type Schema = { properties?: Record<string, unknown>; required?: string[] };
type Manifest = Record<string, { description?: string; props: Schema; events?: Record<string, { description?: string }>; slots?: Record<string, string> }>;

const pick = <T,>(all: Record<string, T> | undefined, names: string[] | undefined): Record<string, T> =>
  Object.fromEntries(Object.entries(all ?? {}).filter(([name]) => !names || names.includes(name)));

/** A schema that stands on its own: a component's id, which A2UI defines in another file, is a string. */
function standalone(schema: unknown): unknown {
  if (Array.isArray(schema)) return schema.map(standalone);
  if (typeof schema !== "object" || schema === null) return schema;
  const { $ref, ...rest } = schema as Record<string, unknown>;
  if ($ref !== undefined && !String($ref).endsWith("/ComponentId")) throw new Error(`The assistant's copy of the catalog can't refer to ${$ref}`);
  const own = Object.fromEntries(Object.entries(rest).map(([key, value]) => [key, standalone(value)]));
  return $ref === undefined ? own : { type: "string", ...own };
}

/** The catalog as the agent service reads it, from the manifest of createGenerativeUI's components. */
export function agentCatalog(manifest: Manifest) {
  const names = [...Object.keys(catalog), ...Object.keys(STANDARD_COMPONENTS)];
  return {
    id: GENUI_ID,
    components: Object.fromEntries(
      names.map((name) => {
        const { description, props, events, slots } = manifest[name];
        const standard = STANDARD_COMPONENTS[name];
        const properties = standalone(pick(props.properties, standard?.props)) as Record<string, unknown>;
        return [
          name,
          {
            description: standard?.description ?? description,
            props: { type: "object", properties, required: (props.required ?? []).filter((p) => p in properties), additionalProperties: false },
            events: pick(events, standard?.props),
            slots: pick(slots, standard?.props),
          },
        ];
      }),
    ),
  };
}

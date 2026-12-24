// An interface the assistant drew in its answer (tiles, charts, tables, forms, buttons), with the
// app's own components. The website draws the same ones in web/app/genui.tsx; what each takes is in
// web/lib/genui-catalog.ts. A click asks the assistant the next question.

import { Component, createContext, use, useMemo, useState, type ComponentType, type ReactNode } from "react";
import { Platform, StyleSheet, useWindowDimensions, View, type KeyboardTypeOptions, type ViewStyle } from "react-native";
import type { SurfaceContent } from "@web/chat";
import { chartPayload, type ChartProps } from "@web/genui-chart";
import { tableFigures, type TableProps } from "@web/genui-table";
import type { Recommendation } from "@web/home";
import { useSettings, useTexts } from "@/lib/settings";
import { clickText, dateOf, dateText, missing, pathOf, readSurface, resolved, withValue, type Click, type Part, type Props } from "@/lib/surface";
import { useColors, type Colors } from "@/lib/theme";
import { useAsking } from "./Asking";
import { Chart } from "./Chart";
import { DatePick } from "./DatePick";
import { FiguresTable } from "./FiguresTable";
import { Icon } from "./Icon";
import { Markdown } from "./Markdown";
import { Recommended } from "./Recommended";
import { Tile } from "./Tile";
import { Badge, Button, Card, Field, Input, Row, T, Tap } from "./ui";

type Surface = {
  data: Props;
  ask: (click: Click) => void;
  enter: (part: Part, value: unknown) => void;
  submit: (form: Part) => void;
  unfilled: string[]; // the required fields that kept a form from being sent
};

const Context = createContext<Surface | null>(null);
const useSurface = () => use(Context)!;

/** What a component is drawn from: its props with their values, and where it is. */
type Drawn<P> = { p: P; part: Part; form?: Part };

export function Interface({ content, onAsk }: { content: SurfaceContent; onAsk: (text: string) => void }) {
  const [entered, setEntered] = useState<Record<string, unknown>>({});
  const [unfilled, setUnfilled] = useState<string[]>([]);
  const { root, data: starting } = useMemo(() => readSurface(content.operations), [content]);
  const data = Object.entries(entered).reduce((all, [path, value]) => withValue(all, path, value), starting);
  const ask = (click: Click) => onAsk(clickText(click, data));
  const surface: Surface = {
    data,
    ask,
    unfilled,
    enter(part, value) {
      const path = pathOf(part.props.value);
      if (path) setEntered((all) => ({ ...all, [path]: value }));
      setUnfilled((ids) => ids.filter((id) => id !== part.id));
    },
    submit(form) {
      const empty = missing(form, data);
      setUnfilled(empty);
      if (!empty.length && form.props.onSubmit) ask(form.props.onSubmit as Click);
    },
  };
  return (
    <Context value={surface}>
      <View testID="interface">{root && <Draw part={root} />}</View>
    </Context>
  );
}

/** One that can't be drawn says so in its place, and leaves the rest of the answer alone. */
class Boundary extends Component<{ failed: string; children: ReactNode }, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError = () => ({ failed: true });
  render() {
    if (!this.state.failed) return this.props.children;
    return (
      <T size="small" soft>
        {this.props.failed}
      </T>
    );
  }
}

function Draw({ part, form }: { part: Part; form?: Part }) {
  const t = useTexts();
  const { data } = useSurface();
  const Drawing = COMPONENTS[part.name];
  if (!Drawing) return null;
  return (
    <Boundary failed={t.interfacePartFailed}>
      <Drawing p={resolved(part.props, data) as Props} part={part} form={form} />
    </Boundary>
  );
}

const all = (part: Part, form?: Part) => part.children.map((child) => <Draw key={child.id} part={child} form={form} />);

// Layout

const MOST = 32;
/** The space between components: steps of 4 points, or a size in pixels as text. */
const space = (gap: unknown, or: number) => Math.min(typeof gap === "number" ? gap * 4 : parseFloat(String(gap)) || or, MOST);

const ALIGN: Record<string, ViewStyle["alignItems"]> = { start: "flex-start", center: "center", end: "flex-end", baseline: "baseline", stretch: "stretch" };
const JUSTIFY: Record<string, ViewStyle["justifyContent"]> = {
  start: "flex-start",
  center: "center",
  end: "flex-end",
  spaceBetween: "space-between",
  spaceAround: "space-around",
  spaceEvenly: "space-evenly",
};

// How narrow each can be next to another: on a phone two small ones share a line, a big one takes it all.
const [SMALL, BIG] = [140, 280];
const WIDTHS: Record<string, number> = {
  ...Object.fromEntries(["StatTile", "TextField", "Select", "CheckBox", "DateTimeInput", "HotelPicker"].map((name) => [name, SMALL])),
  ...Object.fromEntries(["DataTable", "Chart", "RecommendationCard", "Card", "Form", "Tabs", "Grid", "RadioGroup", "SegmentedControl"].map((name) => [name, BIG])),
};

function Column({ p, part, form }: Drawn<{ align?: string; gap?: unknown }>) {
  return <View style={{ gap: space(p.gap, 12), alignItems: ALIGN[p.align ?? ""] }}>{all(part, form)}</View>;
}

function Line({ p, part, form }: Drawn<{ align?: string; justify?: string; wrap?: string; gap?: unknown }>) {
  const boxes = part.children.some((child) => child.name in WIDTHS);
  return (
    <View
      style={{
        flexDirection: "row",
        flexWrap: p.wrap === "nowrap" ? "nowrap" : "wrap",
        gap: space(p.gap, 8),
        alignItems: ALIGN[p.align ?? (boxes ? "stretch" : "center")],
        justifyContent: JUSTIFY[p.justify ?? ""],
      }}
    >
      {part.children.map((child) => (
        <View key={child.id} style={[styles.inLine, child.name in WIDTHS && { flexGrow: 1, flexBasis: WIDTHS[child.name] }]}>
          <Draw part={child} form={form} />
        </View>
      ))}
    </View>
  );
}

function Grid({ p, part, form }: Drawn<{ columns?: unknown; gap?: unknown }>) {
  const window = useWindowDimensions();
  const [width, setWidth] = useState(Math.min(window.width, 720) - 32);
  const gap = space(p.gap, 10);
  const wanted = typeof p.columns === "number" ? p.columns : typeof p.columns === "string" ? p.columns.trim().split(/\s+/).length : 2;
  const narrowest = Math.max(SMALL, ...part.children.map((child) => WIDTHS[child.name] ?? (child.children.length ? BIG : SMALL)));
  const columns = Math.max(1, Math.min(wanted, Math.floor((width + gap) / (narrowest + gap))));
  // A line that isn't full shares its width out.
  const basis = Math.floor((width - gap * (columns - 1)) / columns);
  return (
    <View style={[styles.grid, { gap }]} onLayout={(e) => setWidth(e.nativeEvent.layout.width)}>
      {part.children.map((child) => (
        <View key={child.id} style={{ flexGrow: 1, flexBasis: basis, maxWidth: "100%" }}>
          <Draw part={child} form={form} />
        </View>
      ))}
    </View>
  );
}

function Panel({ p, part, form }: Drawn<{ gap?: unknown }>) {
  return <Card style={{ padding: 14, gap: space(p.gap, 12) }}>{all(part, form)}</Card>;
}

function Divider() {
  const c = useColors();
  return <View style={{ height: 1, backgroundColor: c.border }} />;
}

function Tabs({ p, part, form }: Drawn<{ tabs: { title: string; child: string }[] }>) {
  const [open, setOpen] = useState(0);
  const panel = part.children.find((child) => child.id === p.tabs[open]?.child);
  return (
    <View style={styles.tabs}>
      <Segments role="tab" options={p.tabs.map((tab, i) => ({ value: String(i), label: tab.title }))} value={String(open)} onPick={(i) => setOpen(Number(i))} />
      {panel && <Draw key={panel.id} part={panel} form={form} />}
    </View>
  );
}

function Form({ p, part }: Drawn<{ gap?: unknown; label?: string }>) {
  return (
    <View accessibilityLabel={p.label} style={{ gap: space(p.gap, 14) }}>
      {all(part, part)}
    </View>
  );
}

// Text

const TITLES: Record<string, number> = { sm: 15, md: 17, lg: 19, xl: 21, "2xl": 23 };
const TEXTS: Record<string, number> = { "3xs": 12, "2xs": 12, xs: 13, sm: 14, md: 16, lg: 18 };
const TINTS: Record<string, keyof Colors> = {
  secondary: "soft",
  tertiary: "soft",
  success: "good",
  info: "accentText",
  discovery: "accentText",
  warning: "warn",
  caution: "warn",
  danger: "bad",
};

function Title({ p }: Drawn<{ text: string; size?: string }>) {
  const fontSize = p.size ? (TITLES[p.size] ?? 24) : TITLES.md;
  return (
    <T size="heading" style={{ fontSize }}>
      {p.text}
    </T>
  );
}

function Paragraph({ p }: Drawn<{ text?: string | number; size?: string; color?: string }>) {
  const c = useColors();
  return <Markdown text={String(p.text ?? "")} size={TEXTS[p.size ?? ""]} color={c[TINTS[p.color ?? ""] ?? "text"]} />;
}

function Caption({ p }: Drawn<{ text: string | number }>) {
  return (
    <T size="tiny" soft>
      {p.text}
    </T>
  );
}

const BADGES = { success: "good", danger: "bad", warning: "warn", info: "accent", discovery: "accent" } as const;

// Figures

type StatTileProps = { label: string; value: string; note?: string; tone?: "up" | "down" | "flat"; series?: (number | null)[] };

function StatTile({ p, part }: Drawn<StatTileProps>) {
  const { ask } = useSurface();
  const select = part.props.onSelect as Click | undefined;
  return <Tile label={p.label} value={p.value} note={p.note} tone={p.tone} series={p.series} hint={select?.event.userMessage} onPress={select && (() => ask(select))} />;
}

function DataTable({ p }: Drawn<TableProps & { title?: string }>) {
  const { locale } = useSettings();
  return (
    <Card style={styles.table}>
      {!!p.title && (
        <T size="small" bold style={styles.tableTitle}>
          {p.title}
        </T>
      )}
      <FiguresTable table={tableFigures(p, locale)} />
    </Card>
  );
}

function RecommendationCard({ p, part }: Drawn<Pick<Recommendation, "title" | "detail"> & Partial<Pick<Recommendation, "impact" | "kind">> & { hotel?: string }>) {
  const { ask } = useSurface();
  const analysis = part.props.onAsk as Click | undefined;
  return <Recommended title={p.title} detail={p.detail} impact={p.impact} kind={p.kind} hotel={p.hotel} onAsk={analysis && (() => ask(analysis))} />;
}

function Graph({ p }: Drawn<ChartProps>) {
  const { locale } = useSettings();
  // The props are new objects each time the interface changes; draw again only when they differ.
  const key = JSON.stringify(p);
  const chart = useMemo(() => chartPayload(JSON.parse(key) as ChartProps, locale), [key, locale]);
  return chart && <Chart chart={chart} file={null} />;
}

// Buttons and fields

const KINDS = { default: "plain", primary: "main", soft: "soft", borderless: "bare" } as const;

function Action({ p, part, form }: Drawn<{ label?: string; variant?: keyof typeof KINDS; disabled?: boolean; submit?: boolean }>) {
  const { ask, submit } = useSurface();
  const click = part.props.onClick as Click | undefined;
  return (
    <Button
      label={p.label ?? ""}
      kind={KINDS[p.variant ?? "default"] ?? "plain"}
      disabled={p.disabled}
      onPress={() => {
        if (p.submit && form) submit(form);
        else if (click) ask(click);
      }}
    />
  );
}

/** What a field has in common: its value, how to change it, and whether it was left empty. */
function useField(part: Part) {
  const t = useTexts();
  const { enter, unfilled } = useSurface();
  return { enter: (value: unknown) => enter(part, value), problem: unfilled.includes(part.id) && t.fieldRequired };
}

const KEYBOARDS: Record<string, KeyboardTypeOptions> = { number: "numeric", email: "email-address", url: "url", tel: "phone-pad" };

function TextField({ p, part }: Drawn<{ label?: string; value?: string | number; placeholder?: string; variant?: string }>) {
  const { enter, problem } = useField(part);
  const plain = ["obscured", "email", "url"].includes(p.variant ?? "");
  return (
    <Field label={p.label} problem={problem}>
      <Input
        value={String(p.value ?? "")}
        onChangeText={enter}
        accessibilityLabel={p.label}
        placeholder={p.placeholder}
        multiline={p.variant === "longText"}
        secureTextEntry={p.variant === "obscured"}
        keyboardType={KEYBOARDS[p.variant ?? ""]}
        autoCapitalize={plain ? "none" : "sentences"}
        testID={part.id}
        autoCorrect={!plain}
      />
    </Field>
  );
}

type Option = { value: string; label: string };
const optionsOf = (options: (string | { value: string; label?: string })[] = []): Option[] =>
  options.map((o) => (typeof o === "string" ? { value: o, label: o } : { value: o.value, label: o.label ?? o.value }));

/** The chosen one of a list, which opens when it's tapped. */
function Choice({ label, options, value, placeholder, part }: { label?: string; options: Option[]; value?: string; placeholder?: string; part: Part }) {
  const t = useTexts();
  const c = useColors();
  const { menu } = useAsking();
  const { enter, problem } = useField(part);
  const chosen = options.find((o) => o.value === value)?.label;
  const shown = chosen ?? placeholder ?? t.app.choose;
  return (
    <Field label={label} problem={problem}>
      <Tap
        accessibilityLabel={label ? `${label}: ${shown}` : shown}
        onPress={() => menu(label ?? null, options.map((o) => ({ label: o.label, icon: o.value === value ? "check" : undefined, run: () => enter(o.value) })))}
        style={[styles.choice, { backgroundColor: c.card, borderColor: c.control }]}
      >
        <T soft={!chosen} numberOfLines={1} style={styles.fill}>
          {shown}
        </T>
        <View style={styles.down}>
          <Icon name="chevron" color={c.faint} size={16} />
        </View>
      </Tap>
    </Field>
  );
}

type Options = { label?: string; options?: (string | { value: string; label?: string })[]; value?: string };

function Select({ p, part }: Drawn<Options & { placeholder?: string }>) {
  return <Choice part={part} label={p.label} options={optionsOf(p.options)} value={p.value} placeholder={p.placeholder} />;
}

function HotelPicker({ p, part }: Drawn<{ label?: string; hotels: { code: string; name: string }[]; value?: string }>) {
  const t = useTexts();
  return <Choice part={part} label={p.label} options={p.hotels.map((h) => ({ value: h.code, label: h.name }))} value={p.value} placeholder={t.app.chooseHotel} />;
}

function CheckBox({ p, part }: Drawn<{ label?: string; value?: boolean }>) {
  const c = useColors();
  const { enter } = useField(part);
  const on = p.value === true;
  return (
    <Tap accessibilityRole="checkbox" accessibilityLabel={p.label} accessibilityState={{ checked: on }} onPress={() => enter(!on)} style={styles.check}>
      <View style={[styles.box, on ? { backgroundColor: c.accent, borderColor: c.accent } : { backgroundColor: c.card, borderColor: c.faint }]}>
        {on && <Icon name="check" color={c.onAccent} size={16} />}
      </View>
      <T style={styles.fill}>{p.label}</T>
    </Tap>
  );
}

function RadioGroup({ p, part }: Drawn<Options>) {
  const c = useColors();
  const { enter } = useField(part);
  return (
    <Field label={p.label}>
      <Card>
        {optionsOf(p.options).map((o, i) => (
          <Row
            key={o.value}
            first={i === 0}
            title={o.label}
            accessibilityRole="radio"
            accessibilityState={{ checked: o.value === p.value }}
            end={o.value === p.value && <Icon name="check" color={c.accentText} size={20} />}
            onPress={() => enter(o.value)}
          />
        ))}
      </Card>
    </Field>
  );
}

function SegmentedControl({ p, part }: Drawn<Options>) {
  const { enter } = useField(part);
  return (
    <Field label={p.label}>
      <Segments role="radio" options={optionsOf(p.options)} value={p.value} onPick={enter} />
    </Field>
  );
}

/** Options side by side, one of them chosen: up to three share the line, more may take a second one. */
function Segments({ role, options, value, onPick }: { role: "tab" | "radio"; options: Option[]; value?: string; onPick: (value: string) => void }) {
  const c = useColors();
  return (
    <View accessibilityRole={role === "tab" ? "tablist" : "radiogroup"} style={[styles.segments, { backgroundColor: c.muted }]}>
      {options.map((o) => {
        const on = o.value === value;
        return (
          <Tap
            key={o.value}
            accessibilityRole={role}
            accessibilityState={role === "tab" ? { selected: on } : { checked: on }}
            onPress={() => onPick(o.value)}
            style={[styles.segment, options.length < 4 && styles.even, on && { backgroundColor: c.raised, borderColor: c.border }]}
          >
            <T size="small" bold={on} soft={!on} style={styles.center}>
              {o.label}
            </T>
          </Tap>
        );
      })}
    </View>
  );
}

function DateTimeInput({ p, part }: Drawn<{ label?: string; value?: string; enableDate?: boolean; enableTime?: boolean; min?: string; max?: string }>) {
  const c = useColors();
  const { enter, problem } = useField(part);
  const mode = !p.enableTime ? "date" : p.enableDate ? "datetime" : "time";
  const pick = (
    <DatePick
      mode={mode}
      value={dateOf(p.value)}
      label={p.label ?? ""}
      min={dateOf(p.min) ?? undefined}
      max={dateOf(p.max) ?? undefined}
      onPick={(date) => enter(dateText(date, mode))}
    />
  );
  // As in the iPhone's own forms: its picker comes with a box, and goes on the right.
  if (Platform.OS === "ios") {
    return (
      <Field problem={problem}>
        <View style={styles.day}>
          <T size="small" bold style={styles.fill}>
            {p.label}
          </T>
          {pick}
        </View>
      </Field>
    );
  }
  return (
    <Field label={p.label} problem={problem}>
      <View style={[styles.choice, { backgroundColor: c.card, borderColor: c.control }]}>{pick}</View>
    </Field>
  );
}

/** Every component the assistant is told about (agent/pms_agent/genui_catalog.json). */
export const COMPONENTS: Record<string, ComponentType<Drawn<any>>> = {
  StatTile,
  DataTable,
  RecommendationCard,
  HotelPicker,
  Column,
  Row: Line,
  Grid,
  Card: Panel,
  Divider,
  Tabs,
  Title,
  Text: Paragraph,
  Caption,
  Badge: ({ p }: Drawn<{ label: string; color?: string }>) => <Badge label={p.label} color={BADGES[p.color as keyof typeof BADGES]} />,
  Button: Action,
  Form,
  TextField,
  Select,
  CheckBox,
  RadioGroup,
  SegmentedControl,
  DateTimeInput,
  Chart: Graph,
};

const styles = StyleSheet.create({
  fill: { flex: 1, minWidth: 0 },
  inLine: { flexShrink: 1, maxWidth: "100%" },
  grid: { flexDirection: "row", flexWrap: "wrap" },
  tabs: { gap: 12 },
  table: { overflow: "hidden" },
  tableTitle: { paddingHorizontal: 12, paddingVertical: 10 },
  day: { flexDirection: "row", alignItems: "center", gap: 8, minHeight: 46 },
  choice: { flexDirection: "row", alignItems: "center", gap: 8, minHeight: 46, borderWidth: 1, borderRadius: 12, borderCurve: "continuous", paddingHorizontal: 12 },
  down: { transform: [{ rotate: "90deg" }] },
  check: { flexDirection: "row", alignItems: "center", gap: 12 },
  box: { width: 24, height: 24, borderRadius: 7, borderWidth: 1.5, alignItems: "center", justifyContent: "center" },
  segments: { flexDirection: "row", flexWrap: "wrap", borderRadius: 14, borderCurve: "continuous", padding: 3 },
  even: { flexBasis: 0 },
  center: { textAlign: "center" },
  segment: { flexGrow: 1, alignItems: "center", justifyContent: "center", paddingHorizontal: 10, borderRadius: 11, borderCurve: "continuous", borderWidth: 1, borderColor: "transparent" },
});

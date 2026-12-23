import { useState } from "react";
import { ScrollView, StyleSheet, View } from "react-native";
import { chartOf, type ChartPayload, type FileInfo, type LegacyChart } from "@web/chat";
import { shareFile } from "@/lib/files";
import { useTexts } from "@/lib/settings";
import { useColors, useDark } from "@/lib/theme";
import { useAsking } from "./Asking";
import { Icon, type IconName } from "./Icon";
import { T, Tap } from "./ui";
import VegaChart from "./VegaChart";

/** A chart in an answer: as the types it can switch to, with its data and its picture to share. */
export function Chart({ chart, file }: { chart: NonNullable<ReturnType<typeof chartOf>>; file: FileInfo | null }) {
  const t = useTexts();
  const c = useColors();
  const dark = useDark();
  const { notice } = useAsking();
  const [failed, setFailed] = useState(false);
  const [data, setData] = useState(false);
  const [kind, setKind] = useState<string | null>(null);
  const vega = isVega(chart) ? chart : null;
  const variant = kind ? vega?.variants?.[kind] : undefined;
  const drawn = vega && variant ? { ...vega, spec: { ...variant, data: vega.spec.data } } : vega;
  const types = vega?.type && vega.variants ? [vega.type, ...Object.keys(vega.variants)] : [];

  return (
    <View style={[styles.box, { backgroundColor: c.chart, borderColor: c.border }]} testID="chart">
      {drawn && !failed ? (
        <VegaChart
          chart={drawn}
          dark={dark}
          onFail={async () => setFailed(true)}
          dom={{ matchContents: true, scrollEnabled: false, containerStyle: styles.canvas }}
        />
      ) : (
        <T size="small" soft style={styles.failed}>
          {t.chartFailed}
        </T>
      )}
      <View style={[styles.bar, { borderTopColor: c.border }]}>
        {types.length > 1 &&
          !failed &&
          types.map((k) => {
            const on = (kind ?? vega?.type) === k;
            const icon: "bars" | "area" | "line" = k.includes("bar") ? "bars" : k.includes("area") ? "area" : "line";
            return (
              <Tap
                key={k}
                accessibilityLabel={`${t.chartType}: ${t.chartTypes[icon]}`}
                accessibilityState={{ selected: on }}
                onPress={() => setKind(k === vega?.type ? null : k)}
                style={[styles.type, on && { backgroundColor: c.text }]}
              >
                <Icon name={icon as IconName} color={on ? c.page : c.soft} size={16} />
              </Tap>
            );
          })}
        <View style={styles.fill} />
        {vega && (
          <Tap onPress={() => setData(!data)} accessibilityState={{ expanded: data }} style={styles.link}>
            <T size="small" bold color={c.accentText}>
              {data ? t.hideData : t.showData}
            </T>
          </Tap>
        )}
        {file && (
          <Tap accessibilityLabel={t.app.shareChart} onPress={() => shareFile(file).catch(() => notice(t.app.fileFailed))} style={styles.link}>
            <Icon name="upload" color={c.accentText} />
          </Tap>
        )}
      </View>
      {vega && data && <DataTable table={vega.table} />}
    </View>
  );
}

const isVega = (chart: ChartPayload | LegacyChart): chart is ChartPayload => "kind" in chart;

/** The figures behind a chart: columns as wide as their content, scrolling sideways. */
function DataTable({ table }: { table: ChartPayload["table"] }) {
  const c = useColors();
  return (
    <ScrollView horizontal style={{ borderTopWidth: 1, borderTopColor: c.border }}>
      {table.columns.map((name, i) => (
        <View key={i} style={{ alignItems: table.numeric[i] ? "flex-end" : "flex-start" }}>
          <T size="small" bold soft numberOfLines={1} style={styles.cell}>
            {name}
          </T>
          {table.rows.map((row, r) => (
            <T key={r} size="small" numberOfLines={1} style={[styles.cell, styles.number]}>
              {row[i]}
            </T>
          ))}
        </View>
      ))}
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  fill: { flex: 1 },
  box: { borderWidth: 1, borderRadius: 16, borderCurve: "continuous", overflow: "hidden" },
  canvas: { minHeight: 220, margin: 8 },
  failed: { padding: 16 },
  bar: { flexDirection: "row", alignItems: "center", borderTopWidth: StyleSheet.hairlineWidth, paddingHorizontal: 6 },
  type: { minWidth: 44, minHeight: 34, marginVertical: 5, alignItems: "center", justifyContent: "center", borderRadius: 10 },
  link: { paddingHorizontal: 10, justifyContent: "center" },
  cell: { paddingHorizontal: 12, paddingVertical: 6 },
  number: { fontVariant: ["tabular-nums"] },
});

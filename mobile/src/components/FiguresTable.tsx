import { ScrollView, StyleSheet, View } from "react-native";
import type { ChartPayload } from "@web/chat";
import { useColors } from "@/lib/theme";
import { T } from "./ui";

/** Figures already written, in columns as wide as their content; wide ones scroll sideways. */
export function FiguresTable({ table }: { table: ChartPayload["table"] }) {
  const c = useColors();
  return (
    <ScrollView horizontal style={{ borderTopWidth: 1, borderTopColor: c.border }} contentContainerStyle={styles.table}>
      {table.columns.map((name, i) => (
        <View key={i} style={[styles.column, { alignItems: table.numeric[i] ? "flex-end" : "flex-start" }]}>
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
  table: { minWidth: "100%", justifyContent: "space-between" },
  column: { maxWidth: 260 },
  cell: { paddingHorizontal: 12, paddingVertical: 6 },
  number: { fontVariant: ["tabular-nums"] },
});

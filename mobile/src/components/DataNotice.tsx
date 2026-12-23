import { StyleSheet, View } from "react-native";
import { useTexts } from "@/lib/settings";
import { useColors } from "@/lib/theme";
import { Icon, type IconName } from "./Icon";
import { Card, T } from "./ui";

/** Where the questions and the hotels' data go: read before the first question, and from Account. */
export function DataNotice() {
  const t = useTexts();
  const c = useColors();
  const points: [IconName, string][] = [
    ["spark", t.app.notice.ai],
    ["check", t.app.notice.care],
    ["save", t.app.notice.kept],
  ];
  return (
    <Card style={styles.card}>
      {points.map(([icon, text]) => (
        <View key={icon} style={styles.point}>
          <Icon name={icon} color={c.accentText} size={22} />
          <T style={styles.fill}>{text}</T>
        </View>
      ))}
    </Card>
  );
}

const styles = StyleSheet.create({
  fill: { flex: 1 },
  card: { padding: 18, gap: 18 },
  point: { flexDirection: "row", gap: 14 },
});

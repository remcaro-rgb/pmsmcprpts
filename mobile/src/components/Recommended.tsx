import type { ReactNode } from "react";
import { StyleSheet, View } from "react-native";
import type { Recommendation } from "@web/home";
import { useTexts } from "@/lib/settings";
import { useColors } from "@/lib/theme";
import { Badge, Card, T, Tap } from "./ui";

type Props = Pick<Recommendation, "title" | "detail"> & {
  impact?: string;
  kind?: Recommendation["kind"];
  hotel?: string;
  done?: boolean;
  onAsk?: () => void; // asks for the analysis behind it
  children?: ReactNode; // more buttons, at the end
};

/** One recommended action: what to do, what's at stake and why. */
export function Recommended({ title, detail, impact, kind = "info", hotel, done = false, onAsk, children }: Props) {
  const t = useTexts();
  const c = useColors();
  return (
    <Card style={[styles.card, done && styles.done]}>
      <T bold style={done && styles.struck}>
        {title}
      </T>
      {!!(impact || hotel) && (
        <View style={styles.about}>
          {!!impact && <Badge label={impact} color={kind === "money" ? "good" : kind === "risk" ? "warn" : "plain"} />}
          {!!hotel && (
            <T size="tiny" soft>
              {hotel}
            </T>
          )}
        </View>
      )}
      <T size="small" soft>
        {detail}
      </T>
      {(onAsk || children) && (
        <View style={styles.actions}>
          {onAsk && (
            <Tap onPress={onAsk} style={[styles.see, { backgroundColor: c.accentSoft }]}>
              <T size="small" bold color={c.accentText}>
                {t.recommendationAsk}
              </T>
            </Tap>
          )}
          <View style={styles.fill} />
          {children}
        </View>
      )}
    </Card>
  );
}

const styles = StyleSheet.create({
  fill: { flex: 1 },
  card: { padding: 14, gap: 6 },
  done: { opacity: 0.6 },
  struck: { textDecorationLine: "line-through" },
  about: { flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 8 },
  actions: { flexDirection: "row", alignItems: "center", marginBottom: -8 },
  see: { borderRadius: 12, paddingHorizontal: 14, justifyContent: "center", marginVertical: 4 },
});

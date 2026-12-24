import { StyleSheet, View } from "react-native";
import { Wordmark } from "@/components/Icon";
import { T } from "@/components/ui";
import { useTexts } from "@/lib/settings";
import { useColors } from "@/lib/theme";

/** The server no longer takes this version of the app. */
export default function Update() {
  const t = useTexts();
  return (
    <View style={styles.page}>
      <Wordmark color={useColors().accentText} height={40} />
      <T size="title">{t.app.updateTitle}</T>
      <T soft style={styles.center}>
        {t.app.updateBody}
      </T>
    </View>
  );
}

const styles = StyleSheet.create({
  center: { textAlign: "center" },
  page: { flex: 1, alignItems: "center", justifyContent: "center", padding: 32, gap: 16 },
});

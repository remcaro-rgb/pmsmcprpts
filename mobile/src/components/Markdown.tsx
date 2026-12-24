import { useMemo } from "react";
import { Linking, StyleSheet } from "react-native";
import { EnrichedMarkdownText, type MarkdownStyle } from "react-native-enriched-markdown";
import { useColors, type Colors } from "@/lib/theme";

function markdownStyle(c: Colors, fontSize: number, color: string): MarkdownStyle {
  const text = { fontSize, lineHeight: Math.round(fontSize * 1.55), color, marginBottom: 12 };
  const heading = { color: c.text, fontWeight: "600", marginTop: 8, marginBottom: 8 };
  return {
    paragraph: text,
    list: { ...text, bulletColor: c.faint, markerColor: c.faint, itemSpacing: 4 },
    h1: { ...heading, fontSize: 20, lineHeight: 27 },
    h2: { ...heading, fontSize: 18, lineHeight: 25 },
    h3: { ...heading, fontSize: 16, lineHeight: 23 },
    blockquote: { ...text, color: c.soft, borderColor: c.border, borderWidth: 3, gapWidth: 12 },
    link: { color: c.accentText, underline: true },
    code: { color: c.text, backgroundColor: c.muted, borderColor: c.muted },
    codeBlock: { color: c.text, backgroundColor: c.muted, borderRadius: 10, padding: 12, marginBottom: 12 },
    thematicBreak: { color: c.border, height: 1, marginTop: 8, marginBottom: 16 },
    table: {
      fontSize: 14, lineHeight: 20, color: c.text, marginBottom: 12, headerBackgroundColor: c.muted, headerTextColor: c.soft,
      rowEvenBackgroundColor: c.card, rowOddBackgroundColor: c.card, borderColor: c.border, borderWidth: 1, borderRadius: 12,
      cellPaddingHorizontal: 12, cellPaddingVertical: 8,
    },
  };
}

/** An answer's text as native text: it can be selected and follows the phone's text size. */
export function Markdown({ text, size = 16, color }: { text: string; size?: number; color?: string }) {
  const c = useColors();
  const style = useMemo(() => markdownStyle(c, size, color ?? c.text), [c, size, color]);
  return (
    <EnrichedMarkdownText
      markdown={withoutImages(text)}
      markdownStyle={style}
      flavor="github"
      containerStyle={styles.whole}
      onLinkPress={({ url }) => {
        if (/^https?:|^mailto:/i.test(url)) Linking.openURL(url).catch(() => {});
      }}
    />
  );
}

/** Charts and files arrive as parts of their own; pictures written into the text are invented paths. */
export const withoutImages = (text: string) => text.replace(/!\[[^\]]*\]\([^)]*\)/g, "");

const styles = StyleSheet.create({ whole: { width: "100%" } });

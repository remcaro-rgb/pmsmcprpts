import { useRouter } from "expo-router";
import { useState } from "react";
import { RefreshControl, ScrollView, StyleSheet, View } from "react-native";
import { kpiTiles, longDate, mediumDate, stamp, type HotelOverview, type KpiTile, type Recommendation } from "@web/home";
import type { StarterCategory } from "@web/i18n";
import { About } from "@/components/About";
import { useAsking } from "@/components/Asking";
import { Icon, Wordmark } from "@/components/Icon";
import { Sparkline } from "@/components/Sparkline";
import { Button, Card, IconButton, Problem, T, Tap } from "@/components/ui";
import { useHotels } from "@/lib/hotels";
import { useTabInsets } from "@/lib/insets";
import { useSession } from "@/lib/session";
import { useSettings, useTexts } from "@/lib/settings";
import { useColors, type Colors } from "@/lib/theme";
import { useRecommendations } from "@/lib/useRecommendations";

export default function Home() {
  const { t, locale } = useSettings();
  const c = useColors();
  const insets = useTabInsets();
  const router = useRouter();
  const { me } = useSession();
  const { hotels, hotel, period, failed, refresh } = useHotels();
  const recommendations = useRecommendations(hotel?.hotel_code ?? null);
  const [pulled, setPulled] = useState(false);
  const ask = (q: string) => router.push({ pathname: "/chat", params: { q } });

  return (
    <View style={styles.fill}>
      <View style={[styles.header, { paddingTop: insets.top + 6 }]}>
        <Wordmark color={c.accentText} height={30} />
        <View style={styles.fill} />
        {hotel && (
          <View>
            <IconButton
              icon="bell"
              label={hotel.alerts.length ? `${t.alertsTitle} (${hotel.alerts.length})` : t.alertsTitle}
              onPress={() => router.push("/alerts")}
              testID="alerts"
            />
            {hotel.alerts.length > 0 && <View pointerEvents="none" style={[styles.dot, { backgroundColor: c.bad, borderColor: c.page }]} />}
          </View>
        )}
      </View>
      <ScrollView
        contentContainerStyle={styles.page}
        refreshControl={
          <RefreshControl
            refreshing={pulled}
            tintColor={c.faint}
            onRefresh={async () => {
              setPulled(true);
              recommendations.refresh();
              await refresh();
              setPulled(false);
            }}
          />
        }
      >
        <View style={styles.gapSmall}>
          <T size="title">{t.greeting(new Date().getHours(), me?.name ?? null)}</T>
          {hotel && (
            <T size="small" soft>
              {t.todayLine(hotel.name, longDate(hotel.today, locale))}
            </T>
          )}
        </View>
        <About />
        {failed && <Problem text={hotels ? t.app.offlineOld : `${t.kpisFailed} ${failed}`} again={t.retry} onAgain={refresh} />}
        {hotel ? <Figures hotel={hotel} stale={hotel.period.key !== period} onAsk={ask} /> : !failed && <Skeleton />}
        {hotel && (
          <T size="tiny" soft>
            {hotel.data_as_of ? t.dataAsOf(stamp(hotel.data_as_of, locale)) : t.sampleData(mediumDate(hotel.today, locale))}
          </T>
        )}
        {hotel && <Recommendations {...recommendations} onAsk={ask} />}
        {hotel && <Questions hotel={hotel.name} onAsk={ask} />}
      </ScrollView>
      <View style={[styles.asker, { paddingBottom: insets.bottom + 8 }]}>
        <Tap
          onPress={() => router.push({ pathname: "/chat", params: { type: "1" } })}
          accessibilityLabel={hotel ? t.placeholderHotel(hotel.name) : t.placeholder}
          style={[styles.box, { backgroundColor: c.card, borderColor: c.border }]}
          testID="ask"
        >
          <T soft numberOfLines={1} style={styles.fill}>
            {hotel ? t.placeholderHotel(hotel.name) : t.placeholder}
          </T>
          <View style={[styles.go, { backgroundColor: c.accent }]}>
            <Icon name="send" color={c.onAccent} />
          </View>
        </Tap>
      </View>
    </View>
  );
}

const tone = (c: Colors, of: KpiTile["tone"]) => (of === "up" ? c.good : of === "down" ? c.bad : c.soft);

function Figures({ hotel, stale, onAsk }: { hotel: HotelOverview; stale: boolean; onAsk: (q: string) => void }) {
  const { t, locale } = useSettings();
  const c = useColors();
  const tiles = kpiTiles(hotel, t, locale);
  // In pairs, with the wide one on its own at the end.
  const ordered = [...tiles.filter((k) => !k.wide), ...tiles.filter((k) => k.wide)];
  return (
    <View style={[styles.grid, stale && styles.stale]} accessibilityLabel={t.kpis} accessibilityState={{ busy: stale }} testID="kpis">
      {ordered.map((k) => (
        <Tap
          key={k.key}
          onPress={() => onAsk(k.ask)}
          accessibilityLabel={`${k.label}: ${k.value}${k.sub ? `, ${k.sub}` : ""}`}
          accessibilityHint={k.ask}
          style={[styles.tile, k.wide && styles.wide, { backgroundColor: c.card, borderColor: c.border }]}
        >
          <T size="tiny" bold soft numberOfLines={2}>
            {k.label}
          </T>
          <T style={styles.value} numberOfLines={1} adjustsFontSizeToFit minimumFontScale={0.7}>
            {k.value}
          </T>
          {k.sub && (
            <T size="tiny" bold color={tone(c, k.tone)}>
              {k.sub}
            </T>
          )}
          {k.series && <Sparkline values={k.series} color={tone(c, k.tone)} />}
        </Tap>
      ))}
    </View>
  );
}

function Skeleton() {
  const t = useTexts();
  const c = useColors();
  return (
    <View style={styles.grid} accessibilityLabel={t.loading} accessibilityRole="progressbar">
      {[0, 1, 2, 3, 4, 5].map((i) => (
        <View key={i} style={[styles.tile, { backgroundColor: c.muted, borderColor: c.muted }]} />
      ))}
    </View>
  );
}

function Recommendations({
  day,
  failed,
  refresh,
  toggleDone,
  vote,
  onAsk,
}: ReturnType<typeof useRecommendations> & { onAsk: (q: string) => void }) {
  const t = useTexts();
  const c = useColors();
  const { menu } = useAsking();
  const impact: Record<Recommendation["kind"], [string, string]> = {
    money: [c.good, c.goodSoft],
    risk: [c.warn, c.warnSoft],
    info: [c.soft, c.muted],
  };
  return (
    <View style={styles.section} testID="recommendations">
      <View style={styles.titleLine}>
        <Icon name="spark" color={c.accentText} size={20} />
        <T size="heading" style={styles.shrink}>
          {t.recommendationsTitle}
        </T>
        <View accessible accessibilityLabel={t.aiLabelHint} style={[styles.ai, { borderColor: c.border }]}>
          <T size="tiny" bold soft>
            {t.aiLabel}
          </T>
        </View>
      </View>
      {failed && <Problem text={t.recommendationsFailed} again={t.retry} onAgain={refresh} />}
      {!failed && !day && (
        <T size="small" soft>
          {t.recommendationsLoading}
        </T>
      )}
      {day?.recommendations.map((r, i) => {
        const [text, back] = impact[r.kind] ?? impact.info;
        return (
          <Card key={r.ref} style={[styles.recommendation, r.done && styles.stale]}>
            <T bold style={r.done && styles.struck}>
              {r.title}
            </T>
            {r.impact ? (
              <View style={[styles.impact, { backgroundColor: back }]}>
                <T size="tiny" bold color={text}>
                  {r.impact}
                </T>
              </View>
            ) : null}
            <T size="small" soft>
              {r.detail}
            </T>
            <View style={styles.recommendationActions}>
              <Tap onPress={() => onAsk(r.question || r.title)} style={[styles.see, { backgroundColor: c.accentSoft }]}>
                <T size="small" bold color={c.accentText}>
                  {t.recommendationAsk}
                </T>
              </Tap>
              <View style={styles.fill} />
              <IconButton icon="check" label={r.done ? t.markedDone : t.markDone} selected={r.done} onPress={() => toggleDone(i)} />
              <IconButton
                icon={r.feedback ?? "more"}
                label={t.rateThis}
                selected={!!r.feedback}
                onPress={() =>
                  menu(t.rateThis, [
                    { label: t.useful, icon: "up", run: () => vote(i, "up") },
                    { label: t.notUseful, icon: "down", run: () => vote(i, "down") },
                  ])
                }
              />
            </View>
          </Card>
        );
      })}
    </View>
  );
}

function Questions({ hotel, onAsk }: { hotel: string; onAsk: (q: string) => void }) {
  const t = useTexts();
  const c = useColors();
  const [topic, setTopic] = useState<StarterCategory | "all">("all");
  const [more, setMore] = useState(false);
  const all = t.starters(hotel);
  const shown = topic !== "all" ? all.filter((s) => s.cat === topic) : more ? all : all.slice(0, 3);
  const topics = (Object.keys(t.categories) as (StarterCategory | "all")[]).filter((k) => k === "all" || all.some((s) => s.cat === k));
  return (
    <View style={styles.section}>
      <T size="heading">{t.emptyTitle}</T>
      <ScrollView horizontal showsHorizontalScrollIndicator={false} style={styles.bleed} contentContainerStyle={styles.topics}>
        {topics.map((k) => (
          <Tap
            key={k}
            onPress={() => setTopic(k)}
            accessibilityState={{ selected: k === topic }}
            style={[styles.topic, k === topic ? { backgroundColor: c.text, borderColor: c.text } : { backgroundColor: c.card, borderColor: c.border }]}
          >
            <T size="small" color={k === topic ? c.page : undefined}>
              {t.categories[k]}
            </T>
          </Tap>
        ))}
      </ScrollView>
      {shown.map((s) => (
        <Tap key={s.text} onPress={() => onAsk(s.text)} style={[styles.question, { backgroundColor: c.card, borderColor: c.border }]}>
          <T size="small" style={styles.fill}>
            {s.kind ? `${s.kind} ` : ""}
            {s.text}
          </T>
          <Icon name="chevron" color={c.faint} size={16} />
        </Tap>
      ))}
      {topic === "all" && !more && <Button kind="plain" label={t.moreQuestions} onPress={() => setMore(true)} />}
    </View>
  );
}

const styles = StyleSheet.create({
  fill: { flex: 1, minWidth: 0 },
  shrink: { flexShrink: 1 },
  header: { flexDirection: "row", alignItems: "center", paddingLeft: 16, paddingRight: 8 },
  dot: { position: "absolute", top: 8, right: 8, width: 11, height: 11, borderRadius: 6, borderWidth: 2 },
  page: { paddingHorizontal: 16, paddingTop: 8, paddingBottom: 24, gap: 16 },
  gapSmall: { gap: 2 },
  grid: { flexDirection: "row", flexWrap: "wrap", gap: 10 },
  stale: { opacity: 0.6 },
  tile: { flexGrow: 1, flexBasis: "46%", minHeight: 112, borderWidth: 1, borderRadius: 18, borderCurve: "continuous", padding: 12, gap: 3 },
  wide: { flexBasis: "100%" },
  value: { fontSize: 21, lineHeight: 27, fontWeight: "700", letterSpacing: -0.4, fontVariant: ["tabular-nums"] },
  section: { gap: 10, marginTop: 8 },
  titleLine: { flexDirection: "row", alignItems: "center", gap: 8 },
  ai: { borderWidth: 1, borderRadius: 6, paddingHorizontal: 6, paddingVertical: 1 },
  recommendation: { padding: 14, paddingBottom: 6, gap: 6 },
  struck: { textDecorationLine: "line-through" },
  impact: { alignSelf: "flex-start", borderRadius: 10, paddingHorizontal: 8, paddingVertical: 2 },
  recommendationActions: { flexDirection: "row", alignItems: "center" },
  see: { borderRadius: 12, paddingHorizontal: 14, justifyContent: "center", minHeight: 36, marginVertical: 4 },
  bleed: { marginHorizontal: -16, flexGrow: 0 },
  topics: { paddingHorizontal: 16, gap: 8 },
  topic: { borderWidth: 1, borderRadius: 22, paddingHorizontal: 14, justifyContent: "center" },
  question: { flexDirection: "row", alignItems: "center", gap: 10, borderWidth: 1, borderRadius: 14, borderCurve: "continuous", padding: 12 },
  asker: { paddingHorizontal: 12, paddingTop: 6 },
  box: { flexDirection: "row", alignItems: "center", gap: 10, borderWidth: 1, borderRadius: 26, borderCurve: "continuous", paddingLeft: 18, paddingRight: 5, minHeight: 52 },
  go: { width: 42, height: 42, borderRadius: 21, alignItems: "center", justifyContent: "center" },
});

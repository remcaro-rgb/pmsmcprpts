import { useFocusEffect, useRouter } from "expo-router";
import { useCallback, useState } from "react";
import { AppState, RefreshControl, ScrollView, StyleSheet, View } from "react-native";
import { lastRun, runTime, scheduleText, zoneCity, type Report, type RunOutcome } from "@web/reports";
import { useAsking } from "@/components/Asking";
import { Icon, type IconName } from "@/components/Icon";
import { Card, column, IconButton, Loading, Problem, T, TabTitle, Tap, TextAction } from "@/components/ui";
import { useTabInsets } from "@/lib/insets";
import { useReports } from "@/lib/reports";
import { useSession } from "@/lib/session";
import { useSettings, useTexts } from "@/lib/settings";
import { useColors, type Colors } from "@/lib/theme";

const CHECK_MS = 15_000; // a run finishes on its own: how it went shows up while the tab is open

export default function Reports() {
  const t = useTexts();
  const c = useColors();
  const insets = useTabInsets();
  const { list, failed, refresh, write } = useReports();
  const [pulled, setPulled] = useState(false);

  useFocusEffect(
    useCallback(() => {
      refresh();
      const timer = setInterval(() => AppState.currentState === "active" && refresh(), CHECK_MS);
      return () => clearInterval(timer);
    }, [refresh]),
  );

  const tasks = list?.reports.filter((r) => r.schedule !== "none") ?? [];
  const saved = list?.reports.filter((r) => r.schedule === "none") ?? [];
  const available = !!list?.scheduling_available;
  return (
    <View style={styles.fill}>
      <TabTitle title={t.app.tabs.reports}>
        {available && <IconButton icon="plus" size={24} label={t.newTask} color={c.accentText} onPress={() => write()} testID="new-task" />}
      </TabTitle>
      <ScrollView
        contentContainerStyle={[column, styles.page, { paddingBottom: insets.bottom + 24 }]}
        refreshControl={
          <RefreshControl
            refreshing={pulled}
            tintColor={c.faint}
            onRefresh={async () => {
              setPulled(true);
              await refresh();
              setPulled(false);
            }}
          />
        }
      >
        {failed && <Problem text={failed} again={t.retry} onAgain={refresh} />}
        {!list && !failed && <Loading label={t.loading} />}
        {list && (
          <>
            <T size="heading">{t.tasksTitle}</T>
            <T size="small" soft>
              {available ? t.tasksIntro : t.scheduleNeedsEmail}
            </T>
            {tasks.map((task) => (
              <Task key={task.id} task={task} available={available} />
            ))}
            {available && !tasks.length && (
              <>
                <T size="small" soft>
                  {t.tasksEmpty}
                </T>
                {t.taskExamples.map((e) => (
                  <Tap
                    key={e.title}
                    onPress={() => write({ title: e.title, question: e.text, schedule: e.schedule })}
                    style={[styles.example, { backgroundColor: c.card, borderColor: c.border }]}
                  >
                    <T bold>{e.title}</T>
                    <T size="small" soft>
                      {e.text}
                    </T>
                    <T size="tiny" bold color={c.accentText}>
                      {t.schedules[e.schedule]}
                    </T>
                  </Tap>
                ))}
              </>
            )}
            {available && (
              <T size="tiny" soft>
                {t.tasksChatTip}
              </T>
            )}
            <T size="heading" style={styles.next}>
              {t.reportsTitle}
            </T>
            {!saved.length && (
              <T size="small" soft>
                {t.app.noReports}
              </T>
            )}
            {saved.length > 0 && (
              <Card>
                {saved.map((report, i) => (
                  <Saved key={report.id} report={report} first={i === 0} available={available} />
                ))}
              </Card>
            )}
          </>
        )}
      </ScrollView>
    </View>
  );
}

/** A saved report: opens with the day's data. */
function Saved({ report, first, available }: { report: Report; first: boolean; available: boolean }) {
  const t = useTexts();
  const c = useColors();
  const router = useRouter();
  const { menu } = useAsking();
  const { edit, send, remove } = useReports();
  const run = () => router.push({ pathname: "/chat", params: { q: report.question, ...(report.hotel ? { hotel: report.hotel } : {}) } });
  const actions = () =>
    menu(report.title, [
      { label: t.app.run, icon: "refresh", run },
      { label: t.edit, icon: "edit", run: () => edit(report) },
      ...(available ? [{ label: t.runNow, icon: "send" as const, run: () => send(report) }] : []),
      { label: t.delete, icon: "trash", danger: true, run: () => remove(report) },
    ]);
  return (
    <View style={[styles.saved, !first && { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: c.border }]}>
      <Tap onPress={run} onLongPress={actions} accessibilityLabel={t.runReport(report.title)} style={styles.savedOpen} testID="report">
        <Icon name="save" color={c.faint} />
        <T numberOfLines={2} style={styles.fill}>
          {report.title}
        </T>
      </Tap>
      <IconButton icon="more" label={t.app.conversationActions(report.title)} onPress={actions} />
    </View>
  );
}

const OUTCOME: Record<RunOutcome, { icon: IconName; color: (c: Colors) => string }> = {
  never: { icon: "clock", color: (c) => c.soft },
  ok: { icon: "check", color: (c) => c.good },
  partial: { icon: "bell", color: (c) => c.warn },
  error: { icon: "close", color: (c) => c.bad },
};

/** A scheduled task: when it runs next, who gets it, how the last run went, and what can be done with it. */
function Task({ task, available }: { task: Report; available: boolean }) {
  const { t, locale } = useSettings();
  const c = useColors();
  const { me } = useSession();
  const { edit, send, pause, remove } = useReports();
  const last = lastRun(task, t, locale);
  const lines: [IconName, string, string?][] = [
    ["calendar", `${scheduleText(task, t, locale)} (${t.taskZone(zoneCity(task.timezone))})`],
    ...(task.next_run ? ([["clock", t.taskNext(runTime(task.next_run, task.timezone, locale))]] as [IconName, string][]) : []),
    ["send", task.recipients.map((r) => r.address).join(", ") || (me?.email ?? "")],
    ...(task.document ? ([["doc", task.document]] as [IconName, string][]) : []),
    ...(last ? ([[OUTCOME[last.outcome].icon, last.text, OUTCOME[last.outcome].color(c)]] as [IconName, string, string][]) : []),
  ];
  return (
    <Card style={styles.task}>
      <View testID="task" style={styles.taskTitle}>
        <T bold style={styles.fill}>
          {task.title}
        </T>
        {task.paused && (
          <View style={[styles.paused, { backgroundColor: c.muted }]}>
            <T size="tiny" bold soft>
              {t.taskPaused}
            </T>
          </View>
        )}
      </View>
      <T size="small" soft numberOfLines={2}>
        {task.question}
      </T>
      {lines.map(([icon, text, color]) => (
        <View key={icon} style={styles.line}>
          <Icon name={icon} color={color ?? c.faint} size={16} />
          <T size="small" color={color} style={styles.fill}>
            {text}
          </T>
        </View>
      ))}
      <View style={[styles.actions, { borderTopColor: c.border }]}>
        {available && <TextAction label={t.runNow} accessibilityLabel={t.taskRunNow(task.title)} onPress={() => send(task)} />}
        {(available || !task.paused) && (
          <TextAction label={task.paused ? t.resume : t.pause} accessibilityLabel={task.paused ? t.taskResume(task.title) : t.taskPause(task.title)} onPress={() => pause(task)} />
        )}
        {available && <TextAction label={t.edit} accessibilityLabel={t.editReport(task.title)} onPress={() => edit(task)} />}
        <TextAction danger label={t.delete} accessibilityLabel={t.deleteReport(task.title)} onPress={() => remove(task)} />
      </View>
    </Card>
  );
}

const styles = StyleSheet.create({
  fill: { flex: 1, minWidth: 0 },
  page: { paddingHorizontal: 16, gap: 10 },
  next: { marginTop: 18 },
  example: { borderWidth: 1, borderRadius: 16, borderCurve: "continuous", padding: 14, gap: 4 },
  saved: { flexDirection: "row", alignItems: "center", paddingRight: 4 },
  savedOpen: { flex: 1, minWidth: 0, flexDirection: "row", alignItems: "center", gap: 12, paddingLeft: 16, paddingVertical: 10, minHeight: 50 },
  task: { padding: 14, paddingBottom: 4, gap: 8 },
  taskTitle: { flexDirection: "row", alignItems: "center", gap: 8 },
  paused: { borderRadius: 10, paddingHorizontal: 8, paddingVertical: 2 },
  line: { flexDirection: "row", gap: 8 },
  actions: { flexDirection: "row", flexWrap: "wrap", borderTopWidth: StyleSheet.hairlineWidth, marginHorizontal: -6 },
});

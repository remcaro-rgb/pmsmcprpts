import * as Clipboard from "expo-clipboard";
import { memo, useEffect, useState } from "react";
import { ActivityIndicator, Platform, StyleSheet, View } from "react-native";
import {
  answerText,
  chartOf,
  fileKind,
  fileOf,
  formatSize,
  isShown,
  isTableResult,
  splitSuggestions,
  type AssistantMessage,
  type FileInfo,
  type FileKind,
  type ToolPart,
} from "@web/chat";
import { formatNumber } from "@web/i18n";
import { scheduleText, taskOf, weekdayIndex, type ChatTask } from "@web/reports";
import { openFile, shareFile } from "@/lib/files";
import { useSettings, useTexts } from "@/lib/settings";
import { useColors } from "@/lib/theme";
import { useAsking } from "./Asking";
import { Chart } from "./Chart";
import { Icon } from "./Icon";
import { Interface } from "./Interface";
import { Markdown } from "./Markdown";
import { Card, IconButton, Problem, T, Tap, TextAction } from "./ui";

/** While the answer is being worked out: what it's doing, in plain words, and for how long. */
function Progress({ tools }: { tools: ToolPart[] }) {
  const t = useTexts();
  const c = useColors();
  const [seconds, setSeconds] = useState(0);
  useEffect(() => {
    const started = Date.now();
    const timer = setInterval(() => setSeconds(Math.round((Date.now() - started) / 1000)), 1000);
    return () => clearInterval(timer);
  }, []);
  const words = (name: string) => t.progress[name] ?? t.progressStep;
  const running = tools.find((p) => p.status === "running");
  return (
    <Card style={styles.progress}>
      <View style={styles.line} accessibilityLiveRegion="polite">
        <ActivityIndicator size="small" color={c.accentText} />
        <T bold style={styles.fill}>
          {running ? words(running.name)[0] : tools.length ? t.progressWriting : t.progressThinking}
        </T>
        {seconds > 2 && (
          <T size="tiny" soft>
            {t.seconds(seconds)}
          </T>
        )}
      </View>
      {tools
        .filter((p) => p.status !== "running")
        .map((p) => (
          <View key={p.id} style={styles.line}>
            <Icon name={p.status === "error" ? "close" : "check"} color={p.status === "error" ? c.bad : c.good} size={16} />
            <T size="small" soft style={styles.fill}>
              {words(p.name)[1]}
            </T>
          </View>
        ))}
    </Card>
  );
}

const TINT: Record<FileKind, string> = { xlsx: "#059669", pptx: "#ea580c", docx: "#2563eb", pdf: "#dc2626", png: "#57534e", other: "#57534e" };

/** A document the assistant made: opened in the phone's viewer, shared, or made again on a schedule. */
function FileCard({ file, onSchedule }: { file: FileInfo; onSchedule?: () => void }) {
  const t = useTexts();
  const c = useColors();
  const { notice } = useAsking();
  const [busy, setBusy] = useState(false);
  const kind = fileKind(file);
  async function run(action: (file: FileInfo) => Promise<void>) {
    setBusy(true);
    await action(file).catch(() => notice(t.app.fileFailed));
    setBusy(false);
  }
  return (
    <Card style={styles.file}>
      <Tap onPress={() => run(openFile)} disabled={busy} accessibilityLabel={`${t.app.open}: ${file.filename}`} accessibilityHint={t.app.fileExpires} style={styles.line}>
        <View style={[styles.kind, { backgroundColor: TINT[kind] }]}>
          {busy ? <ActivityIndicator color="#fff" /> : <T size="tiny" bold color="#fff" maxFontSizeMultiplier={1.2}>{kind === "other" ? "FILE" : kind.toUpperCase()}</T>}
        </View>
        <View style={styles.fill}>
          <T size="small" bold numberOfLines={2}>
            {file.filename}
          </T>
          <T size="tiny" soft>
            {t.fileTypes[kind]} · {formatSize(file.size)}
          </T>
        </View>
      </Tap>
      <View style={[styles.fileActions, { borderTopColor: c.border }]}>
        <TextAction label={t.app.open} onPress={() => run(openFile)} disabled={busy} />
        <TextAction label={t.app.share} onPress={() => run(shareFile)} disabled={busy} />
        {onSchedule && <TextAction label={t.scheduleIt} onPress={onSchedule} />}
      </View>
    </Card>
  );
}

/** The task the assistant has just scheduled or changed. */
function TaskCard({ task, onOpen }: { task: ChatTask; onOpen: () => void }) {
  const { t, locale } = useSettings();
  const c = useColors();
  return (
    <Card style={styles.file}>
      <Tap onPress={onOpen} accessibilityHint={t.viewTasks} style={styles.line}>
        <View style={[styles.kind, { backgroundColor: c.accent }]}>
          <Icon name="clock" color="#fff" size={20} />
        </View>
        <View style={styles.fill}>
          <T size="tiny" soft>
            {task.paused ? t.taskPaused : t.taskCardScheduled}
          </T>
          <T size="small" bold>
            {task.title}
          </T>
          <T size="tiny" soft>
            {scheduleText({ schedule: task.schedule, weekday: weekdayIndex(task.weekday), time: task.time }, t, locale)}
            {task.recipients.length > 0 && ` · ${task.recipients.map((r) => r.address).join(", ")}`}
          </T>
        </View>
      </Tap>
    </Card>
  );
}

/** The steps behind an answer, folded away: what it thought, and each query with its size. */
function Steps({ message, usage }: { message: AssistantMessage; usage: boolean }) {
  const { t, locale } = useSettings();
  const c = useColors();
  const [open, setOpen] = useState(false);
  const steps = message.parts.filter((p) => p.kind === "thinking" || p.kind === "tool");
  const tools = steps.filter((p) => p.kind === "tool").length;
  const u = usage ? message.usage : undefined;
  if (!steps.length && !u) return null;
  return (
    <View>
      <Tap onPress={() => setOpen(!open)} accessibilityState={{ expanded: open }} style={styles.how}>
        <View style={open && styles.turned}>
          <Icon name="chevron" color={c.faint} size={16} />
        </View>
        <T size="small" soft>
          {t.howWorked(tools)}
        </T>
      </Tap>
      {open && (
        <View style={[styles.steps, { borderLeftColor: c.border }]}>
          {steps.map((p, i) =>
            p.kind === "thinking" ? (
              <T key={i} size="small" soft>
                {p.text}
              </T>
            ) : p.kind === "tool" ? (
              <View key={p.id} style={styles.step}>
                <T size="small" bold color={p.status === "error" ? c.bad : undefined}>
                  {t.tools[p.name] ?? p.name}
                  {isTableResult(p.result) ? ` · ${t.rows(formatNumber(p.result.row_count, locale), p.result.row_count === 1)}` : ""}
                </T>
                {typeof p.input?.query === "string" && (
                  <T size="tiny" selectable style={[styles.query, { backgroundColor: c.muted }]}>
                    {p.input.query.trim()}
                  </T>
                )}
                {p.status === "error" && typeof p.result === "string" && (
                  <T size="tiny" color={c.bad}>
                    {p.result}
                  </T>
                )}
              </View>
            ) : null,
          )}
          {u && (
            <T size="tiny" soft>
              {usageText(u, t.usage)}
            </T>
          )}
        </View>
      )}
    </View>
  );
}

function usageText(u: NonNullable<AssistantMessage["usage"]>, write: (input: string, pct: number, output: string) => string): string {
  const cached = u.cache_read_input_tokens ?? 0;
  const input = u.input_tokens + cached + (u.cache_creation_input_tokens ?? 0);
  const k = (n: number) => (n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n));
  return write(k(input), input ? Math.round((cached / input) * 100) : 0, k(u.output_tokens));
}

type Props = {
  message: AssistantMessage;
  last: boolean; // the newest, with nothing being asked: it takes follow-ups and trying again
  askedFor?: string; // the hotel and period it was asked for
  usage: boolean; // the token count is for administrators
  hadFiles: boolean; // files came with the question that a task won't have, unless it's a document it makes again
  onAsk: (question: string) => void;
  onAgain: () => void;
  onRate: (message: AssistantMessage, value: "up" | "down" | null, note?: string) => Promise<void>;
  onKeep: (mode: "save" | "schedule", message: AssistantMessage, document?: FileInfo) => void;
  onOpenTasks: () => void;
};

export const Answer = memo(function Answer({ message, last, askedFor, usage, hadFiles, onAsk, onAgain, onRate, onKeep, onOpenTasks }: Props) {
  const t = useTexts();
  const c = useColors();
  const { menu, line, notice } = useAsking();
  const [copied, setCopied] = useState(false);
  const streaming = message.status === "streaming";
  const done = message.status === "done";
  const tools = message.parts.filter((p): p is ToolPart => p.kind === "tool");
  let suggestions: string[] = [];
  let document: FileInfo | undefined; // the last one this answer made
  let scheduled = false; // it's about a task already

  // Its text, charts, interfaces and files, in order.
  const content = message.parts.map((part, i) => {
    if (part.kind === "thinking") return null;
    if (part.kind === "text") {
      const split = splitSuggestions(part.text);
      if (split.suggestions.length) suggestions = split.suggestions;
      return split.text ? <Markdown key={i} text={split.text} /> : null;
    }
    if (part.kind === "interface") return isShown(part, message) ? <Interface key={part.id} content={part.content} onAsk={onAsk} /> : null;
    if (part.kind !== "tool" || part.status !== "done") return null;
    const chart = chartOf(part.result);
    const file = fileOf(part.result);
    if (chart) return <Chart key={part.id} chart={chart} file={file} />;
    if (file) {
      document = file;
      return <FileCard key={part.id} file={file} onSchedule={done ? () => onKeep("schedule", message, file) : undefined} />;
    }
    const task = taskOf(part.result);
    if (!task) return null;
    scheduled = true;
    return <TaskCard key={part.id} task={task} onOpen={onOpenTasks} />;
  });

  const vote = (value: "up" | "down") =>
    onRate(message, message.feedback === value ? null : value).catch(() => notice(t.changeFailed));

  async function report() {
    const note = await line({ title: t.app.report, hint: t.app.reportHint, confirm: t.app.sendReport, long: true });
    if (note) onRate(message, "down", note).then(() => notice(t.app.reported), () => notice(t.changeFailed));
  }

  function more() {
    menu(null, [
      { label: t.app.makeExcel, icon: "sheet", run: () => onAsk(t.askExcel) },
      { label: t.app.makePdf, icon: "doc", run: () => onAsk(t.askPdf) },
      { label: t.saveReport, icon: "save", run: () => onKeep("save", message) },
      ...(!scheduled && (document || !hadFiles) ? [{ label: t.scheduleTask, icon: "clock" as const, run: () => onKeep("schedule", message, document) }] : []),
      ...(last ? [{ label: t.askAgain, icon: "refresh" as const, run: onAgain }] : []),
      { label: t.app.report, icon: "flag", run: report },
    ]);
  }

  return (
    <View style={styles.answer} testID="answer">
      {content}
      {streaming && message.parts.at(-1)?.kind !== "text" && <Progress tools={tools} />}
      {message.status === "stopped" && (
        <View style={styles.line}>
          <T size="small" soft>
            {t.stopped}
          </T>
          {last && <TextAction label={t.retry} onPress={onAgain} />}
        </View>
      )}
      {(message.status === "error" || message.status === "refused") && (
        <Problem text={message.error ?? t.somethingWrong} again={t.retry} onAgain={last ? onAgain : undefined} />
      )}
      {!streaming && <Steps message={message} usage={usage} />}
      {done && askedFor && (
        <View style={styles.askedFor}>
          <Icon name="building" color={c.faint} size={14} />
          <T size="tiny" soft>
            {askedFor}
          </T>
        </View>
      )}
      {done && (
        <View style={styles.actions}>
          <IconButton
            icon={copied ? "check" : "copy"}
            label={copied ? t.copied : t.copy}
            onPress={async () => {
              await Clipboard.setStringAsync(answerText(message));
              setCopied(true);
              setTimeout(() => setCopied(false), 1500);
            }}
          />
          <IconButton icon="up" label={t.useful} selected={message.feedback === "up"} onPress={() => vote("up")} />
          <IconButton icon="down" label={t.notUseful} selected={message.feedback === "down"} onPress={() => vote("down")} />
          <IconButton icon="more" label={t.app.more} onPress={more} testID="answer-more" />
        </View>
      )}
      {done && last && suggestions.length > 0 && (
        <View style={styles.suggestions}>
          <T size="tiny" bold soft>
            {t.keepExploring}
          </T>
          {suggestions.map((s) => (
            <Tap key={s} onPress={() => onAsk(s)} style={[styles.suggestion, { backgroundColor: c.accentSoft, borderColor: c.accentLine }]}>
              <T size="small" color={c.accentText}>
                {s}
              </T>
            </Tap>
          ))}
        </View>
      )}
    </View>
  );
});

const styles = StyleSheet.create({
  fill: { flex: 1, minWidth: 0 },
  answer: { gap: 12 },
  line: { flexDirection: "row", alignItems: "center", gap: 10 },
  progress: { padding: 14, gap: 8 },
  file: { padding: 12, paddingBottom: 6, gap: 6 },
  kind: { width: 44, height: 44, borderRadius: 12, alignItems: "center", justifyContent: "center" },
  fileActions: { flexDirection: "row", flexWrap: "wrap", borderTopWidth: StyleSheet.hairlineWidth },
  how: { flexDirection: "row", alignItems: "center", gap: 6 },
  turned: { transform: [{ rotate: "90deg" }] },
  steps: { borderLeftWidth: 2, paddingLeft: 12, gap: 10 },
  step: { gap: 6 },
  query: { fontFamily: Platform.select({ ios: "Menlo", default: "monospace" }), padding: 10, borderRadius: 8 },
  askedFor: { flexDirection: "row", alignItems: "center", gap: 6 },
  actions: { flexDirection: "row", marginLeft: -10 },
  suggestions: { gap: 8, alignItems: "flex-start" },
  suggestion: { borderWidth: 1, borderRadius: 18, paddingHorizontal: 14, paddingVertical: 8, justifyContent: "center" },
});

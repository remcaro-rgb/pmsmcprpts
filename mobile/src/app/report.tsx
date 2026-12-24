import { Stack, useRouter } from "expo-router";
import { useState } from "react";
import { StyleSheet, View } from "react-native";
import { KeyboardAwareScrollView } from "react-native-keyboard-controller";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { MAX_RECIPIENTS, recipientOf, zoneCity, type Recipient, type ReportDraft, type Schedule } from "@web/reports";
import { useAsking } from "@/components/Asking";
import { DatePick } from "@/components/DatePick";
import { Icon } from "@/components/Icon";
import { Button, Card, column, Field, IconButton, Input, Problem, Row, T } from "@/components/ui";
import { useHeaderInset } from "@/lib/insets";
import { useReports, type Form } from "@/lib/reports";
import { ServerError } from "@/lib/server";
import { useSession } from "@/lib/session";
import { useTexts } from "@/lib/settings";
import { dateOf, dateText } from "@/lib/surface";
import { useColors } from "@/lib/theme";

/** Writes a saved report or a scheduled task: its name, what it asks, when it runs and who gets it. */
export default function ReportScreen() {
  const { form } = useReports();
  return form && <Editor form={form} />;
}

function Editor({ form }: { form: Form }) {
  const t = useTexts();
  const c = useColors();
  const router = useRouter();
  const insets = useSafeAreaInsets();
  const header = useHeaderInset();
  const { me } = useSession();
  const { list, save } = useReports();
  const { sure } = useAsking();
  const { mode, draft } = form;
  const [value, setValue] = useState(draft);
  const [adding, setAdding] = useState("");
  const [recipientError, setRecipientError] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const available = !!list?.scheduling_available;
  const scheduled = available && value.schedule !== "none";
  const blocked = mode === "schedule" && !available; // a task can't be made without email; a report can still be kept
  const change = (part: Partial<ReportDraft>) => setValue((v) => ({ ...v, ...part }));
  const schedules: Schedule[] = mode === "save" ? ["none", "daily", "weekly", "monthly"] : ["daily", "weekly", "monthly"];

  /** The recipients with what's typed in the box added, or null (and says why) if it isn't valid. */
  function withTyped(): Recipient[] | null {
    if (!adding.trim()) return value.recipients;
    const added = recipientOf(adding);
    if (!added || value.recipients.length >= MAX_RECIPIENTS) {
      setRecipientError(added ? t.taskRecipientsMax(MAX_RECIPIENTS) : t.taskRecipientInvalid);
      return null;
    }
    const recipients = value.recipients.some((r) => r.address === added.address) ? value.recipients : [...value.recipients, added];
    change({ recipients });
    setAdding("");
    return recipients;
  }

  async function submit() {
    const recipients = scheduled ? withTyped() : value.recipients;
    if (!recipients) return;
    if (scheduled && !recipients.length) return setRecipientError(t.taskNoRecipient);
    if (!value.question.trim()) return setError(t.fieldRequired);
    setSaving(true);
    setError(null);
    try {
      await save({ ...value, recipients, title: value.title.trim() || draft.title || value.question.trim().slice(0, 80) });
      router.back();
    } catch (e) {
      setError(e instanceof ServerError ? e.message : t.changeFailed);
      setSaving(false);
    }
  }

  async function close() {
    if (JSON.stringify(value) === JSON.stringify(draft) || (await sure(t.discardChanges, t.discard))) router.back();
  }

  return (
    <KeyboardAwareScrollView
      bottomOffset={24}
      keyboardShouldPersistTaps="handled"
      contentContainerStyle={[column, styles.page, { paddingTop: header + 16, paddingBottom: insets.bottom + 24 }]}
    >
      <Stack.Screen
        options={{
          title: mode === "save" ? t.saveReport : mode === "schedule" ? t.scheduleTask : t.editTask,
          headerLeft: () => <IconButton icon="close" label={blocked ? t.close : t.cancel} onPress={close} testID="close" />,
        }}
      />
      <Field label={t.reportName}>
        <Input value={value.title} onChangeText={(title) => change({ title })} maxLength={200} accessibilityLabel={t.reportName} testID="report-name" />
      </Field>
      {mode === "save" ? (
        <Field label={t.reportQuestion}>
          <T style={[styles.question, { backgroundColor: c.muted }]}>{value.question}</T>
        </Field>
      ) : (
        <Field label={t.taskRequest} hint={t.taskRequestHint}>
          <Input
            value={value.question}
            onChangeText={(question) => change({ question })}
            multiline
            maxLength={8000}
            accessibilityLabel={t.taskRequest}
            testID="report-question"
          />
        </Field>
      )}
      {value.document && (
        <View style={[styles.document, { backgroundColor: c.accentSoft, borderColor: c.accentLine }]}>
          <Icon name="doc" color={c.accentText} />
          <T size="small" color={c.accentText} style={styles.fill}>
            {t.taskDocument(value.document.filename)}
          </T>
        </View>
      )}
      {available ? (
        <>
          <Field label={mode === "save" ? t.emailIt : t.taskWhen}>
            <Card>
              {schedules.map((s, i) => (
                <Row
                  key={s}
                  first={i === 0}
                  title={t.schedules[s]}
                  accessibilityRole="radio"
                  accessibilityState={{ checked: value.schedule === s }}
                  end={value.schedule === s && <Icon name="check" color={c.accentText} size={20} />}
                  onPress={() => change({ schedule: s })}
                />
              ))}
            </Card>
          </Field>
          {scheduled && <When value={value} change={change} />}
          {scheduled && (
            <Field label={t.taskTo}>
              {value.recipients.map((r) => (
                <View key={r.address} style={[styles.recipient, { backgroundColor: c.muted }]}>
                  <T size="small" numberOfLines={1} style={styles.fill}>
                    {r.address}
                    {r.address === me?.email?.toLowerCase() ? ` (${t.taskMe})` : ""}
                  </T>
                  <IconButton
                    icon="close"
                    size={16}
                    label={t.taskRemoveRecipient(r.address)}
                    onPress={() => change({ recipients: value.recipients.filter((x) => x.address !== r.address) })}
                  />
                </View>
              ))}
              <View style={styles.add}>
                <Input
                  value={adding}
                  onChangeText={(text) => {
                    setAdding(text);
                    setRecipientError(null);
                  }}
                  placeholder={t.taskAddRecipient}
                  accessibilityLabel={t.taskAddRecipient}
                  autoCapitalize="none"
                  autoCorrect={false}
                  keyboardType="email-address"
                  returnKeyType="done"
                  submitBehavior="submit"
                  onSubmitEditing={withTyped}
                  style={styles.fill}
                />
                <Button kind="plain" label={t.taskAdd} disabled={!adding.trim()} onPress={withTyped} />
              </View>
              {recipientError && <Problem text={recipientError} />}
              {list?.whatsapp_simulated && value.recipients.some((r) => r.channel === "whatsapp") && (
                <T size="small" color={c.warn}>
                  {t.taskWhatsappSimulated}
                </T>
              )}
            </Field>
          )}
        </>
      ) : (
        <T size="small" soft>
          {t.scheduleNeedsEmail}
        </T>
      )}
      {error && <Problem text={error} />}
      {!blocked && <Button label={t.save} busy={saving} onPress={submit} testID="save" />}
    </KeyboardAwareScrollView>
  );
}

/** The day and the time it runs. */
function When({ value, change }: { value: ReportDraft; change: (part: Partial<ReportDraft>) => void }) {
  const t = useTexts();
  const c = useColors();
  const { menu } = useAsking();
  const day = t.weekdays[value.weekday];
  return (
    <Card>
      {value.schedule === "weekly" && (
        <Row
          first
          title={t.weekdayLabel}
          accessibilityLabel={`${t.weekdayLabel}: ${day}`}
          end={
            <T bold color={c.accentText}>
              {day}
            </T>
          }
          onPress={() => menu(null, t.weekdays.map((label, weekday) => ({ label, run: () => change({ weekday }) })))}
          testID="weekday"
        />
      )}
      <Row
        first={value.schedule !== "weekly"}
        title={t.taskTime}
        detail={value.timezone ? t.taskZone(zoneCity(value.timezone)) : undefined}
        end={
          <DatePick
            mode="time"
            label={t.taskTime}
            value={dateOf(value.time)}
            onPick={(time) => change({ time: dateText(time, "time") })}
            testID="time"
          />
        }
      />
    </Card>
  );
}

const styles = StyleSheet.create({
  fill: { flex: 1, minWidth: 0 },
  page: { padding: 16, gap: 20 },
  question: { borderRadius: 12, overflow: "hidden", padding: 12 },
  document: { flexDirection: "row", gap: 10, borderWidth: 1, borderRadius: 12, padding: 12 },
  recipient: { flexDirection: "row", alignItems: "center", borderRadius: 12, paddingLeft: 12 },
  add: { flexDirection: "row", gap: 8 },
});

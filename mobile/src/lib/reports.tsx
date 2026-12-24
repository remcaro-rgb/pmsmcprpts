// Saved reports and scheduled tasks, for the Reports tab, the chat and the form that writes them.

import { useRouter } from "expo-router";
import { createContext, use, useCallback, useEffect, useMemo, useState, type ReactNode } from "react";
import {
  answerDraft,
  changesOf,
  draftOf,
  newDraft,
  newReportOf,
  runTime,
  type Report,
  type ReportDraft,
  type ReportList,
  type ReportMode,
} from "@web/reports";
import type { FileInfo, Message } from "@web/chat";
import { useAsking } from "@/components/Asking";
import { useHotels } from "./hotels";
import { call, ServerError, SignedOut } from "./server";
import { useSession } from "./session";
import { useSettings } from "./settings";

export type Form = { mode: ReportMode; report: Report | null; draft: ReportDraft; conversationId: string | null };

type Reports = {
  list: ReportList | null; // null while loading
  failed: string | null;
  refresh: () => Promise<void>;
  form: Form | null; // what the form screen is writing
  write: (part?: Partial<ReportDraft>) => void;
  edit: (report: Report) => void;
  /** Keeps an answer as a report, or schedules it or a document it made. */
  keep: (mode: "save" | "schedule", messages: Message[], index: number, conversationId: string | null, document?: FileInfo) => void;
  save: (draft: ReportDraft) => Promise<void>;
  send: (report: Report) => Promise<void>;
  pause: (report: Report) => Promise<void>;
  remove: (report: Report) => Promise<void>;
};

const Context = createContext<Reports | null>(null);

/** `on`: someone is signed in; when they leave, their reports go with them. */
export function ReportsProvider({ on, children }: { on: boolean; children: ReactNode }) {
  const { t, locale } = useSettings();
  const router = useRouter();
  const { me } = useSession();
  const { hotel } = useHotels();
  const { notice, sure } = useAsking();
  const [list, setList] = useState<ReportList | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  const [form, setForm] = useState<Form | null>(null);
  const user = me?.email ?? null;

  const refresh = useCallback(async () => {
    try {
      setList(await call<ReportList>("/api/reports"));
      setFailed(null);
    } catch (e) {
      if (!(e instanceof SignedOut)) setFailed(e instanceof ServerError ? e.message : String(e));
    }
  }, []);

  useEffect(() => {
    if (on) return;
    setList(null);
    setFailed(null);
    setForm(null);
  }, [on]);

  const value = useMemo<Reports>(() => {
    const say = (e: unknown) => {
      if (!(e instanceof SignedOut)) notice(e instanceof ServerError ? e.message : t.changeFailed);
    };
    const open = (next: Form) => {
      setForm(next);
      router.push("/report");
    };
    /** The usual sending hour and whether email is set up: asked for when the tab hasn't been opened yet. */
    const known = async () => {
      if (list) return list;
      const loaded = await call<ReportList>("/api/reports");
      setList(loaded);
      return loaded;
    };
    return {
      list,
      failed,
      refresh,
      form,
      write: (part = {}) =>
        void known().then(({ send_time }) => open({ mode: "schedule", report: null, draft: newDraft(part, user, send_time), conversationId: null }), say),
      edit: (report) => open({ mode: report.schedule === "none" ? "save" : "edit", report, draft: draftOf(report, user), conversationId: null }),
      keep: (mode, messages, index, conversationId, document) =>
        void known().then(
          ({ send_time }) =>
            open({ mode, report: null, draft: newDraft(answerDraft(mode, messages, index, document, t), user, send_time), conversationId }),
          say,
        ),
      async save(draft) {
        const saved = form?.report
          ? await call<Report>(`/api/reports/${form.report.id}`, "PATCH", changesOf(draft))
          : await call<Report>("/api/reports", "POST", newReportOf(draft, { hotel: hotel?.hotel_code ?? null, language: locale, conversationId: form?.conversationId ?? null }));
        notice(saved.next_run ? t.taskSaved(runTime(saved.next_run, saved.timezone, locale)) : t.saved);
        refresh();
      },
      send: (report) => call(`/api/reports/${report.id}/send`, "POST").then(() => notice(t.reportSending), say),
      pause: (report) => call(`/api/reports/${report.id}`, "PATCH", { paused: !report.paused }).then(refresh, say),
      async remove(report) {
        const question = report.schedule === "none" ? t.confirmDeleteReport(report.title) : t.confirmDeleteTask(report.title);
        if (!(await sure(question, t.delete))) return;
        await call(`/api/reports/${report.id}`, "DELETE").catch((e) => {
          if (!(e instanceof ServerError && e.status === 404)) say(e); // gone already: fine
        });
        await refresh();
      },
    };
  }, [list, failed, form, refresh, user, hotel, locale, t, router, notice, sure]);
  return <Context value={value}>{children}</Context>;
}

export function useReports(): Reports {
  const value = use(Context);
  if (!value) throw new Error("useReports needs ReportsProvider");
  return value;
}

"use client";

import { useEffect, useRef } from "react";
import type { Messages } from "@/lib/i18n";
import { runTime, scheduleText, zoneCity, type Report } from "@/lib/reports";
import { Icon, type IconName } from "./Icons";
import { useI18n } from "./I18n";
import Modal from "./Modal";

export type TaskExample = Messages["taskExamples"][number];

/** The user's scheduled tasks: when each runs next, how the last run went, and what can be done
 * with it. Before the first one, a few to start from. */
export default function TasksDialog({
  tasks,
  available,
  user,
  notice,
  onNew,
  onEdit,
  onRun,
  onPause,
  onDelete,
  onRefresh,
  onClose,
}: {
  tasks: Report[] | null; // null while loading
  available: boolean; // email is set up and someone is signed in
  user: string | null;
  notice: string | null; // how the last action went (the page's own note is behind this window)
  onNew: (example?: TaskExample) => void;
  onEdit: (task: Report) => void;
  onRun: (task: Report) => void;
  onPause: (task: Report) => void;
  onDelete: (task: Report) => void;
  onRefresh: () => void;
  onClose: () => void;
}) {
  const { locale, t } = useI18n();
  const refresh = useRef(onRefresh);
  refresh.current = onRefresh;

  // A run finishes on its own: how it went shows up while the window is open.
  useEffect(() => {
    refresh.current();
    const timer = setInterval(() => refresh.current(), 15_000);
    return () => clearInterval(timer);
  }, []);

  function lastRun(task: Report): { text: string; tone: string; icon: IconName } | null {
    if (!task.last_run) return { text: t.taskNever, tone: "text-stone-600 dark:text-stone-400", icon: "clock" };
    if (!task.last_status) return null; // sent before results were kept
    const when = runTime(task.last_run, task.timezone, locale);
    if (task.last_status === "ok") return { text: t.taskLastOk(when), tone: "text-green-700 dark:text-green-400", icon: "check" };
    if (task.last_status === "partial")
      return { text: t.taskLastPartial(when, task.last_detail ?? ""), tone: "text-amber-800 dark:text-amber-300", icon: "bell" };
    return { text: t.taskLastFailed(when, t.taskErrors[task.last_detail ?? ""] ?? t.taskErrors.answer), tone: "text-red-700 dark:text-red-400", icon: "close" };
  }

  const action =
    "inline-flex items-center gap-1.5 rounded-lg border border-stone-200 px-2.5 py-1 text-sm text-stone-700 max-sm:min-h-11 max-sm:px-3 hover:bg-stone-100 dark:border-stone-700 dark:text-stone-200 dark:hover:bg-stone-800";

  return (
    <Modal label={t.tasksTitle} onClose={onClose} className="items-end justify-center pb-[calc(0.75rem+env(safe-area-inset-bottom))] sm:items-center">
      <div className="flex max-h-full w-full max-w-2xl flex-col overflow-hidden rounded-2xl bg-white shadow-2xl dark:bg-stone-900">
        <div className="flex items-start gap-3 border-b border-stone-200 p-5 pb-4 dark:border-stone-800">
          <div className="min-w-0 flex-1">
            <h2 className="flex items-center gap-2 text-lg font-semibold">
              <Icon name="clock" className="size-5 text-accent dark:text-sky-400" />
              {t.tasksTitle}
            </h2>
            <p className="mt-1 text-sm text-stone-600 dark:text-stone-400">{t.tasksIntro}</p>
          </div>
          <button onClick={onClose} aria-label={t.close} className="flex size-9 shrink-0 items-center justify-center rounded-lg text-stone-500 max-sm:size-11 hover:bg-stone-100 dark:hover:bg-stone-800">
            <Icon name="close" />
          </button>
        </div>
        <div className="min-h-0 flex-1 space-y-3 overflow-y-auto overscroll-contain p-5">
          {!available && <p className="text-sm text-stone-600 dark:text-stone-400" data-testid="no-email">{t.scheduleNeedsEmail}</p>}
          {available && (
            <button
              onClick={() => onNew()}
              className="inline-flex items-center gap-1.5 rounded-xl bg-accent px-3 py-2 text-sm font-semibold text-white max-sm:min-h-11 hover:opacity-90"
            >
              <Icon name="plus" />
              {t.newTask}
            </button>
          )}
          <p role="status" className={notice ? "rounded-lg bg-stone-900 px-3 py-2 text-sm text-white dark:bg-stone-100 dark:text-stone-900" : "sr-only"}>
            {notice}
          </p>
          {tasks === null ? (
            <p className="text-sm text-stone-500">{t.loading}</p>
          ) : tasks.length ? (
            <ul className="space-y-3">
              {tasks.map((task) => {
                const last = lastRun(task);
                return (
                  <li key={task.id} className="space-y-2 rounded-xl border border-stone-200 p-4 dark:border-stone-800" data-testid="task">
                    <div className="flex flex-wrap items-baseline justify-between gap-x-3">
                      <h3 className="min-w-0 break-words font-semibold">{task.title}</h3>
                      {task.paused && (
                        <span className="rounded-full bg-stone-200 px-2 py-0.5 text-xs font-medium text-stone-700 dark:bg-stone-700 dark:text-stone-200">{t.taskPaused}</span>
                      )}
                    </div>
                    <p className="line-clamp-2 text-sm text-stone-600 dark:text-stone-400">{task.question}</p>
                    <dl className="space-y-1 text-sm">
                      <div className="flex items-start gap-2">
                        <dt><Icon name="calendar" className="mt-0.5 size-4 text-stone-500" /><span className="sr-only">{t.taskWhen}</span></dt>
                        <dd>
                          {scheduleText(task, t, locale)} <span className="text-stone-600 dark:text-stone-400">({t.taskZone(zoneCity(task.timezone))})</span>
                          {task.next_run && <span className="block font-medium">{t.taskNext(runTime(task.next_run, task.timezone, locale))}</span>}
                        </dd>
                      </div>
                      <div className="flex items-start gap-2">
                        <dt><Icon name="send" className="mt-0.5 size-4 text-stone-500" /><span className="sr-only">{t.taskTo}</span></dt>
                        <dd className="min-w-0 break-words">{task.recipients.map((r) => r.address).join(", ") || user}</dd>
                      </div>
                      {task.document && (
                        <div className="flex items-start gap-2">
                          <dt><Icon name="doc" className="mt-0.5 size-4 text-stone-500" /><span className="sr-only">{t.categories.documents}</span></dt>
                          <dd className="min-w-0 break-words">{task.document}</dd>
                        </div>
                      )}
                      {last && (
                        <div className={`flex items-start gap-2 ${last.tone}`}>
                          <dt><Icon name={last.icon} className="mt-0.5 size-4" /></dt>
                          <dd className="min-w-0 break-words" data-testid="last-run">{last.text}</dd>
                        </div>
                      )}
                    </dl>
                    <div className="flex flex-wrap gap-1.5 pt-1">
                      {available && (
                        <button onClick={() => onRun(task)} aria-label={t.taskRunNow(task.title)} className={action}>
                          <Icon name="send" className="size-3.5" />
                          {t.runNow}
                        </button>
                      )}
                      {(available || !task.paused) && (
                        <button onClick={() => onPause(task)} aria-label={task.paused ? t.taskResume(task.title) : t.taskPause(task.title)} className={action}>
                          <Icon name={task.paused ? "refresh" : "stop"} className="size-3.5" />
                          {task.paused ? t.resume : t.pause}
                        </button>
                      )}
                      {available && (
                        <button onClick={() => onEdit(task)} aria-label={t.editReport(task.title)} className={action}>
                          <Icon name="edit" className="size-3.5" />
                          {t.edit}
                        </button>
                      )}
                      <button onClick={() => onDelete(task)} aria-label={t.deleteReport(task.title)} className={action}>
                        <Icon name="trash" className="size-3.5" />
                        {t.delete}
                      </button>
                    </div>
                  </li>
                );
              })}
            </ul>
          ) : (
            available && (
              <div className="space-y-2">
                <p className="text-sm text-stone-600 dark:text-stone-400">{t.tasksEmpty}</p>
                <ul className="space-y-2">
                  {t.taskExamples.map((example) => (
                    <li key={example.title}>
                      <button
                        onClick={() => onNew(example)}
                        className="w-full rounded-xl border border-stone-200 p-3 text-left text-sm hover:border-blue-300 hover:bg-blue-50/50 dark:border-stone-800 dark:hover:border-blue-900 dark:hover:bg-blue-950/30"
                      >
                        <span className="flex flex-wrap items-baseline justify-between gap-x-3">
                          <span className="font-medium">{example.title}</span>
                          <span className="text-xs text-stone-600 dark:text-stone-400">{t.schedules[example.schedule]}</span>
                        </span>
                        <span className="mt-0.5 block text-stone-600 dark:text-stone-400">{example.text}</span>
                      </button>
                    </li>
                  ))}
                </ul>
              </div>
            )
          )}
          {available && <p className="text-xs text-stone-600 dark:text-stone-400">{t.tasksChatTip}</p>}
        </div>
      </div>
    </Modal>
  );
}

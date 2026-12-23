"use client";

import { scheduleText, weekdayIndex, type ChatTask } from "@/lib/reports";
import { Icon } from "./Icons";
import { useI18n } from "./I18n";

/** The task the assistant has just scheduled or changed, in its answer. */
export default function TaskCard({ task, onOpenTasks }: { task: ChatTask; onOpenTasks?: () => void }) {
  const { locale, t } = useI18n();
  return (
    <div className="flex flex-wrap items-center gap-3 rounded-xl border border-stone-200 bg-white p-3 dark:border-stone-800 dark:bg-stone-900" data-testid="task-card">
      <div className="flex size-10 shrink-0 items-center justify-center rounded-lg bg-accent text-white" aria-hidden="true">
        <Icon name="clock" className="size-5" />
      </div>
      <div className="min-w-0 flex-1 basis-52">
        <p className="text-xs text-stone-600 dark:text-stone-400">{task.paused ? t.taskPaused : t.taskCardScheduled}</p>
        <p className="truncate text-sm font-medium">{task.title}</p>
        <p className="text-xs text-stone-600 dark:text-stone-400">
          {scheduleText({ schedule: task.schedule, weekday: weekdayIndex(task.weekday), time: task.time }, t, locale)}
          {task.recipients.length > 0 && ` · ${task.recipients.map((r) => r.address).join(", ")}`}
        </p>
      </div>
      {onOpenTasks && (
        <button onClick={onOpenTasks} className="shrink-0 rounded-lg border border-stone-200 px-3 py-1.5 text-sm font-medium max-sm:min-h-11 hover:bg-stone-50 dark:border-stone-700 dark:hover:bg-stone-800">
          {t.viewTasks}
        </button>
      )}
    </div>
  );
}

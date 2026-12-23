"use client";

import { fileKind, fileUrl, formatSize, type FileInfo, type FileKind } from "@/lib/chat";
import { Icon } from "./Icons";
import { useI18n } from "./I18n";

const TINT: Record<FileKind, string> = {
  xlsx: "bg-emerald-600", pptx: "bg-orange-600", docx: "bg-blue-600", pdf: "bg-red-600", png: "bg-stone-600", other: "bg-stone-600",
};

export default function ArtifactCard({ file, onSchedule }: { file: FileInfo; onSchedule?: () => void }) {
  const { t } = useI18n();
  const kind = fileKind(file);
  const ext = kind === "other" ? "FILE" : kind.toUpperCase();
  return (
    <div
      className="flex flex-wrap items-center gap-3 rounded-xl border border-stone-200 bg-white p-3 dark:border-stone-800 dark:bg-stone-900"
      data-testid="artifact"
    >
      <div
        className={`flex size-10 shrink-0 items-center justify-center rounded-lg text-[10px] font-bold tracking-wide text-white ${TINT[kind]}`}
        aria-hidden="true"
      >
        {ext}
      </div>
      <div className="min-w-0 flex-1 basis-40">
        <p className="truncate text-sm font-medium">{file.filename}</p>
        <p className="text-xs text-stone-500">
          {t.fileTypes[kind]} · {formatSize(file.size)}
        </p>
      </div>
      {onSchedule && (
        <button
          onClick={onSchedule}
          title={t.scheduleHint}
          className="inline-flex shrink-0 items-center gap-1.5 rounded-lg border border-stone-200 px-3 py-1.5 text-sm font-medium max-sm:min-h-11 hover:bg-stone-50 dark:border-stone-700 dark:hover:bg-stone-800"
        >
          <Icon name="clock" className="size-3.5" />
          {t.scheduleIt}
        </button>
      )}
      <a
        href={fileUrl(file)}
        download={file.filename}
        className="shrink-0 rounded-lg bg-accent px-3 py-1.5 text-sm font-medium text-white hover:opacity-90"
      >
        {t.download}
      </a>
    </div>
  );
}

"use client";

import { useCallback, useEffect, useState } from "react";
import { modelName, type AiSettings, type AiTest } from "@/lib/ai";
import { formatNumber } from "@/lib/i18n";
import ApiCalls, { secs, usd } from "./ApiCalls";
import { useI18n } from "./I18n";
import { Icon } from "./Icons";

type Api = (path: string, method?: string, body?: unknown) => Promise<any>;

const button = "rounded-lg border border-stone-200 px-3 py-1.5 text-sm hover:bg-stone-100 disabled:opacity-50 disabled:hover:bg-transparent dark:border-stone-700 dark:hover:bg-stone-900";
const primary = "rounded-lg bg-accent px-4 py-1.5 text-sm font-medium text-white hover:opacity-90 disabled:opacity-50";
const hint = "text-xs text-stone-600 dark:text-stone-400";

/** The Claude API key, model and effort everyone's questions are answered with, a test of them, and the
 * log of what was asked. */
export default function AiPanel({ api, onNotice }: { api: Api; onNotice: (text: string | null) => void }) {
  const { t, locale } = useI18n();
  const [data, setData] = useState<AiSettings | null>(null);
  const [model, setModel] = useState("");
  const [effort, setEffort] = useState("");
  // The key: kept as it is, a new one being typed, or back to the server's.
  const [keyChange, setKeyChange] = useState<"keep" | "new" | "server">("keep");
  const [newKey, setNewKey] = useState("");
  const [shown, setShown] = useState(false);
  const [current, setCurrent] = useState<string | null>(null); // the key in use, once asked for
  const [busy, setBusy] = useState(false);
  const [testing, setTesting] = useState(false);
  const [tested, setTested] = useState<AiTest | null>(null);
  const [asked, setAsked] = useState(0); // times Claude was asked here, to show it in the log

  const show = useCallback((d: AiSettings) => {
    setData(d);
    setModel(d.model);
    setEffort(d.effort);
    setKeyChange(d.key_source === "none" && d.can_save_key ? "new" : "keep");
    setNewKey("");
    setShown(false);
    setCurrent(null);
  }, []);

  useEffect(() => {
    api("ai").then((d) => d && show(d));
  }, [api, show]);

  if (!data) return null;

  const typing = keyChange === "new";
  const changes = {
    ...(model !== data.model ? { model } : {}),
    ...(effort !== data.effort ? { effort } : {}),
    ...(typing && newKey.trim() ? { api_key: newKey.trim() } : keyChange === "server" ? { api_key: "" } : {}),
  };
  const dirty = Object.keys(changes).length > 0;
  const level = Math.max(0, data.efforts.indexOf(effort));

  const changeKey = (to: typeof keyChange) => {
    setKeyChange(to);
    setNewKey("");
    setShown(false);
    setCurrent(null);
  };

  /** The eye: shows what is being typed, or asks the server for the key in use. */
  const toggle = async () => {
    if (shown || typing) {
      setShown(!shown);
      setCurrent(null);
      return;
    }
    const d = await api("ai/key", "POST");
    if (!d) return;
    setCurrent(d.api_key);
    setShown(true);
  };

  /** Asks Claude a short question with what is selected, saved or not. */
  const test = async () => {
    setTesting(true);
    setTested(null);
    onNotice(null);
    const result: AiTest | null = await api("ai/test", "POST", { ...changes, language: locale });
    setTesting(false);
    if (!result) return;
    setTested(result);
    setAsked((n) => n + 1);
  };

  return (
    <>
      <form
        className="mt-4 max-w-2xl space-y-7"
        data-testid="ai-panel"
        autoComplete="off"
        onSubmit={async (e) => {
          e.preventDefault();
          if (!dirty) return;
          setBusy(true);
          onNotice(null);
          const saved = await api("ai", "PATCH", { ...changes, language: locale });
          setBusy(false);
          setAsked((n) => n + 1);
          if (saved) {
            show(saved);
            onNotice(t.aiSaved);
          }
        }}
      >
        <p className="text-sm text-stone-600 dark:text-stone-400">{t.aiIntro}</p>

        <div className="text-sm">
          <label htmlFor="ai-key" className="font-medium">{t.aiKey}</label>
          <div className="mt-1 flex flex-wrap items-start gap-2">
            <div className="relative min-w-0 flex-1 basis-72">
              <input
                id="ai-key"
                // Masked by the server unless asked for, so only what is typed here needs hiding.
                type={typing && !shown ? "password" : "text"}
                value={typing ? newKey : keyChange === "server" ? "" : (current ?? data.key_hint ?? "")}
                onChange={(e) => setNewKey(e.target.value)}
                readOnly={!typing}
                placeholder={typing ? "sk-ant-…" : keyChange === "server" ? t.aiKeyServerPending : t.aiKeyNone}
                autoFocus={typing && data.key_source !== "none"}
                autoComplete="off"
                autoCapitalize="none"
                autoCorrect="off"
                spellCheck={false}
                maxLength={500}
                aria-describedby="ai-key-hint"
                className="w-full rounded-lg border border-stone-300 bg-white py-2 pl-3 pr-11 font-mono text-sm read-only:bg-stone-100 focus:border-accent dark:border-stone-700 dark:bg-stone-900 dark:read-only:bg-stone-900/50"
              />
              <button
                type="button"
                onClick={toggle}
                disabled={typing ? !newKey : keyChange === "server" || data.key_source === "none"}
                aria-label={shown ? t.aiKeyHide : t.aiKeyShow}
                aria-pressed={shown}
                title={shown ? t.aiKeyHide : t.aiKeyShow}
                className="absolute inset-y-0 right-0 flex w-11 items-center justify-center text-stone-500 hover:text-stone-800 disabled:opacity-40 dark:text-stone-400 dark:hover:text-stone-200"
              >
                <Icon name={shown ? "eyeOff" : "eye"} className="size-5" />
              </button>
            </div>
            {keyChange === "keep" ? (
              <>
                <button type="button" className={`${button} py-2`} disabled={!data.can_save_key} onClick={() => changeKey("new")}>{t.aiKeyChange}</button>
                {(data.key_source === "saved" || data.key_unreadable) && data.env_key && (
                  <button type="button" className={`${button} py-2`} onClick={() => changeKey("server")}>{t.aiKeyUseServer}</button>
                )}
              </>
            ) : (
              data.key_source !== "none" && (
                <button type="button" className={`${button} py-2`} onClick={() => changeKey("keep")}>{t.cancel}</button>
              )
            )}
          </div>
          <p id="ai-key-hint" className={`mt-1.5 ${hint}`}>
            {typing ? t.aiKeyNewHint : t.aiKeySource[data.key_source]}
            {!data.can_save_key && ` ${t.aiKeyNeedsSecret}`}
          </p>
          {data.key_unreadable && <p role="alert" className="mt-1.5 text-xs text-amber-800 dark:text-amber-300">{t.aiKeyUnreadable}</p>}
        </div>

        <fieldset className="text-sm">
          <legend className="font-medium">{t.aiModel}</legend>
          <div className="mt-2 flex flex-wrap gap-2">
            {data.models.map((id) => (
              <label
                key={id}
                className="cursor-pointer rounded-full border border-stone-300 px-4 py-1.5 hover:bg-stone-100 has-checked:border-accent has-checked:bg-accent has-checked:text-white has-focus-visible:outline-2 has-focus-visible:outline-offset-2 has-focus-visible:outline-accent max-sm:py-2.5 dark:border-stone-700 dark:hover:bg-stone-900 dark:has-checked:border-accent dark:has-checked:bg-accent dark:has-focus-visible:outline-sky-400"
              >
                <input
                  type="radio"
                  name="model"
                  value={id}
                  checked={model === id}
                  onChange={() => setModel(id)}
                  aria-describedby="ai-model-hint"
                  className="sr-only"
                />
                {modelName(id)}
                {id === data.default_model && <span className="opacity-80"> · {t.aiDefault}</span>}
              </label>
            ))}
          </div>
          <p id="ai-model-hint" className={`mt-2 ${hint}`}>
            {t.aiModelHints[model] && <>{t.aiModelHints[model]} </>}
            <code className="whitespace-nowrap">{model}</code>
          </p>
        </fieldset>

        <div className="text-sm">
          <div className="flex items-baseline justify-between gap-2">
            <label htmlFor="ai-effort" className="font-medium">{t.aiEffort}</label>
            <output htmlFor="ai-effort" className="font-medium text-accent dark:text-sky-400">
              {effort}
              {effort === data.default_effort && ` · ${t.aiDefault}`}
            </output>
          </div>
          {/* The thumb's centre stops half its width from the ends: the labels are inset as much. */}
          <div className="mx-5">
            <input
              id="ai-effort"
              type="range"
              min={0}
              max={data.efforts.length - 1}
              step={1}
              value={level}
              onChange={(e) => setEffort(data.efforts[Number(e.target.value)])}
              aria-valuetext={effort}
              aria-describedby="ai-effort-hint"
              className="mt-2 block h-8 w-full cursor-pointer rounded-lg accent-accent"
            />
            <div aria-hidden="true" className={`mt-1.5 flex justify-between px-2 ${hint}`}>
              {data.efforts.map((e) => (
                <span key={e} className={`flex w-0 justify-center whitespace-nowrap ${e === effort ? "font-medium text-stone-900 dark:text-stone-100" : ""}`}>
                  {e}
                </span>
              ))}
            </div>
          </div>
          <p id="ai-effort-hint" className={`mt-3 ${hint}`}>{t.aiEffortHints[effort]}</p>
        </div>

        <div>
          <div className="flex flex-wrap items-center gap-2">
            <button type="submit" disabled={busy || testing || !dirty} className={primary}>{busy ? t.aiChecking : t.save}</button>
            <button type="button" disabled={busy || testing} aria-describedby="ai-test-hint" className={button} onClick={test}>
              {testing ? t.aiTesting : t.aiTest}
            </button>
            {dirty && !busy && !testing && <button type="button" className={button} onClick={() => show(data)}>{t.discard}</button>}
          </div>
          <p id="ai-test-hint" className={`mt-1.5 ${hint}`}>{t.aiTestHint}</p>
          <div role="status" data-testid="ai-test">{tested && <TestResult result={tested} />}</div>
        </div>
      </form>
      <ApiCalls version={asked} />
    </>
  );
}

/** The model and effort a test used, and what Claude replied. */
function TestResult({ result: r }: { result: AiTest }) {
  const { t, locale } = useI18n();
  const answered = r.answered_by ?? r.model;
  return (
    <div className={`mt-3 space-y-3 rounded-xl border p-4 text-sm ${r.ok ? "border-emerald-300 bg-emerald-50 dark:border-emerald-900 dark:bg-emerald-950/40" : "border-red-300 bg-red-50 dark:border-red-900 dark:bg-red-950/40"}`}>
      <p className="font-medium">{r.ok ? t.aiTestOk : t.aiTestFailed}</p>
      {r.error && <p className="wrap-anywhere">{r.error}</p>}
      <dl className="grid gap-3 sm:grid-cols-2">
        <div>
          <dt className={hint}>{r.answered_by ? t.aiTestModel : t.aiModel}</dt>
          <dd>
            <span className="font-medium">{modelName(answered)}</span> <code className="text-xs">{answered}</code>
            {r.answered_by && <span className={`block ${hint}`}>{t.aiTestModelNote}</span>}
          </dd>
        </div>
        <div>
          <dt className={hint}>{r.answered_by ? t.aiTestEffort : t.aiEffort}</dt>
          <dd>
            <span className="font-medium">{r.effort}</span>
            {r.answered_by && <span className={`block ${hint}`}>{t.aiTestEffortNote}</span>}
          </dd>
        </div>
        {r.reply && (
          <div className="sm:col-span-2">
            <dt className={hint}>{t.aiTestReply}</dt>
            <dd className="whitespace-pre-wrap wrap-anywhere">{r.reply}</dd>
          </div>
        )}
      </dl>
      {r.answered_by && !r.answered_by.startsWith(r.model) && !r.model.startsWith(r.answered_by) && <p>{t.aiTestOther(modelName(r.model))}</p>}
      <p className={`tabular-nums ${hint}`}>
        {t.aiTestUsed(secs(r.seconds, locale), formatNumber(r.tokens, locale), r.cost === null ? t.callsNoPrice : usd(r.cost, locale))}
      </p>
    </div>
  );
}

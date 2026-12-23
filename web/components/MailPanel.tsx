"use client";

import { useEffect, useState } from "react";
import { cleaned, type MailDesign, type MailKind, type MailSettings } from "@/lib/mail";
import { useI18n } from "./I18n";
import { Icon } from "./Icons";
import MailTemplate, { button, field, hint, primary, type Api } from "./MailTemplate";

type Notify = (text: string | null) => void;

const warning = "mt-1.5 text-xs text-amber-800 dark:text-amber-300";

/** How the site's emails are sent (Resend) and how they look. */
export default function MailPanel({ api, email, onNotice }: { api: Api; email: string; onNotice: Notify }) {
  const { t } = useI18n();
  const [data, setData] = useState<MailSettings | null>(null);
  // The template being changed: previews and tests show it before it's saved.
  const [design, setDesign] = useState<MailDesign | null>(null);
  const [kind, setKind] = useState<MailKind>("daily");
  const [unsaved, setUnsaved] = useState(false); // of the sending settings

  useEffect(() => {
    api("mail").then((d) => {
      if (!d) return;
      setData(d);
      setDesign(d.design);
    });
  }, [api]);

  if (!data || !design) return null;

  return (
    <div className="mt-4 space-y-10" data-testid="mail-panel">
      <section aria-labelledby="mail-sending" className="max-w-2xl">
        <h2 id="mail-sending" className="text-base font-semibold">{t.mailSending}</h2>
        <p className={`mt-1 flex items-start gap-2 text-sm ${data.via === "none" ? "text-amber-800 dark:text-amber-300" : "text-stone-600 dark:text-stone-400"}`} data-testid="mail-status">
          <Icon name={data.via === "none" ? "bell" : "check"} className="mt-0.5 size-4" />
          {data.via === "resend"
            ? t.mailViaResend(data.from_name ? `${data.from_name} <${data.from_address}>` : data.from_address)
            : data.via === "smtp" ? t.mailViaSmtp(data.smtp_from) : t.mailViaNone}
        </p>
        <Sending api={api} data={data} onNotice={onNotice} onUnsaved={setUnsaved} onSaved={setData} />
        <Test api={api} email={email} design={design} kind={kind} unsaved={unsaved} onNotice={onNotice} />
      </section>
      <MailTemplate
        api={api}
        saved={data.design}
        original={data.default_design}
        design={design}
        onDesign={setDesign}
        kind={kind}
        onKind={setKind}
        onSaved={(d) => {
          setData({ ...d, domain: data.domain });
          setDesign(d.design);
          onNotice(t.mailTemplateSaved);
        }}
        onNotice={onNotice}
      />
    </div>
  );
}

/** The Resend API key and who the emails come from. */
function Sending({ api, data, onSaved, onUnsaved, onNotice }: {
  api: Api;
  data: MailSettings;
  onSaved: (data: MailSettings) => void;
  onUnsaved: (unsaved: boolean) => void;
  onNotice: Notify;
}) {
  const { t, locale } = useI18n();
  // The key: kept as it is, a new one being typed, or taken out.
  const start = data.key_hint || !data.can_save_key ? "keep" : "new";
  const [keyChange, setKeyChange] = useState<"keep" | "new" | "none">(start);
  const [newKey, setNewKey] = useState("");
  const [shown, setShown] = useState(false);
  const [name, setName] = useState(data.from_name);
  const [address, setAddress] = useState(data.from_address);
  const [busy, setBusy] = useState(false);

  const typing = keyChange === "new";
  const changes = {
    ...(typing && newKey.trim() ? { api_key: newKey.trim() } : keyChange === "none" ? { api_key: "" } : {}),
    ...(name.trim() !== data.from_name ? { from_name: name } : {}),
    ...(address.trim().toLowerCase() !== data.from_address ? { from_address: address } : {}),
  };
  const dirty = Object.keys(changes).length > 0;
  useEffect(() => onUnsaved(dirty), [dirty, onUnsaved]);

  const changeKey = (to: typeof keyChange) => {
    setKeyChange(to);
    setNewKey("");
    setShown(false);
  };
  const show = (d: MailSettings) => {
    changeKey(d.key_hint || !d.can_save_key ? "keep" : "new");
    setName(d.from_name);
    setAddress(d.from_address);
  };
  const domain = !dirty && data.domain;

  return (
    <form
      className="mt-5 space-y-5 text-sm"
      autoComplete="off"
      onSubmit={async (e) => {
        e.preventDefault();
        if (!dirty) return;
        setBusy(true);
        onNotice(null);
        const saved: MailSettings | null = await api("mail", "PATCH", { ...changes, language: locale });
        setBusy(false);
        if (!saved) return;
        onSaved(saved);
        show(saved);
        onNotice(saved.via === "resend" && saved.domain === "unknown" ? t.mailSavedTry : t.saved);
      }}
    >
      <div>
        <label htmlFor="mail-key" className="font-medium">{t.mailKey}</label>
        <div className="mt-1 flex flex-wrap items-start gap-2">
          <div className="relative min-w-0 flex-1 basis-72">
            <input
              id="mail-key"
              // The saved one comes masked, so only what is typed here needs hiding.
              type={typing && !shown ? "password" : "text"}
              value={typing ? newKey : keyChange === "none" ? "" : (data.key_hint ?? "")}
              onChange={(e) => setNewKey(e.target.value)}
              readOnly={!typing}
              placeholder={typing ? "re_…" : keyChange === "none" ? t.mailKeyRemoving : t.mailKeyNone}
              autoFocus={typing && !!data.key_hint}
              autoComplete="off"
              autoCapitalize="none"
              autoCorrect="off"
              spellCheck={false}
              maxLength={500}
              aria-describedby="mail-key-hint"
              className={`${field} pr-11 font-mono read-only:bg-stone-100 dark:read-only:bg-stone-900/50`}
            />
            {typing && (
              <button
                type="button"
                onClick={() => setShown(!shown)}
                aria-label={shown ? t.aiKeyHide : t.aiKeyShow}
                aria-pressed={shown}
                title={shown ? t.aiKeyHide : t.aiKeyShow}
                className="absolute inset-y-0 right-0 flex w-11 items-center justify-center text-stone-500 hover:text-stone-800 dark:text-stone-400 dark:hover:text-stone-200"
              >
                <Icon name={shown ? "eyeOff" : "eye"} className="size-5" />
              </button>
            )}
          </div>
          {data.key_hint && (keyChange === "keep" ? (
            <>
              <button type="button" className={`${button} py-2`} disabled={!data.can_save_key} onClick={() => changeKey("new")}>{t.aiKeyChange}</button>
              <button type="button" className={`${button} py-2`} onClick={() => changeKey("none")}>{t.mailKeyRemove}</button>
            </>
          ) : (
            <button type="button" className={`${button} py-2`} onClick={() => changeKey("keep")}>{t.cancel}</button>
          ))}
        </div>
        <p id="mail-key-hint" className={`mt-1.5 ${hint}`}>
          {typing ? t.mailKeyNewHint : keyChange === "none" ? t.mailKeyRemoveHint : data.key_hint ? t.mailKeySaved : ""}
          {!data.can_save_key && ` ${t.mailKeyNeedsSecret}`}
        </p>
        {data.key_unreadable && <p role="alert" className={warning}>{t.mailKeyUnreadable}</p>}
      </div>

      <div className="grid gap-5 sm:grid-cols-2">
        <div>
          <label htmlFor="mail-name" className="font-medium">{t.mailFromName}</label>
          <input
            id="mail-name"
            value={name}
            onChange={(e) => setName(e.target.value)}
            maxLength={100}
            placeholder="Goliatt"
            autoComplete="off"
            aria-describedby="mail-name-hint"
            className={`mt-1 ${field}`}
          />
          <p id="mail-name-hint" className={`mt-1.5 ${hint}`}>{t.mailFromNameHint}</p>
        </div>
        <div>
          <label htmlFor="mail-address" className="font-medium">{t.mailFromAddress}</label>
          <input
            id="mail-address"
            type="email"
            value={address}
            onChange={(e) => setAddress(e.target.value)}
            required={keyChange !== "none" && !!(data.key_hint || newKey)}
            maxLength={254}
            placeholder={t.mailFromAddressExample}
            autoComplete="off"
            autoCapitalize="none"
            autoCorrect="off"
            spellCheck={false}
            aria-describedby="mail-address-hint"
            className={`mt-1 ${field}`}
          />
          <p id="mail-address-hint" className={`mt-1.5 ${hint}`}>{t.mailFromAddressHint}</p>
          {(domain === "unverified" || domain === "testing") && (
            <p role="alert" className={warning}>{domain === "testing" ? t.mailDomainTesting : t.mailDomainUnverified}</p>
          )}
        </div>
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <button type="submit" disabled={busy || !dirty} className={primary}>{busy ? t.mailChecking : t.save}</button>
        {dirty && !busy && <button type="button" className={button} onClick={() => show(data)}>{t.discard}</button>}
      </div>
    </form>
  );
}

/** Sends the email of the preview, with the template as it's being designed. */
function Test({ api, email, design, kind, unsaved, onNotice }: {
  api: Api;
  email: string;
  design: MailDesign;
  kind: MailKind;
  unsaved: boolean;
  onNotice: Notify;
}) {
  const { t, locale } = useI18n();
  const [to, setTo] = useState(email);
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<string | null>(null);

  return (
    <form
      className="mt-6 rounded-xl border border-stone-200 p-4 text-sm dark:border-stone-800"
      onSubmit={async (e) => {
        e.preventDefault();
        setResult(null);
        onNotice(null);
        if (unsaved) {
          setResult(t.mailTestSaveFirst);
          return;
        }
        setBusy(true);
        const sent = await api("mail/test", "POST", { to, design: cleaned(design), kind, language: locale });
        setBusy(false);
        if (sent) setResult(t.mailTestSent(sent.to));
      }}
    >
      <label htmlFor="mail-test" className="font-medium">{t.mailTest}</label>
      <div className="mt-1 flex flex-wrap gap-2">
        <input
          id="mail-test"
          type="email"
          required
          value={to}
          onChange={(e) => setTo(e.target.value)}
          maxLength={254}
          autoComplete="email"
          autoCapitalize="none"
          autoCorrect="off"
          spellCheck={false}
          aria-describedby="mail-test-hint"
          className={`min-w-0 flex-1 basis-60 ${field}`}
        />
        <button type="submit" disabled={busy} className={`${button} flex items-center gap-1.5 py-2`}>
          <Icon name="send" />
          {busy ? t.mailTestSending : t.mailTestSend}
        </button>
      </div>
      <p id="mail-test-hint" className={`mt-1.5 ${hint}`}>{t.mailTestHint}</p>
      <p role="status" className="mt-1.5 font-medium empty:hidden">{result}</p>
    </form>
  );
}

"use client";

import { useI18n } from "./I18n";

export type InviteChannel = "email" | "sms" | "whatsapp";
export const INVITE_CHANNELS: InviteChannel[] = ["email", "sms", "whatsapp"];
/** How the agent sends each channel: "simulated" providers only log the message. */
export type ChannelStatus = { channel: InviteChannel; provider: string; simulated: boolean };
/** What happened to one channel of an invitation. */
export type Delivery = { channel: InviteChannel; to: string; status: "sent" | "simulated" | "failed" | "skipped"; detail: string };

/** Which ways to send an invitation (email, SMS, WhatsApp), with a note for the ones not set up
 * with a real provider yet. */
export function InvitePicker({
  value,
  onChange,
  status,
  has,
}: {
  value: InviteChannel[];
  onChange: (next: InviteChannel[]) => void;
  status: ChannelStatus[];
  /** Whether the person has an email / phone, so a channel without one can say so. */
  has: { email: boolean; phone: boolean };
}) {
  const { t } = useI18n();
  const simulated = status.filter((s) => value.includes(s.channel) && s.simulated);
  return (
    <fieldset className="text-sm">
      <legend className="font-medium">{t.inviteVia}</legend>
      <div className="mt-1 flex flex-wrap gap-x-5 gap-y-1">
        {INVITE_CHANNELS.map((c) => (
          <label key={c} className="flex items-center gap-2">
            <input
              type="checkbox"
              name={`invite-${c}`}
              checked={value.includes(c)}
              onChange={(e) => onChange(e.target.checked ? [...value, c] : value.filter((x) => x !== c))}
            />
            {t.inviteBy(t.inviteChannels[c])}
          </label>
        ))}
      </div>
      {value.some((c) => c !== "email") && !has.phone && (
        <span className="mt-1 block text-xs text-amber-700 dark:text-amber-400">{t.inviteNeedsPhone}</span>
      )}
      {value.includes("email") && !has.email && (
        <span className="mt-1 block text-xs text-amber-700 dark:text-amber-400">{t.inviteNeedsEmail}</span>
      )}
      {simulated.length > 0 && (
        <span className="mt-1 block text-xs text-stone-500">
          {t.inviteSimulated(simulated.map((s) => t.inviteChannels[s.channel]).join(", "))}
        </span>
      )}
    </fieldset>
  );
}

/** One line for the notice after sending: what went where. */
export function describeDelivery(t: ReturnType<typeof useI18n>["t"], results: Delivery[]): string {
  return results
    .map((d) => `${t.inviteChannels[d.channel]}: ${d.status === "skipped" ? d.detail : t.inviteStatus[d.status]}`)
    .join(" · ");
}

// "Send selected" and "Schedule selected" (migration 0063), on the WhatsApp and the Email follow-ups pages: what will go
// out with which template, what can't and why, the time for a schedule, and the API's answer for each lead. Each lead goes
// with its own industry's template. The API checks every rule again.

import { useState } from "react";
import { useMutation } from "@tanstack/react-query";
import { t } from "../../i18n";
import { formatCount } from "../../i18n/format";
import type { BulkSendResult } from "../../lib/callFollowups";
import type { SendingHours } from "../../lib/interestedLeads";
import { useToast } from "../toast";
import { ErrorNote, Modal } from "../ui";
import { useEarlierMessages } from "./EarlierMessages";
import { useRefreshFollowUps, type Channel } from "./industry";
import { fmtWhen, reasonText, stageName } from "./leads";

export interface BulkRow {
  id: string;
  name: string;
  template: string | null;
  /** The stage its call ended in (WhatsApp, 0067). */
  stage?: string;
  /** Why this one can't go along; null = it is sent. */
  problem: string | null;
}

const two = (n: number) => String(n).padStart(2, "0");
/** For <input type="datetime-local">: this browser's own time. */
export const toLocalInput = (d: Date) => `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}T${two(d.getHours())}:${two(d.getMinutes())}`;
/** The next full hour that is at least 30 minutes away. */
export const suggestedTime = (now = Date.now()) => {
  const d = new Date(now + 90 * 60_000);
  d.setMinutes(0, 0, 0);
  return toLocalInput(d);
};
/** The picked time, or why it can't be used. */
export function readTime(value: string, now = Date.now()): { at: string } | { problem: string } {
  const d = new Date(value);
  if (!value || Number.isNaN(d.getTime())) return { problem: t("followups.bulk.pickTime") };
  return d.getTime() <= now ? { problem: t("followups.bulk.past") } : { at: d.toISOString() };
}

export function TimeField({ value, onChange, channel, hours }: { value: string; onChange: (v: string) => void; channel: Channel; hours?: SendingHours }) {
  return (
    <div>
      <label className="label" htmlFor="fu-when">
        {t("followups.bulk.time")}
      </label>
      <input id="fu-when" type="datetime-local" className="input max-w-[260px]" value={value} min={toLocalInput(new Date())} onChange={(e) => onChange(e.target.value)} />
      {channel === "whatsapp" && hours ? <p className="mt-1 text-xs text-slate-550">{t("followups.bulk.hours", { start: hours.startTime, end: hours.endTime, zone: hours.timezone })}</p> : null}
    </div>
  );
}

export function BulkSendModal({
  channel,
  rows,
  schedule,
  hours,
  note,
  submit,
  onDone,
  onClose,
}: {
  channel: Channel;
  rows: BulkRow[];
  schedule: boolean;
  hours?: SendingHours;
  /** Shown above the buttons (test mode). */
  note?: string;
  submit: (ids: string[], at: string | null) => Promise<BulkSendResult>;
  /** The leads that were accepted: they leave the selection. */
  onDone: (ids: string[]) => void;
  onClose: () => void;
}) {
  const toast = useToast();
  const refresh = useRefreshFollowUps();
  const [value, setValue] = useState(() => suggestedTime());
  const [timeProblem, setTimeProblem] = useState<string | null>(null);
  const [refused, setRefused] = useState<{ accepted: number; items: { name: string; error: string }[] } | null>(null);
  const ready = rows.filter((r) => !r.problem);
  const skipped = rows.filter((r) => r.problem);
  const perTemplate = new Map<string, number>();
  for (const r of ready) perTemplate.set(r.template ?? "", (perTemplate.get(r.template ?? "") ?? 0) + 1);
  const perStage = new Map<string, number>();
  for (const r of ready) if (r.stage) perStage.set(r.stage, (perStage.get(r.stage) ?? 0) + 1);
  const send = useMutation({
    mutationFn: (o: { ids: string[]; at: string | null }) => submit(o.ids, o.at),
    onSuccess: (r, { at }) => {
      onDone(r.results.filter((x) => x.ok).map((x) => x.id));
      if (r.accepted) toast.success(at ? t("followups.bulk.scheduled", { count: r.accepted, when: fmtWhen(at) }) : t("followups.bulk.sent", { count: r.accepted }));
      if (!r.refused) return onClose();
      const names = new Map(rows.map((x) => [x.id, x.name]));
      setRefused({ accepted: r.accepted, items: r.results.filter((x) => !x.ok).map((x) => ({ name: names.get(x.id) ?? x.id, error: x.error ?? "" })) });
    },
    onSettled: refresh,
  });
  const earlier = useEarlierMessages();
  /** One question for the whole selection first: who already received a message. */
  const start = (at: string | null) => {
    const ids = ready.map((r) => r.id);
    const names = new Map(ready.map((r) => [r.id, r.name]));
    earlier.ask({ channel, leads: ids.map((leadId) => ({ leadId })) }, { ids, nameOf: (id) => names.get(id) ?? id, send: (picked) => send.mutate({ ids: picked, at }) });
  };
  const go = () => {
    if (!schedule) return start(null);
    const time = readTime(value);
    if ("problem" in time) return setTimeProblem(time.problem);
    setTimeProblem(null);
    start(time.at);
  };
  if (earlier.popup) return earlier.popup;
  return (
    <Modal open onClose={onClose} title={t(schedule ? "followups.bulk.scheduleTitle" : "followups.bulk.sendTitle", { count: rows.length })}>
      <div className="space-y-4 text-sm" data-testid="fu-bulk-modal">
        {refused ? (
          <>
            <p className="font-medium text-ink">{t("followups.bulk.result", { accepted: refused.accepted, refused: refused.items.length })}</p>
            <Reasons items={refused.items} />
            <div className="flex justify-end">
              <button type="button" className="btn-primary" onClick={onClose}>
                {t("common.close")}
              </button>
            </div>
          </>
        ) : (
          <>
            {ready.length ? (
              <>
                <table className="w-full text-left">
                  <thead className="text-xs text-slate-550">
                    <tr>
                      <th className="py-1 font-medium">{t("followups.bulk.template")}</th>
                      <th className="py-1 text-right font-medium">{t("followups.bulk.leads")}</th>
                    </tr>
                  </thead>
                  <tbody className="text-ink">
                    {[...perTemplate].map(([name, n]) => (
                      <tr key={name} className="border-t border-line-subtle">
                        <td className="py-1.5">{name || t("followups.bulk.noTemplate")}</td>
                        <td className="py-1.5 text-right tabular-nums">{formatCount(n)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
                {perStage.size ? (
                  <p className="text-xs text-slate-600" data-testid="fu-bulk-stages">
                    {t("stages.label")}: {[...perStage].map(([s, n]) => `${stageName(s)} (${formatCount(n)})`).join(", ")}
                  </p>
                ) : null}
                {schedule ? <TimeField value={value} onChange={setValue} channel={channel} hours={hours} /> : null}
                {timeProblem ? (
                  <p role="alert" className="text-xs text-crit">
                    {timeProblem}
                  </p>
                ) : null}
                <p className="text-xs text-slate-600">{t(channel === "whatsapp" ? "followups.bulk.whatsappHow" : "followups.bulk.emailHow")}</p>
              </>
            ) : (
              <p className="text-ink">{t("followups.bulk.nothing")}</p>
            )}
            {skipped.length ? (
              <div className="space-y-1.5">
                <p className="text-xs font-medium text-warn">{t("followups.bulk.skipped", { value: formatCount(skipped.length) })}</p>
                <Reasons items={skipped.map((r) => ({ name: r.name, error: r.problem! }))} />
              </div>
            ) : null}
            {note ? <p className="rounded-md bg-warn-soft px-3 py-2 text-xs text-warn">{note}</p> : null}
            {(earlier.error ?? send.error) ? <ErrorNote error={earlier.error ?? send.error} /> : null}
            <div className="flex justify-end gap-2">
              <button type="button" className="btn-ghost" onClick={onClose}>
                {t("common.cancel")}
              </button>
              <button type="button" className="btn-primary" disabled={!ready.length || earlier.checking || send.isPending} onClick={go}>
                {t(schedule ? "followups.bulk.scheduleNow" : "followups.bulk.sendNow", { value: formatCount(ready.length) })}
              </button>
            </div>
          </>
        )}
      </div>
    </Modal>
  );
}

/** "Not sent: …" from the API: the reason alone, in the reader's language when it is a known one. */
const reasonOf = (error: string) => reasonText(error.replace(/^Not sent: (?=.*(nobody spoke|hung up|wrong person))/, ""));

const Reasons = ({ items }: { items: { name: string; error: string }[] }) => (
  <ul className="max-h-48 space-y-1 overflow-y-auto rounded-md bg-surface-muted px-3 py-2 text-xs text-slate-600" data-testid="fu-bulk-reasons">
    {items.map((i, n) => (
      <li key={n}>
        <span className="font-medium text-ink">{i.name}</span>: {reasonOf(i.error)}
      </li>
    ))}
  </ul>
);

// The Auto ON / OFF button in the header of the WhatsApp and the Email follow-ups pages (migration 0063), one per channel.
// ON asks first: what will happen, the test mode, the industries switched on, the limits, and for WhatsApp a Shadow trial
// that is not finished (a warning, no longer a block). OFF needs no question: new follow-ups wait for a person.
//   WhatsApp   ON = the mode Full auto, OFF = Review first (PUT /api/interested-leads/mode)
//   Email      PUT /api/email-followups/auto
// AutoSwitches shows the same two settings as switches on the Voicecall Contact page of every call language: one setting
// per channel, for all languages (its tooltip says so).

import { TriangleAlert, Zap } from "lucide-react";
import { useState, type ReactNode } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { t } from "../../i18n";
import { api } from "../../lib/api";
import { EMAIL_FOLLOWUPS_API, useEmailConfig, type EmailConfig } from "../../lib/emailFollowups";
import { INTERESTED_LEADS_API, INTERESTED_LEADS_KEY, MODE_LABEL, useInterestedLeadsConfig, type Hold, type InterestedLeadsConfig, type SendingHours, type Settings } from "../../lib/interestedLeads";
import { Switch as Toggle } from "../Switch";
import { useToast } from "../toast";
import { ErrorNote, Modal, Spinner } from "../ui";
import { holdLine } from "./Hold";
import { useRefreshFollowUps, type Channel } from "./industry";

interface SwitchProps {
  channel: Channel;
  on: boolean;
  canEdit: boolean;
  /** Why it can't be turned on. */
  blocked?: string;
  pending: boolean;
  testMode: boolean;
  /** WhatsApp only: ON, but paused (its banner says why). */
  paused?: boolean;
  /** What holds it now (the gap between two messages is not worth saying here). */
  hold?: Hold | null;
  /** On the Voicecall Contact page: a coloured switch with its state and test mode beside it. */
  inline?: boolean;
  onTurnOn: () => void;
  onTurnOff: () => void;
}

const COLOR = { whatsapp: "green", email: "red" } as const;

function Switch({ channel, on, canEdit, blocked, pending, testMode, paused, hold, inline, onTurnOn, onTurnOff }: SwitchProps) {
  const held = hold && hold.code !== "gap" ? holdLine(hold) : null;
  const why = !canEdit ? t("followups.auto.adminHint") : !on ? blocked : undefined;
  if (inline)
    return (
      <span className="inline-flex items-center gap-2" title={[why, t("followups.auto.allLanguages")].filter(Boolean).join(". ")} data-testid={`auto-${channel}`}>
        <Toggle on={on} label={t(`followups.auto.${channel}`)} color={COLOR[channel]} disabled={!!why || pending} onChange={on ? onTurnOff : onTurnOn} />
        <span className="leading-tight">
          <span className="block whitespace-nowrap text-ink">
            {t(`followups.auto.${channel}`)}: <strong>{on ? t("followups.auto.on") : t("followups.auto.off")}</strong>
            {on && paused ? <span className="font-medium text-warn"> · {t("followups.auto.paused")}</span> : null}
          </span>
          <span className="block text-xs text-slate-550">{testMode ? t("followups.auto.testModeOn") : t("followups.auto.testModeOff")}</span>
          {held ? (
            <span className="block max-w-[260px] whitespace-normal break-words text-xs text-warn" data-testid={`auto-held-${channel}`}>
              {held}
            </span>
          ) : null}
        </span>
      </span>
    );
  return (
    <div className={`flex h-10 shrink-0 items-center gap-2 rounded-lg border pl-3 pr-1 text-sm ${on ? "border-ok/40 bg-ok-soft text-ok" : "border-line-strong bg-surface text-slate-600"}`} data-testid="fu-auto">
      <Zap size={15} aria-hidden="true" />
      <span className="whitespace-nowrap font-medium">
        {t(`followups.auto.${channel}`)}: <strong>{on ? t("followups.auto.on") : t("followups.auto.off")}</strong>
        {held ? (
          <span className="text-warn" title={held} data-testid={`auto-held-${channel}`}>
            {" "}· {t("followups.hold.short")}
          </span>
        ) : null}
      </span>
      <button type="button" className="fu-btn fu-btn-sm" title={why} disabled={!!why || pending} onClick={on ? onTurnOff : onTurnOn}>
        {on ? t("followups.auto.turnOff") : t("followups.auto.turnOn")}
      </button>
    </div>
  );
}

interface Facts {
  /** A warning shown first; the button then says "Turn ON anyway". */
  warning?: string;
  /** What turning it OFF later does, when that isn't the mode it has now. */
  offLater?: string;
  testMode: boolean;
  testCount: number;
  industries: number;
  cap: number;
  hours: SendingHours;
}

function TurnOnModal({ channel, facts: f, pending, error, onConfirm, onClose }: { channel: Channel; facts?: Facts; pending: boolean; error: unknown; onConfirm: () => void; onClose: () => void }) {
  const [sure, setSure] = useState(false);
  return (
    <Modal open onClose={onClose} title={t(`followups.auto.title.${channel}`)}>
      <div className="space-y-4 text-sm" data-testid="fu-auto-modal">
        <p className="text-slate-600">{t("followups.auto.body")}</p>
        {!f ? (
          error ? null : <Spinner />
        ) : (
          <>
            {f.warning ? <Warning>{f.warning}</Warning> : null}
            <Warning>{f.testMode ? t("followups.auto.testOn", { count: f.testCount }) : t("followups.auto.testOff")}</Warning>
            {f.industries ? null : <Warning>{t("followups.auto.noIndustry")}</Warning>}
            <ul className="list-disc space-y-1 pl-5 text-ink">
              {f.industries ? <li>{t("followups.auto.industries", { count: f.industries })}</li> : null}
              <li>{t("followups.auto.limits", { cap: f.cap, start: f.hours.startTime, end: f.hours.endTime, zone: f.hours.timezone })}</li>
              {f.offLater ? <li>{f.offLater}</li> : null}
            </ul>
            <label className="flex items-start gap-2 font-medium text-ink">
              <input type="checkbox" className="mt-0.5" checked={sure} onChange={(e) => setSure(e.target.checked)} />
              {t("followups.auto.confirm")}
            </label>
          </>
        )}
        {error ? <ErrorNote error={error} /> : null}
        <div className="flex justify-end gap-2">
          <button type="button" className="btn-ghost" onClick={onClose}>
            {t("common.cancel")}
          </button>
          <button type="button" className="btn-primary" disabled={!f || !sure || pending} onClick={onConfirm}>
            {f?.warning ? t("followups.auto.anyway") : t("followups.auto.turnOn")}
          </button>
        </div>
      </div>
    </Modal>
  );
}

const Warning = ({ children }: { children: ReactNode }) => (
  <p role="alert" className="flex gap-2 rounded-lg border border-warn-bright/40 bg-warn-soft px-3 py-2 text-[13px] leading-relaxed text-warn">
    <TriangleAlert size={16} className="mt-0.5 shrink-0" aria-hidden="true" /> <span>{children}</span>
  </p>
);

/** One save for both; the toast says the new state. */
function useAutoSave(save: (on: boolean) => Promise<unknown>, close: () => void) {
  const toast = useToast();
  const refresh = useRefreshFollowUps();
  return useMutation({
    mutationFn: save,
    onSuccess: (_r, on) => {
      toast.success(t(on ? "followups.auto.turnedOn" : "followups.auto.turnedOff"));
      close();
    },
    onSettled: refresh,
  });
}

export function WhatsAppAutoSwitch({ config: c, inline }: { config: InterestedLeadsConfig; inline?: boolean }) {
  const toast = useToast();
  const [asking, setAsking] = useState(false);
  const settings = useQuery({
    queryKey: [...INTERESTED_LEADS_KEY, "settings"],
    queryFn: () => api<Settings>(`${INTERESTED_LEADS_API}/settings`, { notify: false }),
    enabled: asking,
    retry: false,
  });
  const s = settings.data;
  const unfinished = !!s && !s.shadow.ready;
  const save = useAutoSave(
    (on) => api(`${INTERESTED_LEADS_API}/mode`, { method: "PUT", json: on ? { mode: "full_auto", confirmRisks: true, ...(unfinished ? { overrideShadow: true } : {}) } : { mode: "review_first" }, notify: false }),
    () => setAsking(false),
  );
  return (
    <>
      <Switch
        channel="whatsapp"
        on={c.effectiveMode === "full_auto"}
        canEdit={c.canEdit}
        blocked={c.fullAutoAvailable ? undefined : t("followups.auto.serverOff")}
        pending={save.isPending}
        testMode={c.testMode ?? true}
        paused={c.paused}
        hold={c.hold}
        inline={inline}
        onTurnOn={() => setAsking(true)}
        onTurnOff={() => save.mutate(false, { onError: (err) => toast.fromError(err) })}
      />
      {asking ? (
        <TurnOnModal
          channel="whatsapp"
          facts={
            s && {
              warning: unfinished ? t("followups.auto.shadow", { days: s.shadow.days, needDays: s.shadow.needDays, decisions: s.shadow.decisions, needDecisions: s.shadow.needDecisions }) : undefined,
              offLater: inline && (c.mode === "off" || c.mode === "shadow") ? t("followups.auto.offLater", { from: MODE_LABEL[c.mode], to: MODE_LABEL.review_first }) : undefined,
              testMode: s.testMode ?? true,
              testCount: s.testAllowlist?.length ?? 0,
              industries: c.autoIndustries ?? 0,
              cap: s.autoDailyCap ?? 20,
              hours: s,
            }
          }
          pending={save.isPending}
          error={save.error ?? settings.error}
          onConfirm={() => save.mutate(true)}
          onClose={() => {
            setAsking(false);
            save.reset();
          }}
        />
      ) : null}
    </>
  );
}

export function EmailAutoSwitch({ config: c, inline }: { config: EmailConfig; inline?: boolean }) {
  const toast = useToast();
  const [asking, setAsking] = useState(false);
  const save = useAutoSave(
    (on) => api(`${EMAIL_FOLLOWUPS_API}/auto`, { method: "PUT", json: { enabled: on, ...(on ? { confirmRisks: true } : {}) }, notify: false }),
    () => setAsking(false),
  );
  return (
    <>
      <Switch channel="email" on={c.autoEnabled} canEdit={c.canEdit} pending={save.isPending} testMode={c.testMode} hold={c.hold} inline={inline} onTurnOn={() => setAsking(true)} onTurnOff={() => save.mutate(false, { onError: (err) => toast.fromError(err) })} />
      {asking ? (
        <TurnOnModal
          channel="email"
          facts={{ testMode: c.testMode, testCount: c.testAllowlist.length, industries: c.industriesOn, cap: c.dailyCap, hours: c.sendingHours }}
          pending={save.isPending}
          error={save.error}
          onConfirm={() => save.mutate(true)}
          onClose={() => {
            setAsking(false);
            save.reset();
          }}
        />
      ) : null}
    </>
  );
}

/** Both channels side by side, for the Voicecall Contact page. A channel whose settings can't be read here is left out. */
export function AutoSwitches() {
  const whatsapp = useInterestedLeadsConfig().data;
  const email = useEmailConfig().data;
  if (!whatsapp?.effectiveMode && !email?.sendingHours) return null;
  return (
    <div className="flex flex-wrap items-center gap-x-5 gap-y-2" role="group" aria-label={t("followups.auto.group")}>
      {whatsapp?.effectiveMode ? <WhatsAppAutoSwitch config={whatsapp} inline /> : null}
      {email?.sendingHours ? <EmailAutoSwitch config={email} inline /> : null}
    </div>
  );
}

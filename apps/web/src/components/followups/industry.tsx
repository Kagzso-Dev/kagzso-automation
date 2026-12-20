// Follow-ups by industry (migration 0063), shared by the WhatsApp and the Email follow-ups pages: the industry dropdown
// (picking one loads its template), the Comments cell, the run's number count, and the drawer's Manual Check section.
// A person's choice is saved on the lead for both channels and sends nothing; the AI never changes it again.

import { CircleCheck, Headphones } from "lucide-react";
import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { t } from "../../i18n";
import { api } from "../../lib/api";
import { CALL_FOLLOWUPS_API, CALL_FOLLOWUPS_KEY, type IndustryOption } from "../../lib/callFollowups";
import { EMAIL_FOLLOWUPS_KEY, useEmailTemplates } from "../../lib/emailFollowups";
import { INTERESTED_LEADS_KEY, type Lead } from "../../lib/interestedLeads";
import { useToast } from "../toast";
import { ErrorNote } from "../ui";
import { who } from "./leads";

export type Channel = "whatsapp" | "email";
const GENERIC = "generic";

/** Every industry, and whether it has its own approved template in this channel and language (else Generic is used). */
export function useIndustryOptions(channel: Channel, language: string): { id: string; name: string; own: boolean }[] {
  const whatsapp = useQuery({
    queryKey: [...CALL_FOLLOWUPS_KEY, "industry-options", language],
    queryFn: () => api<{ items: IndustryOption[] }>(`${CALL_FOLLOWUPS_API}/industry-options?language=${encodeURIComponent(language)}`),
    enabled: channel === "whatsapp",
    retry: false,
    staleTime: 30_000,
  });
  const email = useEmailTemplates(language, channel === "email");
  return channel === "whatsapp"
    ? (whatsapp.data?.items ?? []).map((i) => ({ id: i.id, name: i.name, own: i.approved }))
    : (email.data?.items ?? []).filter((i) => i.industryId).map((i) => ({ id: i.industryId, name: i.name, own: i.state === "approved" }));
}

/** Reads every follow-ups list and dialog again, on both pages. */
export function useRefreshFollowUps() {
  const qc = useQueryClient();
  return () => {
    for (const queryKey of [INTERESTED_LEADS_KEY, CALL_FOLLOWUPS_KEY, EMAIL_FOLLOWUPS_KEY]) void qc.invalidateQueries({ queryKey });
  };
}

function useSetIndustry(lead: Lead) {
  const toast = useToast();
  const refresh = useRefreshFollowUps();
  return useMutation({
    mutationFn: (value: string) => api<Lead>(`${CALL_FOLLOWUPS_API}/leads/${lead.id}/industry`, { method: "POST", json: { industryId: value === GENERIC ? null : value }, notify: false }),
    onSuccess: (l) => toast.success(t("followups.industry.saved", { name: l.field ?? t("followups.industry.generic") })),
    onSettled: refresh,
  });
}

/** What the dropdown shows: a person's Generic, the industry, or nothing while it still has to be checked. */
const chosenOf = (l: Lead) => (l.manualCheck ? "" : (l.industryId ?? (l.industryConfirmedByEmail ? GENERIC : "")));

function Options({ channel, lead }: { channel: Channel; lead: Lead }) {
  const options = useIndustryOptions(channel, lead.language);
  return (
    <>
      <option value="" disabled>
        {t("followups.industry.choose")}
      </option>
      {options.map((o) => (
        <option key={o.id} value={o.id}>
          {o.own ? o.name : t("followups.industry.usesGeneric", { name: o.name })}
        </option>
      ))}
      {/* Deleted since: shown until another one is picked. */}
      {lead.industryId && !lead.manualCheck && !options.some((o) => o.id === lead.industryId) ? <option value={lead.industryId}>{lead.industryName ?? lead.field ?? "—"}</option> : null}
      <option value={GENERIC}>{t("followups.industry.generic")}</option>
    </>
  );
}

/** A row's industry: picking another one saves it at once, and its template is loaded. */
export function IndustrySelect({ lead, channel, editable, className = "" }: { lead: Lead; channel: Channel; editable: boolean; className?: string }) {
  const save = useSetIndustry(lead);
  const toast = useToast();
  if (!editable) return <span className="block truncate text-ink">{lead.industryName ?? lead.field ?? (lead.industryConfirmedByEmail ? t("followups.industry.generic") : "—")}</span>;
  return (
    <select
      className={`fu-field fu-field-sm w-full ${lead.manualCheck ? "!border-warn" : ""} ${className}`}
      aria-label={t("followups.industry.labelFor", { name: who(lead) })}
      value={save.isPending ? save.variables : chosenOf(lead)}
      disabled={save.isPending}
      onChange={(e) => save.mutate(e.target.value, { onError: (err) => toast.fromError(err) })}
    >
      <Options channel={channel} lead={lead} />
    </select>
  );
}

/** The AI's comment on the industry, and what the call was about. */
export function Comments({ lead, full = false }: { lead: Lead; full?: boolean }) {
  const rows = [
    [t("followups.comments.ai"), lead.aiComment],
    [t("followups.comments.call"), lead.transcriptComment],
  ].filter((r): r is [string, string] => !!r[1]);
  if (!rows.length) return <span className="text-xs text-slate-550">{full ? t("followups.comments.none") : "—"}</span>;
  return (
    <div className={`space-y-1 break-words ${full ? "text-[13px] leading-relaxed" : "text-xs leading-snug"}`} data-testid="fu-comments">
      {rows.map(([label, text], i) => (
        <p key={label} className={`${i === 0 && lead.manualCheck ? "text-warn" : "text-slate-600"} ${full ? "" : "line-clamp-3"}`} title={full ? undefined : text}>
          <span className="font-semibold">{label}</span> {text}
        </p>
      ))}
    </div>
  );
}

export function RunNumbers({ lead }: { lead: Lead }) {
  if (!lead.runTotal) return null;
  return (
    <span className="block text-slate-550" data-testid="fu-run-total">
      {t("followups.numbers", { count: lead.runTotal })}
    </span>
  );
}

/** The drawer's first section: both comments, and (while it is open) the industry to choose and save. */
export function IndustryCheck({ lead, channel, editable }: { lead: Lead; channel: Channel; editable: boolean }) {
  const save = useSetIndustry(lead);
  const saved = chosenOf(lead);
  const [picked, setPicked] = useState<string | null>(null);
  const value = picked ?? saved;
  return (
    <div className="space-y-3">
      <Comments lead={lead} full />
      {lead.manualCheck && editable ? (
        <p className="flex gap-2 text-[13px] text-slate-600">
          <Headphones size={15} className="mt-0.5 shrink-0" aria-hidden="true" /> {t("followups.industry.checkHint")}
        </p>
      ) : null}
      {editable ? (
        <div className="flex items-center gap-2">
          <select className="fu-field min-w-0 flex-1" aria-label={t("followups.industry.label")} value={value} disabled={save.isPending} onChange={(e) => setPicked(e.target.value)}>
            <Options channel={channel} lead={lead} />
          </select>
          <button type="button" className={`fu-btn ${lead.manualCheck ? "fu-btn-primary" : ""}`} disabled={!value || value === saved || save.isPending} onClick={() => save.mutate(value, { onSuccess: () => setPicked(null) })}>
            <CircleCheck size={16} aria-hidden="true" /> {t("followups.industry.save")}
          </button>
        </div>
      ) : (
        <p className="text-[13px] font-medium text-ink">{lead.industryName ?? lead.field ?? "—"}</p>
      )}
      {lead.industryConfirmedByEmail ? <p className="text-xs text-slate-550">{t("followups.industry.byPerson", { name: lead.industryConfirmedByEmail })}</p> : null}
      {save.error ? <ErrorNote error={save.error} /> : null}
    </div>
  );
}

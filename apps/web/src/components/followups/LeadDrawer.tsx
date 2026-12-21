// WhatsApp and Email follow-ups: one lead in full, in a drawer on the right: why it is here, the industry with the AI's
// and the call's comment (Manual Check: listen, choose it, save, then send), what the customer said, the call (its
// recording and transcript, admins only) and the message.

import { CalendarX, CircleCheck, Send, TriangleAlert, Undo2, X } from "lucide-react";
import type { ReactNode } from "react";
import { useQuery } from "@tanstack/react-query";
import { t } from "../../i18n";
import { api } from "../../lib/api";
import { INTERESTED_LEADS_API, INTERESTED_LEADS_KEY, useWhyNotSent, type InterestedLeadsConfig, type Lead, type TranscriptLine } from "../../lib/interestedLeads";
import { CallRecording, type RecordingStatusName } from "../CallRecording";
import { Spinner } from "../ui";
import { NotSentLine } from "./Hold";
import { IndustryCheck, RunNumbers } from "./industry";
import { canApprove, canSend, canSetIndustry, fmtWhen, metaError, senderName, stageName, who } from "./leads";
import { templateOf, type LeadActions } from "./LeadsList";
import { Avatar, InterestDetail, LangChip, Overlay, PhoneLine, StatusNotes, StatusPills } from "./parts";

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="border-t border-line-subtle px-5 py-5">
      <h3 className="mb-3 text-sm font-semibold text-ink">{title}</h3>
      {children}
    </section>
  );
}

function Transcript({ lead }: { lead: Lead }) {
  const q = useQuery({
    queryKey: [...INTERESTED_LEADS_KEY, "transcript", lead.id],
    queryFn: () => api<{ lines: TranscriptLine[] }>(`${INTERESTED_LEADS_API}/leads/${lead.id}/transcript`, { notify: false }),
    retry: false,
  });
  if (q.isLoading) return <Spinner />;
  if (!q.data?.lines.length) return <p className="text-[13px] text-slate-550">{q.error ? t("call.transcriptFailed") : t("call.noTranscript")}</p>;
  return (
    <ol className="space-y-2.5 text-[13px] leading-relaxed">
      {q.data.lines.map((line) => (
        <li key={line.index} className="grid grid-cols-[72px_1fr] gap-2">
          <span className="text-slate-550">{line.speaker === "customer" ? t("call.customer") : t("call.aiAgent")}</span>
          <span lang={lead.language} className="min-w-0 break-words text-ink">
            {line.text.replace(/^(agent|customer):\s*/i, "")}
          </span>
        </li>
      ))}
    </ol>
  );
}

export function LeadDrawer({
  lead,
  config,
  actions,
  recording,
  onClose,
  email,
}: {
  lead: Lead;
  config: InterestedLeadsConfig;
  /** What a person can do (the WhatsApp page; the Email page gives its own footer). */
  actions?: LeadActions;
  recording?: RecordingStatusName;
  onClose: () => void;
  /** The Email page: its status, what holds it back, its message and its buttons, instead of WhatsApp's. */
  email?: { status: ReactNode; reason: string | null; autoSkip: string | null; earlierNote: string | null; open: boolean; message: ReactNode; footer: ReactNode };
}) {
  // The "Not sent because" line already names the switch or the hold: not a second time below it.
  const why = useWhyNotSent({ leadId: lead.id }).data?.[email ? "email" : "whatsapp"];
  const waSkip = why?.code ? null : lead.autoSkip;
  const emailSkip = why?.code ? null : email?.autoSkip;
  const send = !email && canSend(lead, config);
  const approve = !email && canApprove(lead, config);
  const error = lead.status === "failed" || !!metaError(lead.reason);
  const rows: [string, ReactNode][] = [
    [t("lead.template"), templateOf(lead) ?? t("lead.templateLater")],
    [t("lead.sent"), !lead.sentBy ? t("lead.notYet") : lead.sentByAt ? t("lead.byAt", { name: senderName(lead.sentBy), when: fmtWhen(lead.sentByAt) }) : t("lead.by", { name: senderName(lead.sentBy) })],
    ...(lead.deletedAt ? ([[t("lead.deleted"), t("lead.byAt", { name: lead.deletedByEmail ?? t("common.anAdmin"), when: fmtWhen(lead.deletedAt) })]] as [string, ReactNode][]) : []),
  ];
  return (
    <Overlay side label={t("lead.drawer", { name: who(lead) })} onClose={onClose} className="flex h-full w-full max-w-[480px] flex-col sm:rounded-l-xl">
      <header className="flex items-start gap-3 px-5 pb-4 pt-5">
        <Avatar lead={lead} size={44} />
        <div className="min-w-0 flex-1">
          <h2 className="truncate text-lg font-semibold leading-tight text-ink">{lead.customerName ?? t("common.noName")}</h2>
          <PhoneLine lead={lead} />
          {lead.businessName ? <p className="mt-0.5 text-[13px] text-slate-600">{lead.businessName}</p> : null}
          <div className="mt-2 flex flex-wrap gap-1.5">
            <LangChip code={lead.language} />
            {email ? email.status : <StatusPills lead={lead} />}
          </div>
        </div>
        <button type="button" className="fu-icon-btn -mr-1 -mt-1" aria-label={t("common.close")} onClick={onClose}>
          <X size={18} aria-hidden="true" />
        </button>
      </header>

      <div className="scroll-thin min-h-0 flex-1 overflow-y-auto">
        <NotSentLine leadId={lead.id} channels={[email ? "email" : "whatsapp"]} className="mx-5 mb-4 !text-[13px]" />
        {email ? (
          email.reason || emailSkip || email.earlierNote ? (
            <div className="mx-5 mb-5 flex gap-2.5 rounded-lg bg-warn-soft p-3 text-[13px] leading-relaxed text-warn">
              <TriangleAlert size={16} className="mt-0.5 shrink-0" aria-hidden="true" />
              <div className="min-w-0 space-y-0.5 break-words">
                {email.reason ? <p>{email.reason}</p> : null}
                {emailSkip ? <p>{emailSkip}</p> : null}
                {email.earlierNote ? <p>{email.earlierNote}</p> : null}
              </div>
            </div>
          ) : null
        ) : lead.reason || waSkip || lead.earlierNote || lead.willSendAt || lead.addedByEmail || lead.contact.result === "skipped" ? (
          <div className={`mx-5 mb-5 flex gap-2.5 rounded-lg p-3 ${error ? "bg-crit-soft text-crit" : "bg-warn-soft text-warn"} [&_*]:!text-inherit`}>
            <TriangleAlert size={16} className="mt-0.5 shrink-0" aria-hidden="true" />
            <div className="min-w-0 break-words [&>div]:!mt-0 [&_p]:!text-[13px] [&_p]:leading-relaxed">
              <StatusNotes lead={{ ...lead, autoSkip: waSkip }} full />
            </div>
          </div>
        ) : null}

        <Section title={lead.manualCheck ? t("followups.industry.check") : t("followups.industry.label")}>
          <IndustryCheck lead={lead} channel={email ? "email" : "whatsapp"} editable={email ? email.open && config.canEdit : canSetIndustry(lead, config)} />
        </Section>

        <Section title={t("lead.interest")}>
          <InterestDetail lead={lead} canUndo={config.canEdit} />
        </Section>

        <Section title={t("lead.call")}>
          <div className="text-xs text-slate-550">
            {fmtWhen(lead.callDate)}
            {lead.stage ? <span data-testid="fu-stage"> · {stageName(lead.stage)}</span> : null}
            <RunNumbers lead={lead} />
          </div>
          {lead.callLogId ? <CallRecording logId={lead.callLogId} status={recording} /> : null}
          <div className="mt-3">{config.canEdit ? <Transcript lead={lead} /> : <p className="text-[13px] text-slate-550">{t("call.transcriptAdminsOnly")}</p>}</div>
        </Section>

        {email ? (
          <Section title={t("emailFollowups.message")}>{email.message}</Section>
        ) : (
        <Section title={t("lead.message")}>
          <dl className="grid grid-cols-[72px_1fr] gap-x-2 gap-y-1.5 text-[13px]">
            {rows.map(([label, value]) => (
              <div key={label} className="contents">
                <dt className="text-slate-550">{label}</dt>
                <dd className="min-w-0 break-words text-ink">{value}</dd>
              </div>
            ))}
          </dl>
          {send ? <p className="mt-3 text-xs text-slate-550">{t("lead.previewNote")}</p> : null}
        </Section>
        )}
      </div>

      {email || !actions ? (
        email?.footer ? <Footer>{email.footer}</Footer> : null
      ) : lead.deletedAt ? (
        config.canEdit ? (
          <Footer>
            <button type="button" className="fu-btn flex-1" disabled={actions.restoring} onClick={() => actions.restore(lead)}>
              <Undo2 size={16} aria-hidden="true" /> {t("common.restore")}
            </button>
          </Footer>
        ) : null
      ) : send || approve || (config.canEdit && lead.willSendAt) ? (
        <Footer>
          {config.canEdit && lead.willSendAt ? (
            <button type="button" className="fu-btn flex-1" onClick={() => actions.cancelAuto(lead)}>
              <CalendarX size={16} aria-hidden="true" /> {t("stages.cancel")}
            </button>
          ) : null}
          {approve ? (
            <button type="button" className="fu-btn flex-1" onClick={() => actions.approve(lead)}>
              <CircleCheck size={16} aria-hidden="true" /> {t("common.approve")}
            </button>
          ) : null}
          {send ? (
            <button type="button" className="fu-btn fu-btn-primary flex-1" onClick={() => actions.send(lead)}>
              <Send size={16} aria-hidden="true" /> {lead.status === "failed" ? t("action.retryWhatsApp") : t("action.sendWhatsApp")}
            </button>
          ) : null}
        </Footer>
      ) : null}
    </Overlay>
  );
}

const Footer = ({ children }: { children: ReactNode }) => <footer className="flex gap-2 border-t border-line bg-surface px-5 py-4 sm:rounded-bl-xl">{children}</footer>;

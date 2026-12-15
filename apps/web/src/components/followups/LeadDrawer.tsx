// WhatsApp follow-ups: one lead in full, in a drawer on the right: why it is here, what the customer said, the call (its
// recording and transcript, admins only) and the WhatsApp message.

import { CircleCheck, Send, TriangleAlert, Undo2, X } from "lucide-react";
import type { ReactNode } from "react";
import { useQuery } from "@tanstack/react-query";
import { api } from "../../lib/api";
import { INTERESTED_LEADS_API, INTERESTED_LEADS_KEY, type InterestedLeadsConfig, type Lead, type TranscriptLine } from "../../lib/interestedLeads";
import { CallRecording, type RecordingStatusName } from "../CallRecording";
import { Spinner } from "../ui";
import { canApprove, canSend, fmtWhen, metaError, who } from "./leads";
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
  if (!q.data?.lines.length) return <p className="text-[13px] text-slate-550">{q.error ? "The transcript couldn't be loaded." : "This call has no transcript."}</p>;
  return (
    <ol className="space-y-2.5 text-[13px] leading-relaxed">
      {q.data.lines.map((line) => (
        <li key={line.index} className="grid grid-cols-[72px_1fr] gap-2">
          <span className="text-slate-550">{line.speaker === "customer" ? "Customer" : "AI agent"}</span>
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
}: {
  lead: Lead;
  config: InterestedLeadsConfig;
  actions: LeadActions;
  recording?: RecordingStatusName;
  onClose: () => void;
}) {
  const send = canSend(lead, config);
  const approve = canApprove(lead, config);
  const error = lead.status === "failed" || !!metaError(lead.reason);
  const rows: [string, ReactNode][] = [
    ["Template", templateOf(lead) ?? "Chosen when you send"],
    ["Sent", lead.sentBy ? `by ${lead.sentBy}${lead.sentByAt ? `, ${fmtWhen(lead.sentByAt)}` : ""}` : "Not yet"],
    ...(lead.deletedAt ? ([["Deleted", `by ${lead.deletedByEmail ?? "an admin"}, ${fmtWhen(lead.deletedAt)}`]] as [string, ReactNode][]) : []),
  ];
  return (
    <Overlay side label={`Lead: ${who(lead)}`} onClose={onClose} className="flex h-full w-full max-w-[480px] flex-col sm:rounded-l-xl">
      <header className="flex items-start gap-3 px-5 pb-4 pt-5">
        <Avatar lead={lead} size={44} />
        <div className="min-w-0 flex-1">
          <h2 className="truncate text-lg font-semibold leading-tight text-ink">{lead.customerName ?? "No name"}</h2>
          <PhoneLine lead={lead} />
          {lead.businessName ? <p className="mt-0.5 text-[13px] text-slate-600">{lead.businessName}</p> : null}
          <div className="mt-2 flex flex-wrap gap-1.5">
            <LangChip code={lead.language} />
            <StatusPills lead={lead} />
          </div>
        </div>
        <button type="button" className="fu-icon-btn -mr-1 -mt-1" aria-label="Close" onClick={onClose}>
          <X size={18} aria-hidden="true" />
        </button>
      </header>

      <div className="scroll-thin min-h-0 flex-1 overflow-y-auto">
        {lead.reason || lead.contact.result === "skipped" ? (
          <div className={`mx-5 mb-5 flex gap-2.5 rounded-lg p-3 ${error ? "bg-crit-soft text-crit" : "bg-warn-soft text-warn"} [&_*]:!text-inherit`}>
            <TriangleAlert size={16} className="mt-0.5 shrink-0" aria-hidden="true" />
            <div className="min-w-0 break-words [&>div]:!mt-0 [&_p]:!text-[13px] [&_p]:leading-relaxed">
              <StatusNotes lead={lead} full />
            </div>
          </div>
        ) : null}

        <Section title="Interest">
          <InterestDetail lead={lead} canUndo={config.canEdit} />
        </Section>

        <Section title="Call">
          <p className="text-xs text-slate-550">{fmtWhen(lead.callDate)}</p>
          {lead.callLogId ? <CallRecording logId={lead.callLogId} status={recording} /> : null}
          <div className="mt-3">{config.canEdit ? <Transcript lead={lead} /> : <p className="text-[13px] text-slate-550">Only admins can read the transcript.</p>}</div>
        </Section>

        <Section title="WhatsApp message">
          <dl className="grid grid-cols-[72px_1fr] gap-x-2 gap-y-1.5 text-[13px]">
            {rows.map(([label, value]) => (
              <div key={label} className="contents">
                <dt className="text-slate-550">{label}</dt>
                <dd className="min-w-0 break-words text-ink">{value}</dd>
              </div>
            ))}
          </dl>
          {send ? <p className="mt-3 text-xs text-slate-550">You choose the template and see the message before it is sent.</p> : null}
        </Section>
      </div>

      {lead.deletedAt ? (
        config.canEdit ? (
          <Footer>
            <button type="button" className="fu-btn flex-1" disabled={actions.restoring} onClick={() => actions.restore(lead)}>
              <Undo2 size={16} aria-hidden="true" /> Restore
            </button>
          </Footer>
        ) : null
      ) : send || approve ? (
        <Footer>
          {approve ? (
            <button type="button" className="fu-btn flex-1" onClick={() => actions.approve(lead)}>
              <CircleCheck size={16} aria-hidden="true" /> Approve
            </button>
          ) : null}
          {send ? (
            <button type="button" className="fu-btn fu-btn-primary flex-1" onClick={() => actions.send(lead)}>
              <Send size={16} aria-hidden="true" /> {lead.status === "failed" ? "Retry WhatsApp" : "Send WhatsApp"}
            </button>
          ) : null}
        </Footer>
      ) : null}
    </Overlay>
  );
}

const Footer = ({ children }: { children: ReactNode }) => <footer className="flex gap-2 border-t border-line bg-surface px-5 py-4 sm:rounded-bl-xl">{children}</footer>;

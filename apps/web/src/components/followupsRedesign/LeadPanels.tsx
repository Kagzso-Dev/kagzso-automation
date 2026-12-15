// WhatsApp Follow-ups REDESIGN (preview): the lead drawer (right side) and the message preview (phone mockup).

import { Calendar, Check, ChevronLeft, Eye, MessageSquareText, MoreVertical, Phone, Send, TriangleAlert, Video, X } from "lucide-react";
import { useState, type ReactNode } from "react";
import { Icon } from "../icons";
import { canSend, fmtWhen, language, LANGUAGES, META_ERROR, TEMPLATES, templateById, VAR_LABEL, type Lang, type Lead, type Template, type Vars } from "./mock";
import { TemplateSelect } from "./LeadsList";
import { Avatar, ChatBubble, Chip, InterestDetail, LangChip, Overlay, PhoneLine, RecordingButton, StatusPills, type LeadActions } from "./parts";

function Section({ title, aside, children }: { title: string; aside?: ReactNode; children: ReactNode }) {
  return (
    <section className="border-t border-line-subtle px-5 py-5">
      <div className="mb-3 flex min-h-6 items-center justify-between gap-3">
        <h3 className="text-sm font-semibold text-ink">{title}</h3>
        {aside}
      </div>
      {children}
    </section>
  );
}

/** datetime-local wants local time without a zone. */
const localInput = (t: number) => new Date(t - new Date(t).getTimezoneOffset() * 60_000).toISOString().slice(0, 16);

export function LeadDrawer({ lead, actions, onSchedule, onClose }: { lead: Lead; actions: LeadActions; onSchedule: (l: Lead, at: number) => void; onClose: () => void }) {
  const [scheduling, setScheduling] = useState(false);
  const [at, setAt] = useState(() => localInput(Date.now() + 24 * 60 * 60_000));
  const template = templateById(lead.templateId);
  const sendable = canSend(lead);
  const missing = (Object.keys(VAR_LABEL) as (keyof Vars)[]).some((k) => !lead.vars[k].trim());
  const when = new Date(at).getTime();
  const inPast = !(when > Date.now());
  const error = lead.status === "failed" && lead.errorCode ? META_ERROR[lead.errorCode] : null;
  return (
    <Overlay side label={`Lead: ${lead.name}`} onClose={onClose} className="flex h-full w-full max-w-[480px] flex-col sm:rounded-l-xl">
      <header className="flex items-start gap-3 px-5 pb-4 pt-5">
        <Avatar lead={lead} size={44} />
        <div className="min-w-0 flex-1">
          <h2 className="truncate text-lg font-semibold leading-tight text-ink">{lead.name}</h2>
          <PhoneLine phone={lead.phone} name={lead.name} />
          <div className="mt-2 flex flex-wrap gap-1.5">
            <Chip>{lead.business}</Chip>
            <LangChip code={lead.language} />
            <StatusPills lead={lead} />
          </div>
        </div>
        <button type="button" className="fu-icon-btn -mr-1 -mt-1" aria-label="Close" onClick={onClose}>
          <X size={18} aria-hidden="true" />
        </button>
      </header>

      <div className="scroll-thin min-h-0 flex-1 overflow-y-auto">
        {lead.status === "needs_review" ? (
          <div className="mx-5 mb-5 flex gap-2.5 rounded-lg bg-warn-soft p-3 text-[13px] leading-relaxed text-warn">
            <TriangleAlert size={16} className="mt-0.5 shrink-0" aria-hidden="true" />
            <div>
              <p>{lead.reviewReason}</p>
              <p className="mt-1">Listen to the call first. Approving moves the lead to Leads; it sends nothing.</p>
            </div>
          </div>
        ) : null}
        {error ? (
          <div className="mx-5 mb-5 flex gap-2.5 rounded-lg bg-crit-soft p-3 text-[13px] leading-relaxed text-crit">
            <TriangleAlert size={16} className="mt-0.5 shrink-0" aria-hidden="true" />
            <p>
              <strong className="font-semibold">
                Meta error {lead.errorCode}: {error.short}.
              </strong>{" "}
              {error.detail}
            </p>
          </div>
        ) : null}

        <Section title="Interest">
          <InterestDetail lead={lead} />
        </Section>

        <Section title="Call" aside={<RecordingButton lead={lead} />}>
          <p className="mb-3 text-xs text-slate-550">{fmtWhen(lead.callAt)}</p>
          <ol className="space-y-2.5 text-[13px] leading-relaxed">
            {lead.transcript.map((line, i) => (
              <li key={i} className="grid grid-cols-[72px_1fr] gap-2">
                <span className="text-slate-550">{line.who === "agent" ? "AI agent" : "Customer"}</span>
                <span lang={lead.language} className="text-ink">
                  {line.text}
                </span>
              </li>
            ))}
          </ol>
        </Section>

        <Section
          title="Message"
          aside={
            <button type="button" className="fu-btn fu-btn-sm" onClick={() => actions.preview(lead)}>
              <Eye size={14} aria-hidden="true" /> Preview on phone
            </button>
          }
        >
          <TemplateSelect lead={lead} actions={actions} />
          <div className="mt-3 grid gap-3 sm:grid-cols-2">
            {(Object.keys(VAR_LABEL) as (keyof Vars)[]).map((k) => (
              <label key={k} className="block text-xs text-slate-550">
                {VAR_LABEL[k]} {`{{${k}}}`}
                <input
                  className="fu-field mt-1 w-full"
                  value={lead.vars[k]}
                  disabled={!sendable && lead.status !== "needs_review"}
                  aria-invalid={!lead.vars[k].trim()}
                  onChange={(e) => actions.update(lead.id, { vars: { ...lead.vars, [k]: e.target.value } })}
                />
              </label>
            ))}
          </div>
          {missing ? <p className="mt-2 text-xs text-crit">Fill in both variables before you send.</p> : null}
          {template ? (
            <div className="fu-chat mt-4 rounded-lg p-3">
              <ChatBubble template={template} vars={lead.vars} status={lead.delivery} time={lead.sentAt && lead.status === "sent" ? fmtWhen(lead.sentAt) : undefined} />
            </div>
          ) : null}
        </Section>
      </div>

      <footer className="border-t border-line bg-surface px-5 py-4 sm:rounded-bl-xl">
        {lead.status === "needs_review" ? (
          <button type="button" className="fu-btn fu-btn-primary w-full" onClick={() => actions.approve(lead)}>
            <Check size={16} aria-hidden="true" /> Approve lead
          </button>
        ) : !sendable ? (
          <p className="text-center text-[13px] text-slate-550">
            {lead.deleted
              ? "Deleted. Restore it to send a message."
              : lead.status === "opted_out"
                ? "Opted out. Nothing can be sent to this number."
                : lead.status === "sending"
                  ? "Sending…"
                  : `Sent by ${lead.sentBy}, ${lead.sentAt ? fmtWhen(lead.sentAt) : ""}`}
          </p>
        ) : scheduling ? (
          <form
            className="flex flex-wrap items-end gap-2"
            onSubmit={(e) => {
              e.preventDefault();
              onSchedule(lead, when);
              setScheduling(false);
            }}
          >
            <label className="min-w-[180px] flex-1 text-xs text-slate-550">
              Send at
              <input type="datetime-local" required autoFocus className="fu-field mt-1 w-full" min={localInput(Date.now())} value={at} onChange={(e) => setAt(e.target.value)} />
            </label>
            <button type="button" className="fu-btn" onClick={() => setScheduling(false)}>
              Cancel
            </button>
            <button type="submit" className="fu-btn fu-btn-primary" disabled={inPast || missing} title={inPast ? "Pick a time in the future" : undefined}>
              Schedule
            </button>
          </form>
        ) : (
          <div className="grid grid-cols-[auto_1fr] gap-2">
            <button type="button" className="fu-btn" disabled={missing} onClick={() => setScheduling(true)}>
              <Calendar size={16} aria-hidden="true" /> Schedule
            </button>
            {lead.status === "failed" ? (
              <button type="button" className="fu-btn fu-btn-primary" onClick={() => actions.sms(lead)}>
                <MessageSquareText size={16} aria-hidden="true" /> Send via SMS
              </button>
            ) : (
              <button type="button" className="fu-btn fu-btn-primary" disabled={missing} onClick={() => actions.send(lead)}>
                <Send size={16} aria-hidden="true" /> Send WhatsApp
              </button>
            )}
          </div>
        )}
      </footer>
    </Overlay>
  );
}

/** The message as the customer sees it. The language buttons show the same template in another language. */
export function PreviewModal({ template, vars, onClose }: { template: Template; vars: Vars; onClose: () => void }) {
  const [lang, setLang] = useState<Lang>(template.language);
  const shown = TEMPLATES.find((t) => t.family === template.family && t.language === lang) ?? template;
  return (
    <Overlay label="Message preview" onClose={onClose} className="scroll-thin max-h-full w-full max-w-[420px] overflow-y-auto rounded-xl p-5">
      <div className="mb-3 flex items-start justify-between gap-3">
        <div>
          <h2 className="text-base font-semibold text-ink">Message preview</h2>
          <p className="text-[13px] text-slate-550">
            {shown.name} in {language(lang).name}
            {shown.approval === "In review" ? ", still in review at Meta" : ""}
          </p>
        </div>
        <button type="button" className="fu-icon-btn -mr-1 -mt-1" aria-label="Close preview" onClick={onClose}>
          <X size={18} aria-hidden="true" />
        </button>
      </div>
      <div role="group" aria-label="Preview language" className="mb-4 grid grid-cols-3 gap-1.5">
        {LANGUAGES.map((l) => (
          <button
            key={l.code}
            type="button"
            lang={l.code}
            aria-pressed={l.code === lang}
            aria-label={l.name}
            data-autofocus={l.code === lang || undefined}
            className={`h-8 rounded-lg border text-[13px] font-medium ${l.code === lang ? "border-accent bg-accent-soft text-accent-ink" : "border-line text-slate-600 hover:bg-surface-muted"}`}
            onClick={() => setLang(l.code)}
          >
            {l.native}
          </button>
        ))}
      </div>

      <div className="mx-auto w-full max-w-[300px] rounded-[36px] border-[7px] border-[#1b2430] bg-[#1b2430] shadow-pop">
        <div className="overflow-hidden rounded-[29px]">
          <div className="flex items-center gap-2 bg-[#075e54] px-2.5 pb-2.5 pt-5 text-white">
            <ChevronLeft size={18} aria-hidden="true" />
            <span className="grid h-8 w-8 place-items-center rounded-full bg-white/20">
              <Icon name="whatsapp" size={16} />
            </span>
            <span className="min-w-0 flex-1 leading-tight">
              <span className="block truncate text-sm font-semibold">{vars["2"].trim() || "Kagzso"}</span>
              <span className="block text-[11px] text-white/80">Business account</span>
            </span>
            <Video size={16} aria-hidden="true" />
            <Phone size={15} aria-hidden="true" />
            <MoreVertical size={16} aria-hidden="true" />
          </div>
          <div className="fu-chat flex min-h-[320px] flex-col justify-end p-3">
            <ChatBubble template={shown} vars={vars} status="delivered" />
          </div>
        </div>
      </div>
    </Overlay>
  );
}

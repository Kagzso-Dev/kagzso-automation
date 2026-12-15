// WhatsApp Follow-ups REDESIGN (preview): the tabs that are not a list of leads to act on (Templates, Shadow decisions,
// Opt-outs). They use the same cards-to-columns rows, so one markup serves desktop and mobile.

import { Eye, Undo2 } from "lucide-react";
import type { CSSProperties, ReactNode } from "react";
import { fmtWhen, language, SHADOW_LABEL, type Lead, type ShadowDecision, type Template } from "./mock";
import { Avatar, Empty, LangChip, PhoneLine, StatusPills, type LeadActions } from "./parts";

export function TemplatesGrid({ templates, onPreview }: { templates: Template[]; onPreview: (t: Template) => void }) {
  return (
    <ul className="grid gap-4 sm:grid-cols-2 xl:grid-cols-3">
      {templates.map((t) => (
        <li key={t.id} className="flex flex-col rounded-lg border border-line bg-surface p-4 shadow-card">
          <div className="flex items-start justify-between gap-2">
            <div className="min-w-0">
              <h3 className="truncate text-sm font-semibold text-ink">{t.name}</h3>
              <p className="text-xs text-slate-550">{t.forBusiness}</p>
            </div>
            <LangChip code={t.language} />
          </div>
          <p lang={t.language} className="mt-3 line-clamp-4 text-[13px] leading-relaxed text-slate-600">
            {t.body}
          </p>
          <div className="mt-auto flex items-center justify-between pt-4">
            <span className={`rounded-full px-2 py-1 text-xs font-medium ${t.approval === "Approved" ? "bg-ok-soft text-ok" : "bg-warn-soft text-warn"}`}>{t.approval}</span>
            <button type="button" className="fu-btn fu-btn-sm" aria-label={`Preview ${t.name}`} onClick={() => onPreview(t)}>
              <Eye size={14} aria-hidden="true" /> Preview
            </button>
          </div>
        </li>
      ))}
    </ul>
  );
}

function LeadLines({ leads, actions, columns }: { leads: Lead[]; actions: LeadActions; columns: { label: string; cell: (l: Lead) => ReactNode }[] }) {
  return (
    <div role="table" className="overflow-hidden rounded-lg border border-line bg-surface shadow-card">
      <div role="row" className="hidden gap-4 border-b border-line bg-surface-sunken px-4 py-3 text-xs font-semibold text-slate-550 lg:grid lg:grid-cols-[220px_80px_repeat(var(--n),minmax(0,1fr))]" style={{ "--n": columns.length } as CSSProperties}>
        {["Contact", "Language", ...columns.map((c) => c.label)].map((h) => (
          <span key={h} role="columnheader">
            {h}
          </span>
        ))}
      </div>
      {leads.map((l) => (
        <div
          key={l.id}
          role="row"
          className="grid items-center gap-3 border-b border-l-[3px] border-line-subtle py-3 pl-[13px] pr-4 text-[13px] last:border-b-0 lg:grid-cols-[220px_80px_repeat(var(--n),minmax(0,1fr))] lg:gap-4"
          style={{ "--n": columns.length, borderLeftColor: language(l.language).color } as CSSProperties}
        >
          <div role="cell" className="flex min-w-0 items-center gap-2.5">
            <Avatar lead={l} />
            <div className="min-w-0">
              <button type="button" className="block max-w-full truncate text-left font-semibold text-ink hover:text-accent-ink hover:underline" onClick={() => actions.open(l)}>
                {l.name}
              </button>
              <PhoneLine phone={l.phone} name={l.name} />
            </div>
          </div>
          <div role="cell">
            <LangChip code={l.language} />
          </div>
          {columns.map((c) => (
            <div key={c.label} role="cell" className="min-w-0">
              {c.cell(l)}
            </div>
          ))}
        </div>
      ))}
    </div>
  );
}

const DECISION_TONE: Record<ShadowDecision, string> = { would_send: "bg-ok-soft text-ok", would_wait: "bg-accent-soft text-accent-ink", would_hold: "bg-warn-soft text-warn" };

export function ShadowList({ leads, actions }: { leads: Lead[]; actions: LeadActions }) {
  return (
    <LeadLines
      leads={leads}
      actions={actions}
      columns={[
        {
          label: "What the rules would do",
          cell: (l) => <span className={`inline-flex rounded-full px-2 py-1 text-xs font-medium ${DECISION_TONE[l.shadow.decision]}`}>{SHADOW_LABEL[l.shadow.decision]}</span>,
        },
        { label: "Why", cell: (l) => <span className="text-slate-600">{l.shadow.rule}</span> },
        { label: "What a person did", cell: (l) => <StatusPills lead={l} /> },
      ]}
    />
  );
}

export function OptOutList({ leads, actions, onRemove }: { leads: Lead[]; actions: LeadActions; onRemove: (l: Lead) => void }) {
  return (
    <LeadLines
      leads={leads}
      actions={actions}
      columns={[
        { label: "How they opted out", cell: (l) => <span className="text-slate-600">{l.optedOut?.how}</span> },
        { label: "When", cell: (l) => <span className="text-slate-600">{l.optedOut ? fmtWhen(l.optedOut.at) : null}</span> },
        {
          label: "Action",
          cell: (l) => (
            <button type="button" className="fu-btn fu-btn-sm" aria-label={`Remove ${l.name} from opt-outs`} onClick={() => onRemove(l)}>
              <Undo2 size={14} aria-hidden="true" /> Remove
            </button>
          ),
        },
      ]}
    />
  );
}

export function AutoSentEmpty({ onShowShadow }: { onShowShadow: () => void }) {
  return (
    <Empty
      kind="done"
      title="Nothing has been sent automatically"
      action={
        <button type="button" className="fu-btn" onClick={onShowShadow}>
          See shadow decisions
        </button>
      }
    >
      Every message so far was sent by a person. Messages the rules send on their own will be listed here.
    </Empty>
  );
}

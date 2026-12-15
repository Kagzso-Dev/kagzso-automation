// WhatsApp Follow-ups REDESIGN (preview): the leads as a table (desktop) or cards (below 1024px), and the loading look.

import { Ban, Eye, MessageSquareText, RotateCcw, Send, Trash2, Undo2 } from "lucide-react";
import { useCallback, useEffect, useRef, useState, type CSSProperties, type MouseEvent } from "react";
import { Skeleton } from "../ui";
import { canSend, fmtDay, fmtTime, fmtWhen, language, templatesFor, type Lead } from "./mock";
import { Avatar, Chip, InterestCell, LangChip, PhoneLine, RecordingButton, RowMenu, StatusPills, type LeadActions } from "./parts";

interface ListProps {
  leads: Lead[];
  actions: LeadActions;
  selected: Set<string>;
  onSelect: (ids: string[], on: boolean) => void;
}

const langStyle = (l: Lead) => ({ "--lang": language(l.language).color }) as CSSProperties;

/** A click on the row itself opens the drawer; its buttons, fields and anything they open do not. */
const opensRow = (e: MouseEvent<HTMLElement>) =>
  e.currentTarget.contains(e.target as Node) && !(e.target as HTMLElement).closest("button, a, input, select, label") && !window.getSelection()?.toString();

export function TemplateSelect({ lead, actions, small = false }: { lead: Lead; actions: LeadActions; small?: boolean }) {
  const locked = !canSend(lead) && lead.status !== "needs_review";
  return (
    <select
      className={`fu-field w-full ${small ? "fu-field-sm" : ""}`}
      aria-label={`Template for ${lead.name}`}
      title={locked ? "The template can't be changed now" : undefined}
      value={lead.templateId}
      disabled={locked}
      onChange={(e) => actions.update(lead.id, { templateId: e.target.value })}
    >
      {templatesFor(lead.language).map((t) => (
        <option key={t.id} value={t.id}>
          {t.name}
        </option>
      ))}
    </select>
  );
}

export function RowActions({ lead, actions }: { lead: Lead; actions: LeadActions }) {
  if (lead.deleted)
    return (
      <button type="button" className="fu-btn fu-btn-sm" onClick={() => actions.restore(lead)}>
        <Undo2 size={14} aria-hidden="true" /> Restore
      </button>
    );
  const sendable = canSend(lead);
  return (
    <div className="flex items-center justify-end gap-1">
      {lead.status === "needs_review" ? (
        <button type="button" className="fu-btn fu-btn-sm flex-1" onClick={() => actions.open(lead)}>
          <Eye size={14} aria-hidden="true" /> Review
        </button>
      ) : lead.status === "failed" ? (
        <button type="button" className="fu-btn fu-btn-sm flex-1" onClick={() => actions.sms(lead)}>
          <MessageSquareText size={14} aria-hidden="true" /> Send SMS
        </button>
      ) : lead.status === "sent" || lead.status === "opted_out" ? (
        <button type="button" className="fu-btn fu-btn-sm flex-1" onClick={() => actions.open(lead)}>
          <Eye size={14} aria-hidden="true" /> View
        </button>
      ) : (
        <button type="button" className="fu-btn fu-btn-sm fu-btn-primary flex-1" disabled={!sendable} onClick={() => actions.send(lead)}>
          <Send size={13} aria-hidden="true" /> Send WhatsApp
        </button>
      )}
      <RowMenu
        label={`More actions for ${lead.name}`}
        items={[
          { label: "Preview message", icon: <Eye size={15} aria-hidden="true" />, onSelect: () => actions.preview(lead) },
          { label: "Retry", icon: <RotateCcw size={15} aria-hidden="true" />, onSelect: () => actions.send(lead), disabled: lead.status !== "failed" },
          { label: "Send via SMS", icon: <MessageSquareText size={15} aria-hidden="true" />, onSelect: () => actions.sms(lead), disabled: !sendable },
          { label: "Mark opt-out", icon: <Ban size={15} aria-hidden="true" />, onSelect: () => actions.optOut(lead), disabled: lead.status === "opted_out" || lead.status === "sending" },
          { label: "Delete", icon: <Trash2 size={15} aria-hidden="true" />, onSelect: () => actions.remove(lead), danger: true, disabled: lead.status === "sending" },
        ]}
      />
    </div>
  );
}

function SentBy({ lead }: { lead: Lead }) {
  const [who, at] = lead.deleted ? [lead.deleted.by, lead.deleted.at] : [lead.sentBy, lead.sentAt];
  if (!who || !at) return <span className="text-slate-500">Not sent</span>;
  return (
    <>
      <span className="block truncate text-ink" title={who}>
        {who}
      </span>
      <span className="text-slate-550">{fmtWhen(at)}</span>
    </>
  );
}

const COLUMNS: { label: string; width?: number }[] = [
  { label: "Contact", width: 180 },
  { label: "Business", width: 102 },
  { label: "Language", width: 76 },
  { label: "Call", width: 86 },
  { label: "Interest" },
  { label: "Template", width: 126 },
  { label: "Status", width: 150 },
  { label: "Sent by", width: 144 },
];
const TH = "sticky top-0 z-10 border-b border-line bg-surface-sunken px-2.5 py-3 text-left text-xs font-semibold text-slate-550";

export function LeadsTable({ leads, actions, selected, onSelect }: ListProps) {
  const all = leads.length > 0 && leads.every((l) => selected.has(l.id));
  const some = leads.some((l) => selected.has(l.id));
  const deleted = leads.some((l) => l.deleted);
  // Only when the table is wider than its box does the pinned Actions column get its edge shadow.
  const [scrollable, setScrollable] = useState(false);
  const observer = useRef<ResizeObserver | null>(null);
  const box = useCallback((el: HTMLDivElement | null) => {
    observer.current?.disconnect();
    if (!el || typeof ResizeObserver === "undefined") return;
    observer.current = new ResizeObserver(() => setScrollable(el.scrollWidth > el.clientWidth + 1));
    observer.current.observe(el);
  }, []);
  return (
    <div ref={box} role="region" aria-label="Leads table" tabIndex={0} className={`scroll-thin relative max-h-[72vh] overflow-auto rounded-lg border border-line bg-surface shadow-card ${scrollable ? "fu-scrollable" : ""}`}>
      <table className="w-full min-w-[1270px] table-fixed border-separate border-spacing-0 text-[13px]">
        <colgroup>
          <col style={{ width: 44 }} />
          {COLUMNS.map((c) => (
            <col key={c.label} style={c.width ? { width: c.width } : undefined} />
          ))}
          <col style={{ width: 196 }} />
        </colgroup>
        <thead>
          <tr>
            <th className={`${TH} !pl-4`}>
              <input
                type="checkbox"
                className="block h-4 w-4"
                aria-label="Select every lead on this page"
                checked={all}
                ref={(el) => {
                  if (el) el.indeterminate = some && !all;
                }}
                onChange={(e) => onSelect(leads.map((l) => l.id), e.target.checked)}
              />
            </th>
            {COLUMNS.map((c) => (
              <th key={c.label} scope="col" className={TH}>
                {deleted && c.label === "Sent by" ? "Deleted by" : c.label}
              </th>
            ))}
            <th scope="col" className={`${TH} fu-stick !z-20`}>
              Actions
            </th>
          </tr>
        </thead>
        <tbody>
          {leads.map((l) => (
            <tr
              key={l.id}
              className="fu-row cursor-pointer [&:not(:last-child)>td]:border-b [&>td]:border-line-subtle [&>td]:px-2.5 [&>td]:py-3 [&>td]:align-middle"
              style={langStyle(l)}
              data-selected={selected.has(l.id) || undefined}
              data-testid="fu-row"
              onClick={(e) => {
                if (opensRow(e)) actions.open(l);
              }}
            >
              <td className="!pl-4">
                <input type="checkbox" className="block h-4 w-4" aria-label={`Select ${l.name}`} checked={selected.has(l.id)} onChange={(e) => onSelect([l.id], e.target.checked)} />
              </td>
              <td>
                <div className="flex items-center gap-2.5">
                  <Avatar lead={l} size={32} />
                  <div className="min-w-0">
                    <button type="button" className="block max-w-full truncate text-left font-semibold text-ink hover:text-accent-ink hover:underline" onClick={() => actions.open(l)}>
                      {l.name}
                    </button>
                    <PhoneLine phone={l.phone} name={l.name} />
                  </div>
                </div>
              </td>
              <td>
                <Chip>{l.business}</Chip>
              </td>
              <td>
                <LangChip code={l.language} />
              </td>
              <td className="text-xs">
                <span className="block whitespace-nowrap text-ink">{fmtDay(l.callAt)}</span>
                <span className="mb-1 block whitespace-nowrap text-slate-550">{fmtTime(l.callAt)}</span>
                <RecordingButton lead={l} />
              </td>
              <td>
                <InterestCell lead={l} />
              </td>
              <td>
                <TemplateSelect lead={l} actions={actions} small />
              </td>
              <td>
                <StatusPills lead={l} />
              </td>
              <td className="text-xs">
                <SentBy lead={l} />
              </td>
              <td className="fu-stick">
                <RowActions lead={l} actions={actions} />
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export function LeadCards({ leads, actions, selected, onSelect }: ListProps) {
  return (
    <ul className="grid gap-3 md:grid-cols-2">
      {leads.map((l) => (
        <li
          key={l.id}
          data-testid="fu-row"
          className="flex cursor-pointer flex-col gap-3 rounded-lg border border-l-[3px] border-line bg-surface p-4 shadow-card"
          style={{ borderLeftColor: language(l.language).color }}
          onClick={(e) => {
            if (opensRow(e)) actions.open(l);
          }}
        >
          <div className="flex items-start gap-3">
            <Avatar lead={l} size={40} />
            <div className="min-w-0 flex-1">
              <button type="button" className="block max-w-full truncate text-left text-[15px] font-semibold text-ink" onClick={() => actions.open(l)}>
                {l.name}
              </button>
              <PhoneLine phone={l.phone} name={l.name} />
            </div>
            <label className="-m-2 p-2">
              <input type="checkbox" className="block h-5 w-5" aria-label={`Select ${l.name}`} checked={selected.has(l.id)} onChange={(e) => onSelect([l.id], e.target.checked)} />
            </label>
          </div>
          <div className="flex flex-wrap items-center gap-2 text-xs text-slate-550">
            <Chip>{l.business}</Chip>
            <LangChip code={l.language} />
            <span>{fmtWhen(l.callAt)}</span>
            <RecordingButton lead={l} />
          </div>
          <InterestCell lead={l} />
          <StatusPills lead={l} />
          {l.sentBy || l.deleted ? (
            <div className="text-xs">
              <SentBy lead={l} />
            </div>
          ) : null}
          <div className="mt-auto grid grid-cols-[minmax(0,1fr)_auto] items-center gap-2 border-t border-line-subtle pt-3">
            <TemplateSelect lead={l} actions={actions} small />
            <RowActions lead={l} actions={actions} />
          </div>
        </li>
      ))}
    </ul>
  );
}

/** True from 1024px up (and where the browser can't tell, e.g. in tests). */
export function useDesktop(): boolean {
  const query = "(min-width: 1024px)";
  const read = () => (typeof window.matchMedia === "function" ? window.matchMedia(query).matches : true);
  const [desktop, setDesktop] = useState(read);
  useEffect(() => {
    if (typeof window.matchMedia !== "function") return;
    const m = window.matchMedia(query);
    const on = () => setDesktop(m.matches);
    m.addEventListener("change", on);
    return () => m.removeEventListener("change", on);
  }, []);
  return desktop;
}

export function ListSkeleton({ desktop }: { desktop: boolean }) {
  return (
    <div role="status" aria-label="Loading leads" className={desktop ? "overflow-hidden rounded-lg border border-line bg-surface shadow-card" : "grid gap-3 md:grid-cols-2"}>
      {desktop ? <div className="h-[41px] border-b border-line bg-surface-sunken" /> : null}
      {Array.from({ length: desktop ? 6 : 4 }, (_, i) =>
        desktop ? (
          <div key={i} className="flex h-[76px] items-center gap-6 border-b border-line-subtle px-4 last:border-0">
            <Skeleton className="h-9 w-9 shrink-0 !rounded-full" />
            <Skeleton className="h-4 w-32" />
            <Skeleton className="h-6 w-20 !rounded-full" />
            <Skeleton className="h-4 flex-1" />
            <Skeleton className="h-6 w-28 !rounded-full" />
            <Skeleton className="h-8 w-32" />
          </div>
        ) : (
          <div key={i} className="space-y-4 rounded-lg border border-line bg-surface p-4 shadow-card">
            <div className="flex items-center gap-3">
              <Skeleton className="h-10 w-10 !rounded-full" />
              <Skeleton className="h-4 w-32" />
            </div>
            <Skeleton className="h-4 w-full" />
            <Skeleton className="h-4 w-2/3" />
            <Skeleton className="h-8 w-full" />
          </div>
        ),
      )}
    </div>
  );
}

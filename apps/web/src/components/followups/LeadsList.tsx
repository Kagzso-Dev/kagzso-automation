// WhatsApp follow-ups: the leads as a table (desktop) or cards (below 1024px), and the loading look.

import { Ban, CalendarX, CircleCheck, Eye, Headphones, Mic, RotateCcw, Send, Trash2, Undo2, UserX, X } from "lucide-react";
import { useCallback, useEffect, useRef, useState, type CSSProperties, type MouseEvent } from "react";
import { t, uiLanguage } from "../../i18n";
import { BULK_SEND_MAX } from "../../lib/callFollowups";
import type { InterestedLeadsConfig, Lead } from "../../lib/interestedLeads";
import type { useRestoredRows } from "../restoredRows";
import { Skeleton } from "../ui";
import { withDefault } from "./DefaultMessage";
import { Comments, IndustrySelect, RunNumbers } from "./industry";
import { canApprove, canDismiss, canSend, canSetIndustry, fmtDay, fmtTime, fmtWhen, language, needsIndustry, senderName, stageName, who } from "./leads";
import { Avatar, InterestCell, LangChip, PhoneLine, RowMenu, StatusNotes, StatusPills, type MenuItem } from "./parts";

/** What a person can do with a lead (LeadsTab opens the dialogs, which call the API). */
export interface LeadActions {
  open: (l: Lead) => void;
  send: (l: Lead) => void;
  approve: (l: Lead) => void;
  flag: (l: Lead, kind: "opt-out" | "wrong-lead") => void;
  unlist: (l: Lead) => void;
  dismiss: (l: Lead) => void;
  remove: (l: Lead) => void;
  restore: (l: Lead) => void;
  restoring: boolean;
  cancelSchedule: (l: Lead) => void;
  /** Full auto has it waiting: it is not sent, and stays for a person. */
  cancelAuto: (l: Lead) => void;
}

interface ListProps {
  leads: Lead[];
  config: InterestedLeadsConfig;
  actions: LeadActions;
  /** Call log ids with a saved recording (admins). */
  recorded: Set<string>;
  /** null: no checkboxes (editors, the Deleted tab). */
  selection: { has: (id: string) => boolean; full: boolean; set: (leads: Lead[], on: boolean) => void } | null;
  /** The mark on a lead just restored (restoredRows.ts). */
  restored: ReturnType<typeof useRestoredRows>["row"];
}

export const langStyle = (l: Lead) => ({ "--lang": language(l.language).color }) as CSSProperties;

/** A click on the row itself opens the drawer; its buttons, fields and anything they open do not. */
export const opensRow = (e: MouseEvent<HTMLElement>) =>
  e.currentTarget.contains(e.target as Node) && !(e.target as HTMLElement).closest("button, a, input, select, label, summary") && !window.getSelection()?.toString();

export function RowActions({ lead: l, config: c, actions }: { lead: Lead; config: InterestedLeadsConfig; actions: LeadActions }) {
  if (l.deletedAt)
    return c.canEdit ? (
      <button type="button" className="fu-btn fu-btn-sm" disabled={actions.restoring} onClick={() => actions.restore(l)}>
        <Undo2 size={14} aria-hidden="true" /> {t("common.restore")}
      </button>
    ) : null;
  const send = canSend(l, c);
  const approve = canApprove(l, c);
  const check = c.canEdit && needsIndustry(l);
  const items: (MenuItem | false | undefined)[] = [
    c.canEdit && l.status === "scheduled" && { label: t("followups.bulk.cancel"), icon: <CalendarX size={15} aria-hidden="true" />, onSelect: () => actions.cancelSchedule(l) },
    c.canEdit && !!l.willSendAt && { label: t("stages.cancel"), icon: <CalendarX size={15} aria-hidden="true" />, onSelect: () => actions.cancelAuto(l) },
    c.canFlag && !l.suppressed && { label: t("action.addOptOut"), icon: <Ban size={15} aria-hidden="true" />, onSelect: () => actions.flag(l, "opt-out") },
    c.canEdit && !!l.suppressed && { label: t("action.removeOptOut"), icon: <RotateCcw size={15} aria-hidden="true" />, onSelect: () => actions.unlist(l) },
    c.canFlag && !l.wrongLead && { label: t("action.wrongLead"), icon: <UserX size={15} aria-hidden="true" />, onSelect: () => actions.flag(l, "wrong-lead") },
    canDismiss(l, c) && { label: t("common.dismiss"), icon: <X size={15} aria-hidden="true" />, onSelect: () => actions.dismiss(l) },
    c.canEdit && { label: t("common.delete"), icon: <Trash2 size={15} aria-hidden="true" />, onSelect: () => actions.remove(l), danger: true },
  ];
  return (
    <div className="flex items-center justify-end gap-1">
      {/* Both at once (a lead to approve): one above the other in the table, side by side on a card. */}
      <div className="fu-actions flex min-w-0 flex-col gap-1 max-lg:flex-row-reverse">
        {check ? (
          <button type="button" className="fu-btn fu-btn-sm fu-btn-primary" title={t("followups.manualCheckHint")} aria-label={`${t("followups.manualCheck")}: ${who(l)}`} onClick={() => actions.open(l)}>
            <Headphones size={13} aria-hidden="true" /> {t("followups.manualCheck")}
          </button>
        ) : null}
        {send ? (
          <button type="button" className="fu-btn fu-btn-sm fu-btn-primary" onClick={() => actions.send(l)}>
            {l.status === "failed" ? <RotateCcw size={13} aria-hidden="true" /> : <Send size={13} aria-hidden="true" />} {l.status === "failed" ? t("action.retryWhatsApp") : t("action.sendWhatsApp")}
          </button>
        ) : null}
        {approve ? (
          <button type="button" className="fu-btn fu-btn-sm" title={t("action.approveHint")} onClick={() => actions.approve(l)}>
            <CircleCheck size={14} aria-hidden="true" /> {t("common.approve")}
          </button>
        ) : null}
        {!send && !approve && !check ? (
          <button type="button" className="fu-btn fu-btn-sm" aria-label={t("action.viewLead", { name: who(l) })} onClick={() => actions.open(l)}>
            <Eye size={14} aria-hidden="true" /> {t("action.view")}
          </button>
        ) : null}
      </div>
      <RowMenu label={t("action.more", { name: who(l) })} items={items.filter((i): i is MenuItem => !!i)} />
    </div>
  );
}

function SentBy({ lead: l }: { lead: Lead }) {
  const [name, at] = l.deletedAt ? [l.deletedByEmail ?? t("common.anAdmin"), l.deletedAt] : [l.sentBy && senderName(l.sentBy), l.sentByAt];
  if (!name) return <span className="text-slate-500">{t("leads.notSent")}</span>;
  return (
    <div data-testid={l.deletedAt ? "il-deleted-by" : undefined}>
      <span className="block truncate text-ink" title={name}>
        {name}
      </span>
      {at ? <span className="text-slate-550">{fmtWhen(at)}</span> : null}
    </div>
  );
}

export function Recorded({ lead, recorded }: { lead: Lead; recorded: Set<string> }) {
  if (!lead.callLogId || !recorded.has(lead.callLogId)) return null;
  return (
    <span className="inline-flex items-center gap-1 text-xs text-accent-ink" title={t("call.listenHint")}>
      <Mic size={12} className="shrink-0" aria-hidden="true" /> {t("call.recorded")}
    </span>
  );
}

/** The stage the call ended in (0067; nothing on an older API). */
const CallStage = ({ lead }: { lead: Lead }) =>
  lead.stage ? (
    <span className="block font-medium text-slate-600" title={t("stages.label")} data-testid="fu-stage">
      {stageName(lead.stage)}
    </span>
  ) : null;

const COLUMNS = [
  { key: "contact", width: 186 },
  { key: "business", width: 84 },
  { key: "language", width: 76 },
  { key: "call", width: 92 },
  { key: "interest", width: undefined },
  { key: "industry", width: 150 },
  { key: "comments", width: 184 },
  { key: "status", width: 142 },
  { key: "sentBy", width: 108 },
] as const;
/** Columns whose words are longer than the English ones; the Interest column gives up the room. */
const WIDER: Record<string, number> = { call: 104, sentBy: 142, language: 72 };
export const TH = "sticky top-0 z-10 border-b border-line bg-surface-sunken px-2.5 py-3 text-left text-xs font-semibold text-slate-550";

/** A wide table: whether it scrolls sideways (then the Actions column gets its shadow). */
export function useScrollable() {
  const [scrollable, setScrollable] = useState(false);
  const observer = useRef<ResizeObserver | null>(null);
  const box = useCallback((el: HTMLDivElement | null) => {
    observer.current?.disconnect();
    if (!el || typeof ResizeObserver === "undefined") return;
    observer.current = new ResizeObserver(() => setScrollable(el.scrollWidth > el.clientWidth + 1));
    observer.current.observe(el);
  }, []);
  return { box, scrollable };
}

export function LeadsTable({ leads, config, actions, recorded, selection, restored }: ListProps) {
  const all = !!selection && leads.every((l) => selection.has(l.id));
  const some = !!selection && leads.some((l) => selection.has(l.id));
  const deleted = leads.some((l) => l.deletedAt);
  const english = uiLanguage() === "en";
  // Only when the table is wider than its box does the pinned Actions column get its edge shadow.
  const { box, scrollable } = useScrollable();
  return (
    <div ref={box} role="region" aria-label={t("leads.table")} tabIndex={0} className={`scroll-thin relative max-h-[72vh] overflow-auto rounded-lg border border-line bg-surface shadow-card ${scrollable ? "fu-scrollable" : ""}`}>
      <table className="w-full min-w-[1398px] table-fixed border-separate border-spacing-0 text-[13px]">
        <colgroup>
          {selection ? <col style={{ width: 44 }} /> : null}
          {COLUMNS.map((c) => (
            <col key={c.key} style={c.width ? { width: (!english && WIDER[c.key]) || c.width } : undefined} />
          ))}
          <col style={{ width: deleted ? (english ? 124 : 168) : 192 }} />
        </colgroup>
        <thead>
          <tr>
            {selection ? (
              <th className={`${TH} !pl-4`}>
                <input
                  type="checkbox"
                  className="block h-4 w-4"
                  aria-label={t("leads.selectAll")}
                  checked={all}
                  disabled={!all && selection.full}
                  ref={(el) => {
                    if (el) el.indeterminate = some && !all;
                  }}
                  onChange={(e) => selection.set(leads, e.target.checked)}
                />
              </th>
            ) : null}
            {COLUMNS.map((c, i) => (
              <th key={c.key} scope="col" className={`${TH} ${!selection && i === 0 ? "!pl-4" : ""}`}>
                {c.key === "industry" || c.key === "comments" ? t(`followups.${c.key}.column`) : t(`leads.column.${deleted && c.key === "sentBy" ? "deletedBy" : c.key}`)}
              </th>
            ))}
            <th scope="col" className={`${TH} fu-stick !z-20`}>
              {t("leads.column.actions")}
            </th>
          </tr>
        </thead>
        <tbody>
          {leads.map((l) => (
            <tr
              key={l.id}
              className="fu-row cursor-pointer [&:not(:last-child)>td]:border-b [&>td]:border-line-subtle [&>td]:px-2.5 [&>td]:py-3 [&>td]:align-middle [&>td:first-child]:pl-4"
              style={langStyle(l)}
              data-selected={selection?.has(l.id) || undefined}
              data-testid="il-lead-row"
              {...restored(l.id)}
              onClick={(e) => {
                if (opensRow(e)) actions.open(l);
              }}
            >
              {selection ? (
                <td>
                  <SelectBox lead={l} selection={selection} />
                </td>
              ) : null}
              <td>
                <div className="flex items-center gap-2.5">
                  <Avatar lead={l} size={32} />
                  <div className="min-w-0">
                    <button type="button" className="block max-w-full truncate text-left font-semibold text-ink hover:text-accent-ink hover:underline" onClick={() => actions.open(l)}>
                      {l.customerName ?? t("common.noName")}
                    </button>
                    <PhoneLine lead={l} />
                  </div>
                </div>
              </td>
              <td>
                <span className="line-clamp-3 break-words text-ink">{l.businessName ?? "—"}</span>
              </td>
              <td>
                <LangChip code={l.language} />
              </td>
              <td className="text-xs">
                <span className="block whitespace-nowrap text-ink">{fmtDay(l.callDate)}</span>
                <span className="block whitespace-nowrap text-slate-550">{fmtTime(l.callDate)}</span>
                <CallStage lead={l} />
                <RunNumbers lead={l} />
                <Recorded lead={l} recorded={recorded} />
              </td>
              <td>
                <InterestCell lead={l} canUndo={config.canEdit} />
              </td>
              <td>
                <IndustrySelect lead={l} channel="whatsapp" editable={canSetIndustry(l, config)} />
                <span className="mt-1 line-clamp-2 break-words text-xs text-slate-550" title={templateOf(l) ?? undefined}>
                  {templateOf(l) ?? "—"}
                </span>
              </td>
              <td>
                <Comments lead={l} />
              </td>
              <td>
                <StatusPills lead={l} />
                <StatusNotes lead={l} />
              </td>
              <td className="text-xs">
                <SentBy lead={l} />
              </td>
              <td className="fu-stick">
                <RowActions lead={l} config={config} actions={actions} />
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export const templateOf = (l: Lead) => withDefault(l.copyName ?? l.templateName, l.defaultUsed);

export function SelectBox({ lead: l, selection, big = false }: { lead: Lead; selection: NonNullable<ListProps["selection"]>; big?: boolean }) {
  const on = selection.has(l.id);
  return (
    <input
      type="checkbox"
      className={`block ${big ? "h-5 w-5" : "h-4 w-4"}`}
      aria-label={t("leads.select", { name: who(l) })}
      title={!on && selection.full ? t("leads.atMost", { max: BULK_SEND_MAX }) : undefined}
      checked={on}
      disabled={!on && selection.full}
      onChange={(e) => selection.set([l], e.target.checked)}
    />
  );
}

export function LeadCards({ leads, config, actions, recorded, selection, restored }: ListProps) {
  return (
    <ul className="grid gap-3 md:grid-cols-2">
      {leads.map((l) => (
        <li
          key={l.id}
          data-testid="il-lead-row"
          className="flex min-w-0 cursor-pointer flex-col gap-3 rounded-lg border border-l-[3px] border-line bg-surface p-4 shadow-card"
          style={{ borderLeftColor: language(l.language).color }}
          {...restored(l.id)}
          onClick={(e) => {
            if (opensRow(e)) actions.open(l);
          }}
        >
          <div className="flex items-start gap-3">
            <Avatar lead={l} size={40} />
            <div className="min-w-0 flex-1">
              <button type="button" className="block max-w-full truncate text-left text-[15px] font-semibold text-ink" onClick={() => actions.open(l)}>
                {l.customerName ?? t("common.noName")}
              </button>
              <PhoneLine lead={l} />
            </div>
            {selection ? (
              <label className="-m-2 p-2">
                <SelectBox lead={l} selection={selection} big />
              </label>
            ) : null}
          </div>
          <div className="flex flex-wrap items-center gap-2 text-xs text-slate-550">
            <LangChip code={l.language} />
            {l.businessName ? <span className="text-ink">{l.businessName}</span> : null}
            <span>{fmtWhen(l.callDate)}</span>
            <CallStage lead={l} />
            <RunNumbers lead={l} />
            <Recorded lead={l} recorded={recorded} />
          </div>
          <InterestCell lead={l} canUndo={config.canEdit} />
          <div>
            <StatusPills lead={l} />
            <StatusNotes lead={l} />
          </div>
          <IndustrySelect lead={l} channel="whatsapp" editable={canSetIndustry(l, config)} />
          <Comments lead={l} />
          {templateOf(l) ? <p className="text-xs text-slate-550">{t("leads.template", { name: templateOf(l)! })}</p> : null}
          {l.sentBy || l.deletedAt ? (
            <div className="text-xs">
              <SentBy lead={l} />
            </div>
          ) : null}
          <div className="mt-auto border-t border-line-subtle pt-3">
            <RowActions lead={l} config={config} actions={actions} />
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
    <div role="status" aria-label={t("leads.loading")} className={desktop ? "overflow-hidden rounded-lg border border-line bg-surface shadow-card" : "grid gap-3 md:grid-cols-2"}>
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

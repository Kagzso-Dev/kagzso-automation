// Email follow-ups → Leads, Manual Check and All: the list, "Send selected" / "Schedule selected", and the drawer (shared
// with WhatsApp follow-ups). One email's preview, address and send are in EmailSendModal.

import { CalendarClock, CalendarX, Check, Eye, Headphones, Loader2, Send, TriangleAlert, X, type LucideIcon } from "lucide-react";
import { useEffect, useState } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { t } from "../../i18n";
import { api } from "../../lib/api";
import { BULK_SEND_MAX, type BulkSendResult } from "../../lib/callFollowups";
import { EMAIL_FOLLOWUPS_API, EMAIL_FOLLOWUPS_KEY, EMAIL_OPEN, fetchEmails, type EmailItem, type EmailState, type EmailStatus, type EmailTab as EmailList } from "../../lib/emailFollowups";
import type { InterestedLeadsConfig, Lead } from "../../lib/interestedLeads";
import { useRecordingStatuses } from "../CallRecording";
import { useConfirm } from "../confirm";
import { ListSearch, useSearchTerm } from "../ListSearch";
import { useToast } from "../toast";
import { ErrorNote } from "../ui";
import { BulkSendModal, type BulkRow } from "./BulkSend";
import { withDefault } from "./DefaultMessage";
import { earlierNoteText, ReceivedBadge } from "./EarlierMessages";
import { EmailSendModal } from "./EmailSendModal";
import { Comments, IndustrySelect, RunNumbers, useRefreshFollowUps } from "./industry";
import { LeadDrawer } from "./LeadDrawer";
import { autoSkipText, fmtDay, fmtTime, fmtWhen, language as languageInfo, who } from "./leads";
import { langStyle, ListSkeleton, opensRow, Recorded, SelectBox, TH, useDesktop, useScrollable } from "./LeadsList";
import { Pagination } from "./LeadsTab";
import { Avatar, Empty, LangChip, PhoneLine, PILL, RowMenu, TONE, type MenuItem } from "./parts";

/* ================================================================== one email's state, in words */

const isOpen = (e: EmailState) => EMAIL_OPEN.includes(e.status);
const LOOK: Record<EmailStatus, { tone: string; icon: LucideIcon }> = {
  new: { tone: TONE.accent, icon: Check },
  manual_check: { tone: TONE.warn, icon: Headphones },
  scheduled: { tone: TONE.accent, icon: CalendarClock },
  sending: { tone: TONE.accent, icon: Loader2 },
  sent: { tone: TONE.ok, icon: Check },
  failed: { tone: TONE.crit, icon: TriangleAlert },
  dismissed: { tone: TONE.grey, icon: X },
};
function statusText(e: EmailState): string {
  if (e.status === "new") return t("status.newLead");
  if (e.status === "manual_check") return t("followups.manualCheck");
  if (e.status === "sent") return e.sentVia === "auto" ? t("status.sentAutomatically") : t("status.sentManually");
  return t(`status.${e.status}`);
}
/** What happened after it was sent. */
function resultText(e: EmailState): string | null {
  if (e.status !== "sent") return null;
  if (e.result === "delivered") return t("result.delivered");
  return e.result === "opened" || e.result === "clicked" || e.result === "bounced" || e.result === "complained" ? t(`emailFollowups.${e.result}`) : null;
}
const noteOf = (e: EmailState) =>
  e.status === "scheduled" && e.scheduledAt ? t("followups.scheduledFor", { when: fmtWhen(e.scheduledAt), name: e.scheduledByEmail ?? t("common.anAdmin") }) : e.reason;
const skipOf = (e: EmailState) => (e.autoSkip ? autoSkipText("email", e.autoSkip) : null);
const templateText = (e: EmailState) => (e.defaultUsed ? withDefault(e.templateName, e.defaultUsed)! : !e.templateName ? "—" : e.generic ? t("emailFollowups.preview.generic", { name: e.templateName }) : e.templateName);
const sender = (e: EmailState) => (e.sentVia === "auto" ? t("emailFollowups.automatic") : e.sentByEmail);

/* ================================================================== the tab */

interface RowActions {
  open: (i: EmailItem) => void;
  send: (i: EmailItem) => void;
  dismiss: (i: EmailItem) => void;
  cancel: (i: EmailItem) => void;
}
type Selection = { has: (id: string) => boolean; full: boolean; set: (leads: Lead[], on: boolean) => void } | null;

export function EmailTab({ tab, language, config }: { tab: EmailList; language: string; config: InterestedLeadsConfig }) {
  const toast = useToast();
  const confirm = useConfirm();
  const refresh = useRefreshFollowUps();
  const desktop = useDesktop();
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(25);
  const [typed, setTyped] = useState("");
  const search = useSearchTerm(typed, () => setPage(1));
  const [selected, setSelected] = useState<Map<string, EmailItem>>(new Map()); // kept across pages and searches
  const [opened, setOpened] = useState<EmailItem | null>(null);
  const [sending, setSending] = useState<EmailItem | null>(null);
  const [bulk, setBulk] = useState<"send" | "schedule" | null>(null);
  const [seenTab, setSeenTab] = useState(tab);
  if (tab !== seenTab) {
    setSeenTab(tab);
    setPage(1);
    setSelected(new Map());
  }
  const q = useQuery({
    queryKey: [...EMAIL_FOLLOWUPS_KEY, "leads", tab, language, search, page, pageSize],
    queryFn: () => fetchEmails({ tab, language, page, pageSize, search }),
    placeholderData: (before, query) => (query?.queryKey[2] === tab ? before : undefined),
  });
  const items = q.data?.items ?? [];
  const total = q.data?.total ?? 0;
  const pages = Math.max(1, Math.ceil(total / pageSize));
  useEffect(() => {
    if (q.data && !q.isPlaceholderData && page > pages) setPage(pages);
  }, [q.data, q.isPlaceholderData, page, pages]);
  const recordings = useRecordingStatuses(items.flatMap((i) => (i.lead.callLogId ? [i.lead.callLogId] : [])));
  const recorded = new Set(Object.keys(recordings).filter((id) => recordings[id] === "completed"));
  /** The item as the list last read it. */
  const fresh = (i: EmailItem) => items.find((x) => x.lead.id === i.lead.id) ?? i;

  const dismiss = useMutation({
    mutationFn: (id: string) => api(`${EMAIL_FOLLOWUPS_API}/leads/${id}/dismiss`, { method: "POST", notify: false }),
    onSuccess: () => toast.success(t("emailFollowups.dismissed")),
    onError: (err) => toast.fromError(err),
    onSettled: refresh,
  });
  const cancel = useMutation({
    mutationFn: (leadIds: string[]) => api<{ cancelled: number }>(`${EMAIL_FOLLOWUPS_API}/cancel-schedule`, { method: "POST", json: { leadIds }, notify: false }),
    onSuccess: (r) => (r.cancelled ? toast.success(t("followups.bulk.cancelled", { count: r.cancelled })) : toast.error(t("followups.bulk.noneScheduled"))),
    onError: (err) => toast.fromError(err),
    onSettled: refresh,
  });
  const actions: RowActions = {
    open: setOpened,
    // The drawer closes first: the dialog is drawn under it.
    send: (i) => {
      setOpened(null);
      setSending(i);
    },
    dismiss: async (i) => {
      if (await confirm({ title: t("emailFollowups.dismissTitle", { name: who(i.lead) }), body: t("emailFollowups.dismissBody"), confirmText: t("common.dismiss") })) dismiss.mutate(i.lead.id);
    },
    cancel: (i) => cancel.mutate([i.lead.id]),
  };

  const picked = [...selected.values()].map(fresh);
  const scheduled = picked.filter((i) => i.email.status === "scheduled");
  const bulkRows: BulkRow[] = picked.map(({ lead: l, email: e }) => ({
    id: l.id,
    name: who(l),
    template: e.templateName && templateText(e),
    // The API has the last word.
    problem: !isOpen(e) ? t("followups.bulk.notOpen", { status: statusText(e) }) : l.manualCheck ? t("followups.manualCheck") : !e.address ? t("emailFollowups.noAddress") : null,
  }));
  const full = selected.size >= BULK_SEND_MAX;
  const selection: Selection = config.canEdit
    ? {
        has: (id) => selected.has(id),
        full,
        set: (leads, on) =>
          setSelected((m) => {
            const next = new Map(m);
            for (const l of leads) {
              const item = items.find((i) => i.lead.id === l.id);
              if (!on) next.delete(l.id);
              else if (item && next.size < BULK_SEND_MAX) next.set(l.id, item);
            }
            return next;
          }),
      }
    : null;
  const deselect = (ids: string[]) =>
    setSelected((m) => {
      const next = new Map(m);
      for (const id of ids) next.delete(id);
      return next;
    });
  const list = { items, config, actions, recorded, selection };
  const shown = opened && fresh(opened);

  return (
    <div className={selected.size ? "pb-20" : ""}>
      <div className="mb-4 flex">
        <ListSearch value={typed} onChange={setTyped} label={t("filter.search")} placeholder={t("search.placeholder")} inputClassName="fu-field w-full" />
      </div>
      {selection && selected.size ? (
        <div
          className="fixed inset-x-4 bottom-4 z-30 mx-auto flex w-fit max-w-full flex-wrap items-center gap-2 rounded-xl border border-line bg-surface px-4 py-2.5 shadow-pop"
          role="group"
          aria-label={t("leads.selectedActions")}
          data-testid="ef-selection-bar"
        >
          <span className="mr-2 text-sm font-semibold text-ink">
            {full ? t("leads.selectedFull", { selected: selected.size, max: BULK_SEND_MAX }) : t("leads.selected", { selected: selected.size })}
          </span>
          <button type="button" className="fu-btn fu-btn-primary" onClick={() => setBulk("send")}>
            <Send size={15} aria-hidden="true" /> {t("followups.bulk.send")}
          </button>
          <button type="button" className="fu-btn" onClick={() => setBulk("schedule")}>
            <CalendarClock size={15} aria-hidden="true" /> {t("followups.bulk.schedule")}
          </button>
          {scheduled.length ? (
            <button type="button" className="fu-btn" disabled={cancel.isPending} onClick={() => cancel.mutate(scheduled.map((i) => i.lead.id))}>
              <CalendarX size={15} aria-hidden="true" /> {t("followups.bulk.cancel")}
            </button>
          ) : null}
          <button type="button" className="fu-btn !border-transparent" onClick={() => setSelected(new Map())}>
            {t("leads.clearSelection")}
          </button>
        </div>
      ) : null}

      {q.isLoading ? (
        <ListSkeleton desktop={desktop} />
      ) : q.error ? (
        <ErrorNote error={q.error} />
      ) : items.length ? (
        <>
          <div aria-busy={q.isPlaceholderData} className={q.isPlaceholderData ? "opacity-60 transition-opacity" : "transition-opacity"}>
            {desktop ? <EmailTable {...list} /> : <EmailCards {...list} />}
          </div>
          <Pagination
            page={Math.min(page, pages)}
            pages={pages}
            pageSize={pageSize}
            total={total}
            onPage={setPage}
            onPageSize={(n) => {
              setPageSize(n);
              setPage(1);
            }}
          />
        </>
      ) : search ? (
        <Empty
          kind="search"
          title={t("common.noResults")}
          action={
            <button type="button" className="fu-btn" onClick={() => setTyped("")}>
              {t("common.clearSearch")}
            </button>
          }
        >
          {t("filter.noneForSearch", { term: search })}
        </Empty>
      ) : tab === "manual_check" ? (
        <Empty kind="done" title={t("emailFollowups.emptyCheck")}>
          {t("emailFollowups.emptyCheckBody")}
        </Empty>
      ) : (
        <Empty kind="leads" title={t("emailFollowups.empty")}>
          {t("emailFollowups.emptyBody")}
        </Empty>
      )}

      {shown ? (
        <LeadDrawer
          key={shown.lead.id}
          lead={shown.lead}
          config={config}
          recording={shown.lead.callLogId ? recordings[shown.lead.callLogId] : undefined}
          onClose={() => setOpened(null)}
          email={{
            status: <EmailPills email={shown.email} />,
            reason: noteOf(shown.email),
            autoSkip: skipOf(shown.email),
            earlierNote: earlierNoteText(shown.email.earlierNote),
            open: isOpen(shown.email),
            message: <EmailFacts email={shown.email} />,
            footer:
              config.canEdit && isOpen(shown.email) && !shown.lead.manualCheck ? (
                <button type="button" className="fu-btn fu-btn-primary flex-1" onClick={() => actions.send(shown)}>
                  <Send size={16} aria-hidden="true" /> {shown.email.status === "failed" ? t("emailFollowups.retry") : t("emailFollowups.send")}
                </button>
              ) : null,
          }}
        />
      ) : null}
      {sending ? <EmailSendModal item={fresh(sending)} onClose={() => setSending(null)} /> : null}
      {bulk ? (
        <BulkSendModal
          channel="email"
          rows={bulkRows}
          schedule={bulk === "schedule"}
          submit={(leadIds, scheduledAt) => api<BulkSendResult>(`${EMAIL_FOLLOWUPS_API}/send`, { method: "POST", json: { leadIds, ...(scheduledAt ? { scheduledAt } : {}) }, notify: false })}
          onDone={deselect}
          onClose={() => setBulk(null)}
        />
      ) : null}
    </div>
  );
}

/* ================================================================== the list: a table, or cards below 1024px */

interface ListProps {
  items: EmailItem[];
  config: InterestedLeadsConfig;
  actions: RowActions;
  recorded: Set<string>;
  selection: Selection;
}

function EmailPills({ email: e }: { email: EmailState }) {
  const { tone, icon: Icon } = LOOK[e.status];
  const result = resultText(e);
  return (
    <div className="flex flex-wrap items-center gap-1" data-testid="ef-status">
      <span className={`${PILL} ${tone}`}>
        <Icon size={12} className={e.status === "sending" ? "animate-spin" : ""} aria-hidden="true" /> {statusText(e)}
      </span>
      {result ? <span className={`${PILL} ${e.result === "bounced" || e.result === "complained" ? TONE.crit : TONE.grey}`}>{result}</span> : null}
      <ReceivedBadge received={e.received} />
    </div>
  );
}

function Status({ email: e }: { email: EmailState }) {
  const note = noteOf(e);
  const skip = skipOf(e);
  const earlier = earlierNoteText(e.earlierNote);
  const name = sender(e);
  return (
    <>
      <EmailPills email={e} />
      {name && e.sentAt ? <p className="mt-1 break-words text-xs leading-snug text-slate-550">{t("lead.byAt", { name, when: fmtWhen(e.sentAt) })}</p> : null}
      {note ? (
        <p className="mt-1 line-clamp-3 text-xs leading-snug text-slate-550" title={note}>
          {note}
        </p>
      ) : null}
      {skip ? (
        <p className="mt-0.5 text-xs leading-snug text-slate-550" data-testid="fu-auto-skip">
          {skip}
        </p>
      ) : null}
      {earlier ? (
        <p className="mt-0.5 text-xs leading-snug text-slate-550" data-testid="fu-earlier-note">
          {earlier}
        </p>
      ) : null}
    </>
  );
}

function Actions({ item, config: c, actions }: { item: EmailItem; config: InterestedLeadsConfig; actions: RowActions }) {
  const { lead: l, email: e } = item;
  const open = c.canEdit && isOpen(e);
  const menu: (MenuItem | false)[] = [
    c.canEdit && e.status === "scheduled" && { label: t("followups.bulk.cancel"), icon: <CalendarX size={15} aria-hidden="true" />, onSelect: () => actions.cancel(item) },
    open && { label: t("common.dismiss"), icon: <X size={15} aria-hidden="true" />, onSelect: () => actions.dismiss(item) },
  ];
  return (
    <div className="flex items-center justify-end gap-1">
      {open && l.manualCheck ? (
        <button type="button" className="fu-btn fu-btn-sm fu-btn-primary" title={t("followups.manualCheckHint")} aria-label={`${t("followups.manualCheck")}: ${who(l)}`} onClick={() => actions.open(item)}>
          <Headphones size={13} aria-hidden="true" /> {t("followups.manualCheck")}
        </button>
      ) : open ? (
        <button type="button" className="fu-btn fu-btn-sm fu-btn-primary" onClick={() => actions.send(item)}>
          <Send size={13} aria-hidden="true" /> {e.status === "failed" ? t("emailFollowups.retry") : t("emailFollowups.send")}
        </button>
      ) : (
        <button type="button" className="fu-btn fu-btn-sm" aria-label={t("action.viewLead", { name: who(l) })} onClick={() => actions.open(item)}>
          <Eye size={14} aria-hidden="true" /> {t("action.view")}
        </button>
      )}
      <RowMenu label={t("action.more", { name: who(l) })} items={menu.filter((m): m is MenuItem => !!m)} />
    </div>
  );
}

function Address({ email: e }: { email: EmailState }) {
  if (!e.address) return <span className="text-warn">{t("emailFollowups.noAddress")}</span>;
  return (
    <>
      <span className="block break-all text-ink">{e.address}</span>
      {e.addressTyped ? <span className="text-xs text-slate-550">{t("emailFollowups.typed")}</span> : null}
    </>
  );
}

const WIDTHS = [186, 150, 76, 92, 150, undefined, 176];

function EmailTable({ items, config, actions, recorded, selection }: ListProps) {
  const { box, scrollable } = useScrollable();
  const leads = items.map((i) => i.lead);
  const all = !!selection && leads.every((l) => selection.has(l.id));
  const some = !!selection && leads.some((l) => selection.has(l.id));
  const heads = [
    t("leads.column.contact"),
    t("emailFollowups.column.email"),
    t("leads.column.language"),
    t("leads.column.call"),
    t("followups.industry.column"),
    t("followups.comments.column"),
    t("emailFollowups.column.status"),
  ];
  return (
    <div ref={box} role="region" aria-label={t("emailFollowups.table")} tabIndex={0} className={`scroll-thin relative max-h-[72vh] overflow-auto rounded-lg border border-line bg-surface shadow-card ${scrollable ? "fu-scrollable" : ""}`}>
      <table className="w-full min-w-[1248px] table-fixed border-separate border-spacing-0 text-[13px]">
        <colgroup>
          {selection ? <col style={{ width: 44 }} /> : null}
          {WIDTHS.map((width, i) => (
            <col key={i} style={width ? { width } : undefined} />
          ))}
          <col style={{ width: 184 }} />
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
            {heads.map((h, i) => (
              <th key={i} scope="col" className={`${TH} ${!selection && i === 0 ? "!pl-4" : ""}`}>
                {h}
              </th>
            ))}
            <th scope="col" className={`${TH} fu-stick !z-20`}>
              {t("leads.column.actions")}
            </th>
          </tr>
        </thead>
        <tbody>
          {items.map((i) => {
            const { lead: l, email: e } = i;
            return (
              <tr
                key={l.id}
                className="fu-row cursor-pointer [&:not(:last-child)>td]:border-b [&>td]:border-line-subtle [&>td]:px-2.5 [&>td]:py-3 [&>td]:align-middle [&>td:first-child]:pl-4"
                style={langStyle(l)}
                data-selected={selection?.has(l.id) || undefined}
                data-testid="ef-row"
                onClick={(ev) => {
                  if (opensRow(ev)) actions.open(i);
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
                      <button type="button" className="block max-w-full truncate text-left font-semibold text-ink hover:text-accent-ink hover:underline" onClick={() => actions.open(i)}>
                        {l.customerName ?? t("common.noName")}
                      </button>
                      <PhoneLine lead={l} />
                    </div>
                  </div>
                </td>
                <td>
                  <Address email={e} />
                </td>
                <td>
                  <LangChip code={l.language} />
                </td>
                <td className="text-xs">
                  <span className="block whitespace-nowrap text-ink">{fmtDay(l.callDate)}</span>
                  <span className="block whitespace-nowrap text-slate-550">{fmtTime(l.callDate)}</span>
                  <RunNumbers lead={l} />
                  <Recorded lead={l} recorded={recorded} />
                </td>
                <td>
                  <IndustrySelect lead={l} channel="email" editable={config.canEdit && isOpen(e)} />
                  <span className="mt-1 line-clamp-2 break-words text-xs text-slate-550" title={templateText(e)}>
                    {templateText(e)}
                  </span>
                </td>
                <td>
                  <Comments lead={l} />
                </td>
                <td>
                  <Status email={e} />
                </td>
                <td className="fu-stick">
                  <Actions item={i} config={config} actions={actions} />
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

function EmailCards({ items, config, actions, recorded, selection }: ListProps) {
  return (
    <ul className="grid gap-3 md:grid-cols-2">
      {items.map((i) => {
        const { lead: l, email: e } = i;
        return (
          <li
            key={l.id}
            data-testid="ef-row"
            className="flex min-w-0 cursor-pointer flex-col gap-3 rounded-lg border border-l-[3px] border-line bg-surface p-4 text-[13px] shadow-card"
            style={{ borderLeftColor: languageInfo(l.language).color }}
            onClick={(ev) => {
              if (opensRow(ev)) actions.open(i);
            }}
          >
            <div className="flex items-start gap-3">
              <Avatar lead={l} size={40} />
              <div className="min-w-0 flex-1">
                <button type="button" className="block max-w-full truncate text-left text-[15px] font-semibold text-ink" onClick={() => actions.open(i)}>
                  {l.customerName ?? t("common.noName")}
                </button>
                <PhoneLine lead={l} />
                <Address email={e} />
              </div>
              {selection ? (
                <label className="-m-2 p-2">
                  <SelectBox lead={l} selection={selection} big />
                </label>
              ) : null}
            </div>
            <div className="flex flex-wrap items-center gap-2 text-xs text-slate-550">
              <LangChip code={l.language} />
              <span>{fmtWhen(l.callDate)}</span>
              <RunNumbers lead={l} />
              <Recorded lead={l} recorded={recorded} />
            </div>
            <div>
              <IndustrySelect lead={l} channel="email" editable={config.canEdit && isOpen(e)} />
              <p className="mt-1 text-xs text-slate-550">{templateText(e)}</p>
            </div>
            <Comments lead={l} />
            <div>
              <Status email={e} />
            </div>
            <div className="mt-auto border-t border-line-subtle pt-3">
              <Actions item={i} config={config} actions={actions} />
            </div>
          </li>
        );
      })}
    </ul>
  );
}

/** The drawer's message part: the address, the template and who sent it. */
function EmailFacts({ email: e }: { email: EmailState }) {
  const name = sender(e);
  const rows: [string, string][] = [
    [t("emailFollowups.preview.to"), e.address ?? t("emailFollowups.noAddress")],
    [t("lead.template"), templateText(e)],
    [t("lead.sent"), !name ? t("lead.notYet") : e.sentAt ? t("lead.byAt", { name, when: fmtWhen(e.sentAt) }) : t("lead.by", { name })],
  ];
  return (
    <dl className="grid grid-cols-[72px_1fr] gap-x-2 gap-y-1.5 text-[13px]">
      {rows.map(([label, value]) => (
        <div key={label} className="contents">
          <dt className="text-slate-550">{label}</dt>
          <dd className="min-w-0 break-words text-ink">{value}</dd>
        </div>
      ))}
    </dl>
  );
}

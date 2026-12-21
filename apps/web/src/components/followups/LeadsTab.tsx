// WhatsApp follow-ups → Leads, Needs review, All and Deleted: search, filters, the list, the actions for the selected leads
// (send, schedule, cancel a schedule, delete) and every action on a lead. GET /leads pages and searches on the server; it has no filter for the industry, the status or the
// call date, so with one of those on, the newest leads (FILTER_MAX) are read and filtered here.

import { CalendarClock, CalendarX, ChevronLeft, ChevronRight, ListFilter, Send, Trash2 } from "lucide-react";
import { useEffect, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { t } from "../../i18n";
import { formatCount } from "../../i18n/format";
import { api } from "../../lib/api";
import { BULK_SEND_MAX, CALL_FOLLOWUPS_API, type BulkSendResult } from "../../lib/callFollowups";
import { BULK_DELETE_MAX, INTERESTED_LEADS_API, INTERESTED_LEADS_KEY, type InterestedLeadsConfig, type Lead, type RestoreResult } from "../../lib/interestedLeads";
import { useRecordingStatuses } from "../CallRecording";
import { useConfirm } from "../confirm";
import { BulkDeleteModal, DeleteLeadModal } from "../interestedLeads/LeadDelete";
import { ApproveModal, FlagModal, SendModal } from "../interestedLeads/LeadDialogs";
import { RemoveOptOutModal } from "../interestedLeads/RemoveOptOutModal";
import { useRestoredRows } from "../restoredRows";
import { useToast } from "../toast";
import { ErrorNote } from "../ui";
import { BulkSendModal, type BulkRow } from "./BulkSend";
import { useRefreshFollowUps } from "./industry";
import { LeadDrawer } from "./LeadDrawer";
import { ALL, applyFilters, canSend, dateFilters, filterCount, followUpStatus, NO_FILTERS, STAGE_FILTERS, stageName, statusFiltersFor, tabOfStatus, who, type Filters, type LeadListTab, type StageFilter } from "./leads";
import { LeadCards, LeadsTable, ListSkeleton, templateOf, useDesktop, type LeadActions } from "./LeadsList";
import { Empty } from "./parts";
import { StageCustomers } from "./StageCustomers";
import { ListSearch, useSearchTerm } from "../ListSearch";

export interface LeadPage {
  total: number;
  items: Lead[];
}
/** GET /leads. `language`: one language's code, or "all". */
export const fetchLeads = (q: { tab: LeadListTab; language: string; page: number; pageSize: number; search?: string; stage?: string }) =>
  api<LeadPage>(
    `${INTERESTED_LEADS_API}/leads?tab=${q.tab}${q.language === ALL ? "" : `&language=${encodeURIComponent(q.language)}`}&page=${q.page}&pageSize=${q.pageSize}${q.stage && q.stage !== ALL ? `&stage=${q.stage}` : ""}${q.search ? `&search=${encodeURIComponent(q.search)}` : ""}`,
  );

const READ = 100; // the API's largest page
const FILTER_MAX = 500;
async function fetchNewest(q: { tab: LeadListTab; language: string; search?: string; stage?: string }): Promise<LeadPage> {
  const first = await fetchLeads({ ...q, page: 1, pageSize: READ });
  const pages = Math.min(Math.ceil(first.total / READ), FILTER_MAX / READ);
  const rest = await Promise.all(Array.from({ length: Math.max(0, pages - 1) }, (_, i) => fetchLeads({ ...q, page: i + 2, pageSize: READ })));
  return { total: first.total, items: [first, ...rest].flatMap((p) => p.items) };
}

/** Why a picked lead can't go out with the others (the API has the last word); null = it goes. */
function bulkProblem(l: Lead, c: InterestedLeadsConfig): string | null {
  if (l.stopHeard && ["new", "needs_review", "failed"].includes(l.status)) return t("stages.reason.stop_heard");
  if (l.manualCheck && ["new", "needs_review", "failed"].includes(l.status)) return t("followups.manualCheck");
  if (!canSend(l, c)) return ["new", "needs_review", "failed"].includes(l.status) ? t("consent.none") : t("followups.bulk.notOpen", { status: followUpStatus(l) });
  return l.consent.lines.length ? null : t("followups.bulk.needsConsent");
}

type Dialog = { kind: "send" | "approve" | "opt-out" | "wrong-lead" | "unlist" | "delete"; lead: Lead };

export function LeadsTab({ tab, onTab, config, language, industries }: { tab: LeadListTab; onTab: (tab: LeadListTab) => void; config: InterestedLeadsConfig; language: string; industries: string[] }) {
  const qc = useQueryClient();
  const toast = useToast();
  const confirm = useConfirm();
  const desktop = useDesktop();
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(25);
  const [typed, setTyped] = useState("");
  // One request when the typing pauses (300 ms), not one per letter; a new search → page 1. The API searches every
  // lead: name, phone (with or without +91) and the business on the Voicecall contact.
  const search = useSearchTerm(typed, () => setPage(1));
  const [filters, setFilters] = useState<Filters>(NO_FILTERS);
  const [stage, setStage] = useState<StageFilter | typeof ALL>(ALL); // filtered by the API (0067)
  const [openLead, setOpenLead] = useState<Lead | null>(null);
  const [dialog, setDialog] = useState<Dialog | null>(null);
  const [bulk, setBulk] = useState<"send" | "schedule" | "delete" | null>(null);
  const [selected, setSelected] = useState<Map<string, Lead>>(new Map()); // kept across pages and searches
  const [restoreWarning, setRestoreWarning] = useState<{ text: string; tab: LeadListTab } | null>(null); // said on the tab the lead went to

  // Another tab: the search stays, the rest starts over.
  const [seenTab, setSeenTab] = useState(tab);
  if (tab !== seenTab) {
    setSeenTab(tab);
    setPage(1);
    setSelected(new Map());
    if (restoreWarning?.tab !== tab) setRestoreWarning(null);
    if (!statusFiltersFor(tab).some((s) => s.value === filters.status)) setFilters({ ...filters, status: "all" });
  }

  const filtering = filterCount(filters) > 0;
  const q = useQuery({
    queryKey: [...INTERESTED_LEADS_KEY, "leads", tab, language, search, filtering ? "filter" : { page, pageSize }, stage],
    queryFn: () => (filtering ? fetchNewest({ tab, language, search, stage }) : fetchLeads({ tab, language, page, pageSize, search, stage })),
    // The rows stay while a search or another page loads, never another tab's rows.
    placeholderData: (before, query) => (query?.queryKey[2] === tab ? before : undefined),
  });
  const matches = filtering ? applyFilters(q.data?.items ?? [], filters) : (q.data?.items ?? []);
  const total = filtering ? matches.length : (q.data?.total ?? 0);
  const pages = Math.max(1, Math.ceil(total / pageSize));
  const current = Math.min(page, pages);
  const rows = filtering ? matches.slice((current - 1) * pageSize, current * pageSize) : matches;
  // The last lead of the last page went away (deleted, approved, …): go back to a page that has leads.
  useEffect(() => {
    if (q.data && !q.isPlaceholderData && page > pages) setPage(pages);
  }, [q.data, q.isPlaceholderData, page, pages]);

  const recordings = useRecordingStatuses(rows.flatMap((l) => (l.callLogId ? [l.callLogId] : [])));
  const recorded = new Set(Object.keys(recordings).filter((id) => recordings[id] === "completed"));

  const settled = () => void qc.invalidateQueries({ queryKey: INTERESTED_LEADS_KEY });
  const refreshAll = useRefreshFollowUps();
  const cancelSchedule = useMutation({
    mutationFn: (ids: string[]) => api<{ cancelled: number }>(`${CALL_FOLLOWUPS_API}/cancel-schedule`, { method: "POST", json: { ids }, notify: false }),
    onSuccess: (r) => (r.cancelled ? toast.success(t("followups.bulk.cancelled", { count: r.cancelled })) : toast.error(t("followups.bulk.noneScheduled"))),
    onError: (err) => toast.fromError(err),
    onSettled: refreshAll,
  });
  const cancelAuto = useMutation({
    mutationFn: (id: string) => api(`${INTERESTED_LEADS_API}/leads/${id}/cancel-auto`, { method: "POST", notify: false }),
    onSuccess: () => toast.success(t("stages.cancelDone")),
    onError: (err) => toast.fromError(err),
    onSettled: settled,
  });
  const dismiss = useMutation({
    mutationFn: (id: string) => api(`${INTERESTED_LEADS_API}/leads/${id}/dismiss`, { method: "POST", notify: false }),
    onSuccess: () => toast.success(t("status.dismissed")),
    onError: (err) => toast.fromError(err),
    onSettled: settled,
  });
  const restored = useRestoredRows(INTERESTED_LEADS_KEY);
  const restore = useMutation({
    mutationFn: (id: string) => api<RestoreResult>(`${INTERESTED_LEADS_API}/leads/${id}/restore`, { method: "POST", notify: false }),
    onSuccess: (r) => {
      const to = tabOfStatus(r.lead.status);
      setRestoreWarning(r.warning ? { text: r.warning, tab: to } : null);
      void restored.show([r.lead.id], () => onTab(to), t("leads.restored", { name: r.lead.customerName ?? t("leads.theLead") }));
    },
    onError: (err) => {
      restored.failed(err);
      settled();
    },
  });

  /** The drawer closes first: the dialogs are drawn under it. */
  const show = (kind: Dialog["kind"], lead: Lead) => {
    setOpenLead(null);
    setDialog({ kind, lead });
  };
  const closeDialog = () => setDialog(null);
  const actions: LeadActions = {
    open: setOpenLead,
    send: (l) => show("send", l),
    approve: (l) => show("approve", l),
    flag: (l, kind) => show(kind, l),
    unlist: (l) => show("unlist", l),
    remove: (l) => show("delete", l),
    dismiss: async (l) => {
      if (await confirm({ title: t("leads.dismissTitle", { name: who(l) }), body: t("leads.dismissBody"), confirmText: t("common.dismiss") })) dismiss.mutate(l.id);
    },
    restore: (l) => {
      setOpenLead(null);
      restore.mutate(l.id);
    },
    restoring: restore.isPending,
    cancelSchedule: (l) => cancelSchedule.mutate([l.id]),
    cancelAuto: (l) => cancelAuto.mutate(l.id),
  };

  // The picked leads as the list last read them (an industry picked since then has another template).
  const picked = [...selected.values()].map((l) => rows.find((r) => r.id === l.id) ?? l);
  const bulkRows: BulkRow[] = picked.map((l) => ({ id: l.id, name: who(l), template: templateOf(l), stage: l.stage, problem: bulkProblem(l, config) }));
  const deselect = (ids: string[]) =>
    setSelected((m) => {
      const next = new Map(m);
      for (const id of ids) next.delete(id);
      return next;
    });
  const full = selected.size >= BULK_SEND_MAX;
  const canSelect = config.canEdit && tab !== "deleted";
  const selection = canSelect
    ? {
        has: (id: string) => selected.has(id),
        full,
        set: (leads: Lead[], on: boolean) =>
          setSelected((m) => {
            const next = new Map(m);
            for (const l of leads) {
              if (!on) next.delete(l.id);
              else if (next.size < BULK_SEND_MAX) next.set(l.id, l);
            }
            return next;
          }),
      }
    : null;

  const setFilter = (patch: Partial<Filters>) => {
    setFilters((f) => ({ ...f, ...patch }));
    setPage(1);
  };
  const clear = () => {
    setTyped("");
    setStage(ALL);
    setFilter(NO_FILTERS);
  };
  const list = { leads: rows, config, actions, recorded, selection, restored: restored.row };
  const dialogLead = dialog?.lead;
  // The drawer shows the lead as the list last read it.
  const shown = openLead && (rows.find((l) => l.id === openLead.id) ?? openLead);

  return (
    <div className={selected.size ? "pb-20" : ""}>
      <Toolbar tab={tab} search={typed} onSearch={setTyped} filters={filters} onChange={setFilter} industries={industries} stage={stage} onStage={(s) => { setStage(s); setPage(1); }} />
      {restoreWarning ? (
        <div role="alert" className="mb-4 flex items-start justify-between gap-3 rounded-lg border border-warn-bright/40 bg-warn-soft px-4 py-2.5 text-sm text-warn" data-testid="il-restore-warning">
          <span>{restoreWarning.text}</span>
          <button type="button" className="fu-btn fu-btn-sm" onClick={() => setRestoreWarning(null)}>
            {t("common.close")}
          </button>
        </div>
      ) : null}
      {canSelect && selected.size ? (
        // Pinned to the bottom of the screen, so ticking a row never moves the list.
        <div className="fixed inset-x-4 bottom-4 z-30 mx-auto flex w-fit max-w-full flex-wrap items-center gap-2 rounded-xl border border-line bg-surface px-4 py-2.5 shadow-pop" role="group" aria-label={t("leads.selectedActions")} data-testid="il-selection-bar">
          <span className="mr-2 text-sm font-semibold text-ink">
            {full ? t("leads.selectedFull", { selected: selected.size, max: BULK_SEND_MAX }) : t("leads.selected", { selected: selected.size })}
          </span>
          <button type="button" className="fu-btn fu-btn-primary" disabled={config.mode === "off"} onClick={() => setBulk("send")}>
            <Send size={15} aria-hidden="true" /> {t("followups.bulk.send")}
          </button>
          <button type="button" className="fu-btn" disabled={config.mode === "off"} onClick={() => setBulk("schedule")}>
            <CalendarClock size={15} aria-hidden="true" /> {t("followups.bulk.schedule")}
          </button>
          {picked.some((l) => l.status === "scheduled") ? (
            <button type="button" className="fu-btn" disabled={cancelSchedule.isPending} onClick={() => cancelSchedule.mutate(picked.filter((l) => l.status === "scheduled").map((l) => l.id))}>
              <CalendarX size={15} aria-hidden="true" /> {t("followups.bulk.cancel")}
            </button>
          ) : null}
          <button type="button" className="fu-btn fu-btn-danger" disabled={selected.size > BULK_DELETE_MAX} title={selected.size > BULK_DELETE_MAX ? t("followups.bulk.deleteMax", { max: BULK_DELETE_MAX }) : undefined} onClick={() => setBulk("delete")}>
            <Trash2 size={15} aria-hidden="true" /> {t("leads.deleteSelected")}
          </button>
          <button type="button" className="fu-btn !border-transparent" onClick={() => setSelected(new Map())}>
            {t("leads.clearSelection")}
          </button>
        </div>
      ) : null}
      {filtering && q.data && q.data.total > FILTER_MAX ? (
        <p className="mb-3 text-xs text-slate-550">
          {t("filter.limited", { newest: FILTER_MAX, total: formatCount(q.data.total) })}
        </p>
      ) : null}

      {q.isLoading ? (
        <ListSkeleton desktop={desktop} />
      ) : q.error ? (
        <ErrorNote error={q.error} />
      ) : rows.length ? (
        <>
          <div aria-busy={q.isPlaceholderData} className={q.isPlaceholderData ? "opacity-60 transition-opacity" : "transition-opacity"}>
            {desktop ? <LeadsTable {...list} /> : <LeadCards {...list} />}
          </div>
          <Pagination page={current} pages={pages} pageSize={pageSize} total={total} onPage={setPage} onPageSize={(n) => { setPageSize(n); setPage(1); }} />
        </>
      ) : search || filtering || stage !== ALL ? (
        <Empty
          kind="search"
          title={t("common.noResults")}
          action={
            <button type="button" className="fu-btn" onClick={clear}>
              {search && !filtering && stage === ALL ? t("common.clearSearch") : t("filter.clearAll")}
            </button>
          }
        >
          {!search ? t("filter.noneForFilters") : filtering ? t("filter.noneForSearchAndFilters", { term: search }) : t("filter.noneForSearch", { term: search })}
        </Empty>
      ) : (
        <NoLeads tab={tab} />
      )}
      {stage !== ALL && tab !== "deleted" ? <StageCustomers key={`${stage} ${language}`} stage={stage} language={language} search={search} canAdd={config.canEdit && config.mode !== "off"} /> : null}

      {shown ? <LeadDrawer key={shown.id} lead={shown} config={config} actions={actions} recording={shown.callLogId ? recordings[shown.callLogId] : undefined} onClose={() => setOpenLead(null)} /> : null}
      {dialogLead && dialog.kind === "send" ? <SendModal lead={dialogLead} onClose={closeDialog} /> : null}
      {dialogLead && dialog.kind === "approve" ? <ApproveModal lead={dialogLead} onClose={closeDialog} /> : null}
      {dialogLead && (dialog.kind === "opt-out" || dialog.kind === "wrong-lead") ? (
        <FlagModal lead={dialogLead} kind={dialog.kind} unsubscribes={!!config.optOutUnsubscribes} onClose={closeDialog} />
      ) : null}
      {dialogLead && dialog.kind === "unlist" ? <RemoveOptOutModal lead={dialogLead} onClose={closeDialog} /> : null}
      {dialogLead && dialog.kind === "delete" ? <DeleteLeadModal lead={dialogLead} onClose={closeDialog} /> : null}
      {bulk === "delete" ? <BulkDeleteModal leads={[...selected.values()]} onClose={() => setBulk(null)} onDone={deselect} /> : null}
      {bulk === "send" || bulk === "schedule" ? (
        <BulkSendModal
          channel="whatsapp"
          rows={bulkRows}
          schedule={bulk === "schedule"}
          hours={config.sendingHours}
          note={config.testMode ? t("stages.testNote") : undefined}
          submit={(ids, scheduledAt) => api<BulkSendResult>(`${CALL_FOLLOWUPS_API}/bulk-send`, { method: "POST", json: { items: ids.map((leadId) => ({ leadId })), ...(scheduledAt ? { scheduledAt } : {}) }, notify: false })}
          onDone={deselect}
          onClose={() => setBulk(null)}
        />
      ) : null}
    </div>
  );
}

function Toolbar({
  tab,
  search,
  onSearch,
  filters: f,
  onChange,
  industries,
  stage,
  onStage,
}: {
  tab: LeadListTab;
  search: string;
  onSearch: (s: string) => void;
  filters: Filters;
  onChange: (patch: Partial<Filters>) => void;
  industries: string[];
  stage: StageFilter | typeof ALL;
  onStage: (stage: StageFilter | typeof ALL) => void;
}) {
  const [open, setOpen] = useState(false); // phones: the filters fold away behind a button
  const used = filterCount(f) + (stage === ALL ? 0 : 1);
  const options = f.field === "all" || industries.includes(f.field) ? industries : [f.field, ...industries];
  return (
    <div className="mb-4 flex flex-wrap items-center gap-2" role="group" aria-label={t("filter.group")}>
      <button type="button" className="fu-btn sm:!hidden" aria-expanded={open} aria-controls="fu-filters" onClick={() => setOpen(!open)}>
        <ListFilter size={16} aria-hidden="true" /> {used ? t("filter.buttonUsed", { used }) : t("filter.button")}
      </button>
      <div id="fu-filters" className={`${open ? "grid" : "hidden"} w-full grid-cols-2 gap-2 sm:flex sm:w-auto sm:flex-wrap`}>
        <select className="fu-field sm:w-[160px]" aria-label={t("stages.label")} value={stage} onChange={(e) => onStage(e.target.value as StageFilter)}>
          <option value={ALL}>{t("stages.all")}</option>
          {STAGE_FILTERS.map((s) => (
            <option key={s} value={s}>
              {stageName(s)}
            </option>
          ))}
        </select>
        <select className="fu-field sm:w-[160px]" aria-label={t("filter.business")} value={f.field} onChange={(e) => onChange({ field: e.target.value })}>
          <option value="all">{t("filter.anyBusiness")}</option>
          {options.map((b) => (
            <option key={b}>{b}</option>
          ))}
        </select>
        <select className="fu-field sm:w-[140px]" aria-label={t("filter.statusLabel")} value={f.status} onChange={(e) => onChange({ status: e.target.value as Filters["status"] })}>
          {statusFiltersFor(tab).map((s) => (
            <option key={s.value} value={s.value}>
              {s.label}
            </option>
          ))}
        </select>
        <select className="fu-field sm:w-[136px]" aria-label={t("filter.dateLabel")} value={f.date} onChange={(e) => onChange({ date: e.target.value as Filters["date"] })}>
          {dateFilters().map((d) => (
            <option key={d.value} value={d.value}>
              {d.label}
            </option>
          ))}
        </select>
        {f.date === "custom" ? (
          <>
            <input type="date" className="fu-field" aria-label={t("filter.from")} max={f.to || undefined} value={f.from} onChange={(e) => onChange({ from: e.target.value })} />
            <input type="date" className="fu-field" aria-label={t("filter.to")} min={f.from || undefined} value={f.to} onChange={(e) => onChange({ to: e.target.value })} />
          </>
        ) : null}
      </div>
      <ListSearch value={search} onChange={onSearch} label={t("filter.search")} placeholder={t("search.placeholder")} inputClassName="fu-field w-full" />
    </div>
  );
}

function NoLeads({ tab }: { tab: LeadListTab }) {
  if (tab === "needs_review")
    return (
      <Empty kind="done" title={t("empty.review")}>
        {t("empty.reviewBody")}
      </Empty>
    );
  if (tab === "deleted")
    return (
      <Empty kind="done" title={t("empty.deleted")}>
        {t("empty.deletedBody")}
      </Empty>
    );
  return (
    <Empty kind="leads" title={t("empty.leads")}>
      {t("empty.leadsBody")}
    </Empty>
  );
}

export function Pagination({ page, pages, pageSize, total, onPage, onPageSize }: { page: number; pages: number; pageSize: number; total: number; onPage: (p: number) => void; onPageSize: (n: number) => void }) {
  return (
    <nav aria-label={t("leads.pages")} className="mt-4 flex flex-wrap items-center justify-between gap-3 text-[13px] text-slate-550">
      <span role="status">{t("leads.total", { total: formatCount(total) })}</span>
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
        <label className="flex items-center gap-2">
          {t("leads.rowsPerPage")}
          <select className="fu-field fu-field-sm" value={pageSize} onChange={(e) => onPageSize(Number(e.target.value))}>
            {[10, 25, 50, 100].map((n) => (
              <option key={n}>{n}</option>
            ))}
          </select>
        </label>
        <div className="flex items-center gap-1">
          <button type="button" className="fu-icon-btn disabled:pointer-events-none disabled:opacity-40" aria-label={t("leads.previousPage")} disabled={page <= 1} onClick={() => onPage(page - 1)}>
            <ChevronLeft size={18} aria-hidden="true" />
          </button>
          <span className="tabular-nums text-ink">
            {t("leads.pageOf", { page, pages })}
          </span>
          <button type="button" className="fu-icon-btn disabled:pointer-events-none disabled:opacity-40" aria-label={t("leads.nextPage")} disabled={page >= pages} onClick={() => onPage(page + 1)}>
            <ChevronRight size={18} aria-hidden="true" />
          </button>
        </div>
      </div>
    </nav>
  );
}

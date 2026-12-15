// WhatsApp follow-ups → Leads, Needs review, All and Deleted: search, filters, the list, "Delete selected" and every
// action on a lead. GET /leads pages and searches on the server; it has no filter for the industry, the status or the
// call date, so with one of those on, the newest leads (FILTER_MAX) are read and filtered here.

import { ChevronLeft, ChevronRight, ListFilter, Search, Trash2 } from "lucide-react";
import { useEffect, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "../../lib/api";
import { BULK_DELETE_MAX, INTERESTED_LEADS_API, INTERESTED_LEADS_KEY, type InterestedLeadsConfig, type Lead, type RestoreResult } from "../../lib/interestedLeads";
import { useRecordingStatuses } from "../CallRecording";
import { useConfirm } from "../confirm";
import { BulkDeleteModal, DeleteLeadModal } from "../interestedLeads/LeadDelete";
import { ApproveModal, FlagModal, SendModal } from "../interestedLeads/LeadDialogs";
import { RemoveOptOutModal } from "../interestedLeads/RemoveOptOutModal";
import { useToast } from "../toast";
import { ErrorNote } from "../ui";
import { LeadDrawer } from "./LeadDrawer";
import { ALL, applyFilters, DATE_FILTERS, filterCount, NO_FILTERS, statusFiltersFor, who, type Filters, type LeadListTab } from "./leads";
import { LeadCards, LeadsTable, ListSkeleton, useDesktop, type LeadActions } from "./LeadsList";
import { Empty } from "./parts";

export interface LeadPage {
  total: number;
  items: Lead[];
}
/** GET /leads. `language`: one language's code, or "all". */
export const fetchLeads = (q: { tab: LeadListTab; language: string; page: number; pageSize: number; search?: string }) =>
  api<LeadPage>(
    `${INTERESTED_LEADS_API}/leads?tab=${q.tab}${q.language === ALL ? "" : `&language=${encodeURIComponent(q.language)}`}&page=${q.page}&pageSize=${q.pageSize}${q.search ? `&search=${encodeURIComponent(q.search)}` : ""}`,
  );

const READ = 100; // the API's largest page
const FILTER_MAX = 500;
async function fetchNewest(q: { tab: LeadListTab; language: string; search?: string }): Promise<LeadPage> {
  const first = await fetchLeads({ ...q, page: 1, pageSize: READ });
  const pages = Math.min(Math.ceil(first.total / READ), FILTER_MAX / READ);
  const rest = await Promise.all(Array.from({ length: Math.max(0, pages - 1) }, (_, i) => fetchLeads({ ...q, page: i + 2, pageSize: READ })));
  return { total: first.total, items: [first, ...rest].flatMap((p) => p.items) };
}

type Dialog = { kind: "send" | "approve" | "opt-out" | "wrong-lead" | "unlist" | "delete"; lead: Lead };

export function LeadsTab({ tab, config, language, industries }: { tab: LeadListTab; config: InterestedLeadsConfig; language: string; industries: string[] }) {
  const qc = useQueryClient();
  const toast = useToast();
  const confirm = useConfirm();
  const desktop = useDesktop();
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(25);
  const [typed, setTyped] = useState("");
  const [search, setSearch] = useState("");
  const [filters, setFilters] = useState<Filters>(NO_FILTERS);
  const [openLead, setOpenLead] = useState<Lead | null>(null);
  const [dialog, setDialog] = useState<Dialog | null>(null);
  const [bulk, setBulk] = useState(false);
  const [selected, setSelected] = useState<Map<string, Lead>>(new Map()); // kept across pages and searches
  const [restoreWarning, setRestoreWarning] = useState<string | null>(null);

  // Another tab: the search stays, the rest starts over.
  const [seenTab, setSeenTab] = useState(tab);
  if (tab !== seenTab) {
    setSeenTab(tab);
    setPage(1);
    setSelected(new Map());
    setRestoreWarning(null);
    if (!statusFiltersFor(tab).some((s) => s.value === filters.status)) setFilters({ ...filters, status: "all" });
  }

  // One request when the typing pauses, not one per letter.
  useEffect(() => {
    if (typed.trim() === search) return;
    const t = window.setTimeout(() => {
      setSearch(typed.trim());
      setPage(1);
    }, 250);
    return () => window.clearTimeout(t);
  }, [typed, search]);

  const filtering = filterCount(filters) > 0;
  const q = useQuery({
    queryKey: [...INTERESTED_LEADS_KEY, "leads", tab, language, search, filtering ? "filter" : { page, pageSize }],
    queryFn: () => (filtering ? fetchNewest({ tab, language, search }) : fetchLeads({ tab, language, page, pageSize, search })),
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
  const dismiss = useMutation({
    mutationFn: (id: string) => api(`${INTERESTED_LEADS_API}/leads/${id}/dismiss`, { method: "POST", notify: false }),
    onSuccess: () => toast.success("Dismissed"),
    onError: (err) => toast.fromError(err),
    onSettled: settled,
  });
  const restore = useMutation({
    mutationFn: (id: string) => api<RestoreResult>(`${INTERESTED_LEADS_API}/leads/${id}/restore`, { method: "POST", notify: false }),
    onSuccess: (r) => {
      toast.success(`${r.lead.customerName ?? "The lead"} restored`);
      setRestoreWarning(r.warning);
    },
    onError: (err) => toast.fromError(err),
    onSettled: settled,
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
      if (await confirm({ title: `Dismiss ${who(l)}?`, body: "Nothing is sent. The lead stays under All.", confirmText: "Dismiss" })) dismiss.mutate(l.id);
    },
    restore: (l) => {
      setOpenLead(null);
      restore.mutate(l.id);
    },
    restoring: restore.isPending,
  };

  const full = selected.size >= BULK_DELETE_MAX;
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
              else if (next.size < BULK_DELETE_MAX) next.set(l.id, l);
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
    setSearch("");
    setFilter(NO_FILTERS);
  };
  const list = { leads: rows, config, actions, recorded, selection };
  const dialogLead = dialog?.lead;
  // The drawer shows the lead as the list last read it.
  const shown = openLead && (rows.find((l) => l.id === openLead.id) ?? openLead);

  return (
    <div className={selected.size ? "pb-20" : ""}>
      <Toolbar tab={tab} search={typed} onSearch={setTyped} filters={filters} onChange={setFilter} industries={industries} />
      {restoreWarning ? (
        <div role="alert" className="mb-4 flex items-start justify-between gap-3 rounded-lg border border-warn-bright/40 bg-warn-soft px-4 py-2.5 text-sm text-warn" data-testid="il-restore-warning">
          <span>{restoreWarning}</span>
          <button type="button" className="fu-btn fu-btn-sm" onClick={() => setRestoreWarning(null)}>
            Close
          </button>
        </div>
      ) : null}
      {canSelect && selected.size ? (
        // Pinned to the bottom of the screen, so ticking a row never moves the list.
        <div className="fixed inset-x-4 bottom-4 z-30 mx-auto flex w-fit max-w-full flex-wrap items-center gap-2 rounded-xl border border-line bg-surface px-4 py-2.5 shadow-pop" role="group" aria-label="Actions for the selected leads" data-testid="il-selection-bar">
          <span className="mr-2 text-sm font-semibold text-ink">
            {selected.size} selected{full ? ` (at most ${BULK_DELETE_MAX} at a time)` : ""}
          </span>
          <button type="button" className="fu-btn fu-btn-danger" onClick={() => setBulk(true)}>
            <Trash2 size={15} aria-hidden="true" /> Delete selected
          </button>
          <button type="button" className="fu-btn !border-transparent" onClick={() => setSelected(new Map())}>
            Clear selection
          </button>
        </div>
      ) : null}
      {filtering && q.data && q.data.total > FILTER_MAX ? (
        <p className="mb-3 text-xs text-slate-550">
          These filters look through the newest {FILTER_MAX} of {q.data.total} leads.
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
      ) : search || filtering ? (
        <Empty
          kind="search"
          title="No matches"
          action={
            <button type="button" className="fu-btn" onClick={clear}>
              Clear search and filters
            </button>
          }
        >
          No lead here fits this search and these filters.
        </Empty>
      ) : (
        <NoLeads tab={tab} />
      )}

      {shown ? <LeadDrawer key={shown.id} lead={shown} config={config} actions={actions} recording={shown.callLogId ? recordings[shown.callLogId] : undefined} onClose={() => setOpenLead(null)} /> : null}
      {dialogLead && dialog.kind === "send" ? <SendModal lead={dialogLead} onClose={closeDialog} /> : null}
      {dialogLead && dialog.kind === "approve" ? <ApproveModal lead={dialogLead} onClose={closeDialog} /> : null}
      {dialogLead && (dialog.kind === "opt-out" || dialog.kind === "wrong-lead") ? (
        <FlagModal lead={dialogLead} kind={dialog.kind} unsubscribes={!!config.optOutUnsubscribes} onClose={closeDialog} />
      ) : null}
      {dialogLead && dialog.kind === "unlist" ? <RemoveOptOutModal lead={dialogLead} onClose={closeDialog} /> : null}
      {dialogLead && dialog.kind === "delete" ? <DeleteLeadModal lead={dialogLead} onClose={closeDialog} /> : null}
      {bulk ? (
        <BulkDeleteModal
          leads={[...selected.values()]}
          onClose={() => setBulk(false)}
          onDone={(ids) =>
            setSelected((m) => {
              const next = new Map(m);
              for (const id of ids) next.delete(id);
              return next;
            })
          }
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
}: {
  tab: LeadListTab;
  search: string;
  onSearch: (s: string) => void;
  filters: Filters;
  onChange: (patch: Partial<Filters>) => void;
  industries: string[];
}) {
  const [open, setOpen] = useState(false); // phones: the filters fold away behind a button
  const used = filterCount(f);
  const options = f.field === "all" || industries.includes(f.field) ? industries : [f.field, ...industries];
  return (
    <div className="mb-4 flex flex-wrap items-center gap-2" role="search" aria-label="Find leads">
      <label className="relative min-w-0 flex-1 sm:min-w-[220px]">
        <span className="sr-only">Search leads</span>
        <Search size={16} className="pointer-events-none absolute left-3 top-3 text-slate-500" aria-hidden="true" />
        <input type="search" className="fu-field w-full !pl-9" placeholder="Search name or phone" value={search} onChange={(e) => onSearch(e.target.value)} />
      </label>
      <button type="button" className="fu-btn sm:!hidden" aria-expanded={open} aria-controls="fu-filters" onClick={() => setOpen(!open)}>
        <ListFilter size={16} aria-hidden="true" /> Filters{used ? ` (${used})` : ""}
      </button>
      <div id="fu-filters" className={`${open ? "grid" : "hidden"} w-full grid-cols-2 gap-2 sm:flex sm:w-auto sm:flex-wrap`}>
        <select className="fu-field sm:w-[160px]" aria-label="Filter by business type" value={f.field} onChange={(e) => onChange({ field: e.target.value })}>
          <option value="all">Any business</option>
          {options.map((b) => (
            <option key={b}>{b}</option>
          ))}
        </select>
        <select className="fu-field sm:w-[140px]" aria-label="Filter by status" value={f.status} onChange={(e) => onChange({ status: e.target.value as Filters["status"] })}>
          {statusFiltersFor(tab).map((s) => (
            <option key={s.value} value={s.value}>
              {s.label}
            </option>
          ))}
        </select>
        <select className="fu-field sm:w-[136px]" aria-label="Filter by call date" value={f.date} onChange={(e) => onChange({ date: e.target.value as Filters["date"] })}>
          {DATE_FILTERS.map((d) => (
            <option key={d.value} value={d.value}>
              {d.label}
            </option>
          ))}
        </select>
        {f.date === "custom" ? (
          <>
            <input type="date" className="fu-field" aria-label="From date" max={f.to || undefined} value={f.from} onChange={(e) => onChange({ from: e.target.value })} />
            <input type="date" className="fu-field" aria-label="To date" min={f.from || undefined} value={f.to} onChange={(e) => onChange({ to: e.target.value })} />
          </>
        ) : null}
      </div>
    </div>
  );
}

function NoLeads({ tab }: { tab: LeadListTab }) {
  if (tab === "needs_review")
    return (
      <Empty kind="done" title="Nothing needs review">
        Leads without consent evidence, and failed analyses, show up here with the reason.
      </Empty>
    );
  if (tab === "deleted")
    return (
      <Empty kind="done" title="No deleted leads">
        Leads an admin deletes show up here and can be restored.
      </Empty>
    );
  return (
    <Empty kind="leads" title="No interested leads yet">
      Interested customers from AI calls show up here a few minutes after the call ends.
    </Empty>
  );
}

function Pagination({ page, pages, pageSize, total, onPage, onPageSize }: { page: number; pages: number; pageSize: number; total: number; onPage: (p: number) => void; onPageSize: (n: number) => void }) {
  return (
    <nav aria-label="Pages" className="mt-4 flex flex-wrap items-center justify-between gap-3 text-[13px] text-slate-550">
      <span role="status">{total} total</span>
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
        <label className="flex items-center gap-2">
          Rows per page
          <select className="fu-field fu-field-sm" value={pageSize} onChange={(e) => onPageSize(Number(e.target.value))}>
            {[10, 25, 50, 100].map((n) => (
              <option key={n}>{n}</option>
            ))}
          </select>
        </label>
        <div className="flex items-center gap-1">
          <button type="button" className="fu-icon-btn disabled:pointer-events-none disabled:opacity-40" aria-label="Previous page" disabled={page <= 1} onClick={() => onPage(page - 1)}>
            <ChevronLeft size={18} aria-hidden="true" />
          </button>
          <span className="tabular-nums text-ink">
            Page {page} of {pages}
          </span>
          <button type="button" className="fu-icon-btn disabled:pointer-events-none disabled:opacity-40" aria-label="Next page" disabled={page >= pages} onClick={() => onPage(page + 1)}>
            <ChevronRight size={18} aria-hidden="true" />
          </button>
        </div>
      </div>
    </nav>
  );
}

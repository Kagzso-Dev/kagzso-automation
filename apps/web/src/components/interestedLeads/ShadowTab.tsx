// WhatsApp follow-ups → Shadow decisions: what Full auto WOULD have done with each lead (nothing was sent by it), next to
// what a person did: counters, agreement, filters. GET /shadow.

import { useState, type ReactNode } from "react";
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { api } from "../../lib/api";
import {
  ACTION_LABEL,
  DECISION_LABEL,
  filterQuery,
  INTERESTED_LEADS_API,
  INTERESTED_LEADS_KEY,
  type InterestedLeadsConfig,
  type ShadowDecision,
  type ShadowFilters,
  type ShadowRow,
  type ShadowSummary,
} from "../../lib/interestedLeads";
import { Badge, EmptyState, ErrorNote, Spinner, Table, type BadgeTone } from "../ui";
import { ListSearch, NoSearchResults, useListSearch } from "../ListSearch";

const DECISION_TONE: Record<ShadowDecision, BadgeTone> = { would_send: "ok", would_queue: "accent", would_review: "warn" };
const when = (d: string | null | undefined) => (d ? new Date(d).toLocaleString() : "—");

const EMPTY: ShadowFilters = { from: "", to: "", decision: "", field: "", language: "" };

/** `language`: the page's language, "" = every language. */
export function ShadowTab({ config, language }: { config: InterestedLeadsConfig; language: string }) {
  const [filters, setFilters] = useState<ShadowFilters>({ ...EMPTY, language });
  const [page, setPage] = useState(1);
  const pageSize = 25;
  // The search box: the lead's name, business or phone, over every decision (the API searches); a new search → page 1.
  // The counters above the list stay for the filters only.
  const search = useListSearch(() => setPage(1));
  const term = search.term;
  const q = useQuery({
    queryKey: [...INTERESTED_LEADS_KEY, "shadow", filters, page, term],
    queryFn: () =>
      api<{ total: number; items: ShadowRow[]; summary: ShadowSummary }>(
        `${INTERESTED_LEADS_API}/shadow?${filterQuery(filters)}&page=${page}&pageSize=${pageSize}${term ? `&search=${encodeURIComponent(term)}` : ""}`,
      ),
    placeholderData: keepPreviousData,
  });
  const set = (p: Partial<ShadowFilters>) => {
    setFilters((f) => ({ ...f, ...p }));
    setPage(1);
  };
  const d = q.data;
  const fieldsSeen = [...new Set((d?.items ?? []).map((r) => r.field).filter((f): f is string => !!f))];
  return (
    <div className="space-y-4">
      <p className="text-sm text-slate-600">What Full auto would have done with each lead while the mode was Shadow. Nothing here was sent by Full auto: compare it with what a person did.</p>
      {d ? (
        <>
          <div className="grid gap-3 sm:grid-cols-3 lg:grid-cols-6" aria-label="Shadow counters">
            <Stat label="Decisions" value={d.summary.total} />
            <Stat label="Would send" value={d.summary.byDecision.would_send} />
            <Stat label="Would send later" value={d.summary.byDecision.would_queue} sub="sending hours / daily cap" />
            <Stat label="Would hold" value={d.summary.byDecision.would_review} sub="Needs review" />
            <Stat label="Agree with people" value={d.summary.comparison.agree} sub={`${d.summary.comparison.pending} not decided yet`} />
            <Stat label="Disagree" value={d.summary.comparison.disagree} sub={`${d.summary.comparison.wouldSendDismissed} would-send dismissed · ${d.summary.comparison.wouldReviewSent} held but sent`} />
          </div>
          <p className="text-xs text-slate-550" data-testid="il-shadow-progress">
            Shadow run: {d.summary.progress.days} of {d.summary.progress.needDays} days, {d.summary.progress.decisions} of {d.summary.progress.needDecisions} decisions
            {d.summary.progress.ready ? " — enough for Full auto (Phase 2)" : ""}
            {d.summary.progress.running ? " (running)" : d.summary.progress.startedAt ? " (ended)" : " (not started)"}.
          </p>
          <p className="text-xs text-slate-550" data-testid="il-shadow-deleted-note">
            The decision count includes decisions on leads that were later deleted; the list and the counters above leave them out.
          </p>
        </>
      ) : null}
      <div className="flex flex-wrap items-end gap-3">
        <Filter label="From" id="il-from">
          <input id="il-from" type="date" className="input" value={filters.from} onChange={(e) => set({ from: e.target.value })} />
        </Filter>
        <Filter label="To" id="il-to">
          <input id="il-to" type="date" className="input" value={filters.to} onChange={(e) => set({ to: e.target.value })} />
        </Filter>
        <Filter label="Decision" id="il-decision">
          <select id="il-decision" className="input" value={filters.decision} onChange={(e) => set({ decision: e.target.value })}>
            <option value="">Any</option>
            {config.decisions.map((x) => (
              <option key={x} value={x}>
                {DECISION_LABEL[x]}
              </option>
            ))}
          </select>
        </Filter>
        <Filter label="Field" id="il-field">
          <input id="il-field" className="input" list="il-fields-seen" placeholder="Any" value={filters.field} onChange={(e) => set({ field: e.target.value })} />
          <datalist id="il-fields-seen">
            {fieldsSeen.map((f) => (
              <option key={f} value={f} />
            ))}
          </datalist>
        </Filter>
        <Filter label="Language" id="il-lang">
          <select id="il-lang" className="input" value={filters.language} onChange={(e) => set({ language: e.target.value })}>
            <option value="">Any</option>
            {config.languages.map((l) => (
              <option key={l.code} value={l.code}>
                {l.name}
              </option>
            ))}
          </select>
        </Filter>
        <ListSearch value={search.text} onChange={search.setText} label="Search Shadow decisions" placeholder="Search name, business or phone" />
      </div>
      {q.isLoading ? <Spinner /> : q.error ? <ErrorNote error={q.error} /> : !d?.items.length && term ? (
        <NoSearchResults card term={term} onClear={() => search.setText("")}>
          {Object.values(filters).some(Boolean) ? " with these filters." : "."}
        </NoSearchResults>
      ) : !d?.items.length ? (
        <EmptyState title="No Shadow decisions yet">Switch the mode to Shadow in Settings. Each interested lead then gets a decision here, with the reason.</EmptyState>
      ) : (
        <Table head={["Decided", "Contact", "Field / language", "Template", "Confidence", "Full auto would…", "A person…"]}>
          {d.items.map((r) => (
            <tr key={r.id} className="border-b border-line/60 align-top">
              <td className="whitespace-nowrap px-4 py-2 text-xs text-slate-600">{when(r.decidedAt)}</td>
              <td className="px-4 py-2">
                <div className="font-medium text-ink">{r.customerName ?? "—"}</div>
                <div className="text-xs text-slate-550">{r.phone ?? "—"}</div>
              </td>
              <td className="px-4 py-2 text-xs">
                <div>{r.field ?? "—"}</div>
                <div className="text-slate-550">{config.languages.find((x) => x.code === r.language)?.name ?? r.language}</div>
              </td>
              <td className="px-4 py-2 text-xs">{r.templateName ?? "—"}</td>
              <td className="px-4 py-2 text-xs tabular-nums">
                {r.confidence == null ? "—" : r.confidence.toFixed(2)}
                <span className="text-slate-550"> / {r.threshold.toFixed(2)}</span>
              </td>
              <td className="max-w-xs px-4 py-2 text-xs">
                <Badge tone={DECISION_TONE[r.decision]}>{DECISION_LABEL[r.decision]}</Badge>
                <div className="mt-1 text-slate-600">{r.reason}</div>
              </td>
              <td className="px-4 py-2 text-xs">
                <div>{ACTION_LABEL[r.personAction]}</div>
                {r.personTemplateName && r.personAction === "sent" ? <div className="text-slate-550">{r.personTemplateName}</div> : null}
                {r.agreement !== "pending" ? <Badge tone={r.agreement === "agree" ? "ok" : "crit"}>{r.agreement === "agree" ? "Agrees" : "Disagrees"}</Badge> : null}
              </td>
            </tr>
          ))}
        </Table>
      )}
      {d ? <Pager page={page} pageSize={pageSize} total={d.total} onPage={setPage} /> : null}
    </div>
  );
}

function Stat({ label, value, sub }: { label: string; value: ReactNode; sub?: string }) {
  return (
    <div className="rounded-xl border border-line/70 bg-surface p-4 shadow-card">
      <div className="text-[11px] font-semibold uppercase tracking-[0.06em] text-slate-550">{label}</div>
      <div className="mt-1 text-2xl font-semibold tabular-nums text-ink">{value}</div>
      {sub ? <div className="mt-0.5 text-xs text-slate-550">{sub}</div> : null}
    </div>
  );
}

function Filter({ label, id, children }: { label: string; id: string; children: ReactNode }) {
  return (
    <div>
      <label className="label" htmlFor={id}>
        {label}
      </label>
      {children}
    </div>
  );
}

function Pager({ page, pageSize, total, onPage }: { page: number; pageSize: number; total: number; onPage: (p: number) => void }) {
  if (total <= pageSize) return <p className="text-xs text-slate-550">{total} total</p>;
  return (
    <div className="flex items-center justify-between text-xs text-slate-550">
      <span>{total} total</span>
      <span className="flex gap-2">
        <button type="button" className="btn-ghost" disabled={page <= 1} onClick={() => onPage(page - 1)}>
          Previous
        </button>
        <button type="button" className="btn-ghost" disabled={page * pageSize >= total} onClick={() => onPage(page + 1)}>
          Next
        </button>
      </span>
    </div>
  );
}

// LinkedIn Inbox → Log: every action (contact, message or request, status, mode, time, who, error), newest first,
// filterable, with a CSV export of the whole log.

import { useEffect, useState } from "react";
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { api, apiResponse } from "../../lib/api";
import { ACTION_LABEL, LINKEDIN_INBOX_API, type ActionStatus, type InboxAction, type Page } from "../../lib/linkedinInbox";
import { fullNumber } from "../../lib/numberFormat";
import { FILTER_ROW, FILTER_SELECT, SEARCH_INPUT, TABLE_ROW } from "../PageHeader";
import { useToast } from "../toast";
import { Badge, EmptyState, ErrorNote, Spinner, Table, type BadgeTone } from "../ui";

const TONE: Record<ActionStatus, BadgeTone> = { waiting: "warn", queued: "accent", in_progress: "accent", sent: "ok", skipped: "neutral", failed: "crit" };
const PAGE_SIZE = 50;

/** Download the log CSV (signed in, so not a plain link). */
export async function downloadLogCsv(onError: (err: unknown) => void) {
  try {
    const res = await apiResponse(`${LINKEDIN_INBOX_API}/actions/export.csv`);
    if (!res.ok) throw new Error(`Export failed (${res.status})`);
    const blob = await res.blob();
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `linkedin-inbox-log-${new Date().toISOString().slice(0, 10)}.csv`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
  } catch (err) {
    onError(err);
  }
}

export function LogTab() {
  const toast = useToast();
  const [status, setStatus] = useState("");
  const [kind, setKind] = useState("");
  const [search, setSearch] = useState("");
  const [settled, setSettled] = useState("");
  const [page, setPage] = useState(1);
  useEffect(() => {
    const t = window.setTimeout(() => setSettled(search), 300);
    return () => window.clearTimeout(t);
  }, [search]);
  useEffect(() => setPage(1), [status, kind, settled]);
  const params = new URLSearchParams({ page: String(page), pageSize: String(PAGE_SIZE) });
  if (status) params.set("status", status);
  if (kind) params.set("kind", kind);
  if (settled) params.set("search", settled);
  const q = useQuery({
    queryKey: ["automation", "linkedin-inbox", "actions", params.toString()],
    queryFn: () => api<Page<InboxAction>>(`${LINKEDIN_INBOX_API}/actions?${params}`),
    placeholderData: keepPreviousData,
  });
  const pages = Math.max(1, Math.ceil((q.data?.total ?? 0) / PAGE_SIZE));

  return (
    <div>
      <div className={FILTER_ROW}>
        <input className={SEARCH_INPUT} placeholder="Search contact, link or template" value={search} onChange={(e) => setSearch(e.target.value)} aria-label="Search the log" />
        <select className={FILTER_SELECT} value={kind} onChange={(e) => setKind(e.target.value)} aria-label="Action">
          <option value="">Messages and requests</option>
          <option value="dm">Messages</option>
          <option value="request">Connection requests</option>
        </select>
        <select className={FILTER_SELECT} value={status} onChange={(e) => setStatus(e.target.value)} aria-label="Status">
          <option value="">Any status</option>
          {(Object.keys(ACTION_LABEL) as ActionStatus[]).map((s) => (
            <option key={s} value={s}>
              {ACTION_LABEL[s]}
            </option>
          ))}
        </select>
        <button type="button" className="btn-ghost" onClick={() => void downloadLogCsv((err) => toast.fromError(err, "Export failed"))}>
          Export CSV
        </button>
      </div>
      {q.error ? (
        <ErrorNote error={q.error} />
      ) : q.isLoading ? (
        <Spinner />
      ) : !q.data?.items.length ? (
        <EmptyState title="Nothing logged yet">Every message and connection request, sent, skipped or failed, is listed here.</EmptyState>
      ) : (
        <>
          <p className="mb-2 text-sm text-slate-550">{fullNumber.format(q.data.total)} actions</p>
          <Table stickyHeader head={["Contact", "Action", "Status", "Mode", "When", "By", "Error"]}>
            {q.data.items.map((a) => (
              <tr key={a.id} className={TABLE_ROW}>
                <td className="px-4 py-2.5">
                  <a href={a.profileUrl} target="_blank" rel="noopener noreferrer" className="font-medium text-ink hover:underline">
                    {a.contactName}
                  </a>
                  <div className="text-xs text-slate-550">{a.templateName}</div>
                </td>
                <td className="px-4 py-2.5">{a.kind === "dm" ? "Message" : "Request"}</td>
                <td className="px-4 py-2.5">
                  <Badge tone={TONE[a.status]}>{ACTION_LABEL[a.status]}</Badge>
                </td>
                <td className="px-4 py-2.5 text-slate-600">{a.mode === "full_auto" ? "Full auto" : a.mode === "assisted" ? "Assisted" : "—"}</td>
                <td className="whitespace-nowrap px-4 py-2.5 text-xs text-slate-550">{new Date(a.doneAt ?? a.queuedAt).toLocaleString()}</td>
                <td className="px-4 py-2.5 text-xs text-slate-550">{a.doneByEmail ?? "—"}</td>
                <td className="max-w-[18rem] truncate px-4 py-2.5 text-xs text-crit" title={a.error ?? ""}>
                  {a.error ?? ""}
                </td>
              </tr>
            ))}
          </Table>
          {pages > 1 && (
            <div className="mt-3 flex items-center justify-end gap-2 text-sm">
              <button type="button" className="btn-ghost" disabled={page <= 1} onClick={() => setPage(page - 1)}>
                Previous
              </button>
              <span className="text-slate-550">
                Page {page} of {pages}
              </span>
              <button type="button" className="btn-ghost" disabled={page >= pages} onClick={() => setPage(page + 1)}>
                Next
              </button>
            </div>
          )}
        </>
      )}
    </div>
  );
}

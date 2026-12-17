// WhatsApp follow-ups → Opt-outs (migration 0059's page change; ADMINS only). This feature's opt-out list
// (interested_leads_suppressions), the same on every language view: the number MASKED in the list, the full number only
// in the detail; the reason (Opted out / Wrong lead / Do not contact), who added it (none = automatic, an opt-out
// reply to a message) and when. "Remove from opt-out" works with or without a lead for the number: the same removal and
// log as a lead's Remove (restores nothing). GET /opt-outs, GET /opt-outs/:id, POST /opt-outs/:id/remove.

import { useState } from "react";
import { keepPreviousData, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "../../lib/api";
import { INTERESTED_LEADS_API, INTERESTED_LEADS_KEY, SUPPRESSION_LABEL, type OptOutDetail, type OptOutRow, type RemoveOptOutResult, type SuppressionReason } from "../../lib/interestedLeads";
import { useToast } from "../toast";
import { EmptyState, ErrorNote, Modal, Spinner, Table } from "../ui";
import { ListSearch, NoSearchResults, useListSearch } from "../ListSearch";

const when = (d: string | null | undefined) => (d ? new Date(d).toLocaleString() : "—");
const addedBy = (r: Pick<OptOutRow, "addedByEmail">) => r.addedByEmail ?? "Automatic (an opt-out reply)";

export function OptOutsTab() {
  const [page, setPage] = useState(1);
  const [reason, setReason] = useState<"" | SuppressionReason>("");
  const [open, setOpen] = useState<string | null>(null);
  const [removing, setRemoving] = useState<OptOutRow | null>(null);
  const pageSize = 25;
  // The search box: the number (with or without +91) or who added it, over the whole list; a new search → page 1.
  const search = useListSearch(() => setPage(1));
  const term = search.term;
  const q = useQuery({
    queryKey: [...INTERESTED_LEADS_KEY, "opt-outs", reason, page, term],
    queryFn: () =>
      api<{ total: number; items: OptOutRow[] }>(
        `${INTERESTED_LEADS_API}/opt-outs?page=${page}&pageSize=${pageSize}${reason ? `&reason=${reason}` : ""}${term ? `&search=${encodeURIComponent(term)}` : ""}`,
      ),
    placeholderData: keepPreviousData,
  });
  const d = q.data;
  return (
    <div className="space-y-3" data-testid="il-optouts">
      <p className="text-sm text-slate-600">
        Numbers on this opt-out list get no new leads and no WhatsApp follow-up, in every language. Removing a number restores nothing: closed leads stay
        closed and nothing is sent.
      </p>
      <div className="flex flex-wrap items-end gap-3">
        <div>
          <label className="label" htmlFor="il-optout-reason">
            Reason
          </label>
          <select
            id="il-optout-reason"
            className="input max-w-xs"
            value={reason}
            onChange={(e) => {
              setReason(e.target.value as "" | SuppressionReason);
              setPage(1);
            }}
          >
            <option value="">Any</option>
            {(Object.keys(SUPPRESSION_LABEL) as SuppressionReason[]).map((r) => (
              <option key={r} value={r}>
                {SUPPRESSION_LABEL[r]}
              </option>
            ))}
          </select>
        </div>
        <ListSearch value={search.text} onChange={search.setText} label="Search the opt-out list" placeholder="Search phone number" />
      </div>
      {q.isLoading ? (
        <Spinner />
      ) : q.error ? (
        <ErrorNote error={q.error} />
      ) : !d?.items.length && term ? (
        <NoSearchResults card term={term} onClear={() => search.setText("")}>
          {reason ? " with this reason." : "."}
        </NoSearchResults>
      ) : !d?.items.length ? (
        <EmptyState title="The opt-out list is empty">Numbers added with “Add to opt-out”, “Wrong lead” or an opt-out reply show up here.</EmptyState>
      ) : (
        <Table head={["Number", "Reason", "Added by", "When", ""]}>
          {d.items.map((r) => (
            <tr key={r.id} className="border-b border-line/60 align-top" data-testid="il-optout-row">
              <td className="px-4 py-2 font-medium text-ink">{r.phone}</td>
              <td className="px-4 py-2 text-xs">{r.reasonLabel}</td>
              <td className="px-4 py-2 text-xs">{addedBy(r)}</td>
              <td className="whitespace-nowrap px-4 py-2 text-xs text-slate-600">{when(r.addedAt)}</td>
              <td className="whitespace-nowrap px-4 py-2 text-right">
                <button type="button" className="btn-ghost" onClick={() => setOpen(r.id)}>
                  Details
                </button>
                <button type="button" className="btn-ghost ml-2" onClick={() => setRemoving(r)}>
                  Remove from opt-out
                </button>
              </td>
            </tr>
          ))}
        </Table>
      )}
      {d ? (
        <div className="flex items-center justify-between text-xs text-slate-550">
          <span>{d.total} total</span>
          {d.total > pageSize ? (
            <span className="flex gap-2">
              <button type="button" className="btn-ghost" disabled={page <= 1} onClick={() => setPage(page - 1)}>
                Previous
              </button>
              <button type="button" className="btn-ghost" disabled={page * pageSize >= d.total} onClick={() => setPage(page + 1)}>
                Next
              </button>
            </span>
          ) : null}
        </div>
      ) : null}
      {open ? (
        <OptOutDetailModal
          id={open}
          onClose={() => setOpen(null)}
          onRemove={(row) => {
            setOpen(null);
            setRemoving(row);
          }}
        />
      ) : null}
      {removing ? <RemoveModal row={removing} onClose={() => setRemoving(null)} /> : null}
    </div>
  );
}

/** The full number (admins) and the row's note. */
function OptOutDetailModal({ id, onClose, onRemove }: { id: string; onClose: () => void; onRemove: (r: OptOutRow) => void }) {
  const q = useQuery({ queryKey: [...INTERESTED_LEADS_KEY, "opt-out", id], queryFn: () => api<OptOutDetail>(`${INTERESTED_LEADS_API}/opt-outs/${id}`) });
  const d = q.data;
  return (
    <Modal open onClose={onClose} title="Opt-out details">
      {q.isLoading ? (
        <Spinner />
      ) : q.error ? (
        <ErrorNote error={q.error} />
      ) : d ? (
        <div className="space-y-3 text-sm" data-testid="il-optout-detail">
          <dl className="grid grid-cols-[7rem_1fr] gap-y-1">
            <dt className="text-slate-550">Number</dt>
            <dd className="font-medium text-ink" data-testid="il-optout-full-number">
              {d.phone}
            </dd>
            <dt className="text-slate-550">Reason</dt>
            <dd>{d.reasonLabel}</dd>
            <dt className="text-slate-550">Added by</dt>
            <dd>{addedBy(d)}</dd>
            <dt className="text-slate-550">When</dt>
            <dd>{when(d.addedAt)}</dd>
            <dt className="text-slate-550">Note</dt>
            <dd>{d.note ?? "—"}</dd>
            <dt className="text-slate-550">Leads</dt>
            <dd>{d.leads === 0 ? "No lead has this number" : `${d.leads} lead${d.leads === 1 ? "" : "s"} with this number (deleted ones included)`}</dd>
          </dl>
          <div className="flex justify-end gap-2">
            <button type="button" className="btn-ghost" onClick={onClose}>
              Close
            </button>
            <button type="button" className="btn-danger" onClick={() => onRemove(d)}>
              Remove from opt-out
            </button>
          </div>
        </div>
      ) : null}
    </Modal>
  );
}

function RemoveModal({ row, onClose }: { row: OptOutRow; onClose: () => void }) {
  const qc = useQueryClient();
  const toast = useToast();
  const [note, setNote] = useState<string | null>(null);
  const remove = useMutation({
    mutationFn: () => api<RemoveOptOutResult>(`${INTERESTED_LEADS_API}/opt-outs/${row.id}/remove`, { method: "POST", notify: false }),
    onSuccess: (r) => {
      toast.success(`${r.phone} is no longer on the opt-out list`);
      if (r.contactNote) setNote(r.contactNote);
      else onClose();
    },
    onSettled: () => void qc.invalidateQueries({ queryKey: INTERESTED_LEADS_KEY }),
  });
  return (
    <Modal open onClose={onClose} title={`Remove ${row.phone} from the opt-out list?`}>
      <div className="space-y-3 text-sm" data-testid="il-optout-remove">
        {note ? (
          <p className="rounded-md border border-warn/40 bg-warn-soft px-3 py-2 text-warn" data-testid="il-optout-remove-note">
            {note}
          </p>
        ) : (
          <p className="text-slate-600">
            The number (listed as “{row.reasonLabel}”) can get new leads and WhatsApp follow-ups again. Nothing is restored: closed leads stay closed, no tag
            comes back and nothing is sent. Only do this when the customer agreed again.
          </p>
        )}
        {remove.error ? <ErrorNote error={remove.error} /> : null}
        <div className="flex justify-end gap-2">
          <button type="button" className="btn-ghost" onClick={onClose}>
            {note ? "Close" : "Cancel"}
          </button>
          {note ? null : (
            <button type="button" className="btn-danger" disabled={remove.isPending} onClick={() => remove.mutate()}>
              Remove from opt-out list
            </button>
          )}
        </div>
      </div>
    </Modal>
  );
}

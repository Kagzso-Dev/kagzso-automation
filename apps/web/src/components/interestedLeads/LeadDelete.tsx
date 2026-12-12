// WhatsApp follow-ups — the row "…" menu and DELETE (migration 0059, admins only; a SOFT delete). Used by
// InterestedLeadsPage on every language view (/whatsapp-followups and /:lang/whatsapp-followups).
//   RowActionsMenu    the less frequent row actions behind "…" (WhatsApp and Approve stay visible on the row)
//   DeleteLeadModal   name, masked number, status and what a delete does (and does not do); the API's reason when it
//                     is refused (a lead with any message in the send log)
//   BulkDeleteModal   "Delete selected" (at most 50), one result per lead
// Restore lives on the Deleted tab (InterestedLeadsPage).

import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { maskPhone } from "@dispatch/shared";
import { api } from "../../lib/api";
import { BULK_DELETE_MAX, DELETE_EFFECT_TEXT, INTERESTED_LEADS_API, INTERESTED_LEADS_KEY, STATUS_LABEL, type BulkDeleteResult, type Lead } from "../../lib/interestedLeads";
import { useToast } from "../toast";
import { ErrorNote, Modal } from "../ui";

export interface RowAction {
  label: string;
  onSelect: () => void;
  danger?: boolean;
  title?: string;
}

/** The "…" button and its menu. The menu is fixed to the screen, so the table's scroll box never cuts it off. */
export function RowActionsMenu({ label, actions }: { label: string; actions: RowAction[] }) {
  const [open, setOpen] = useState(false);
  const [pos, setPos] = useState<{ top: number; right: number } | null>(null);
  const button = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (!open || !button.current) return;
    const r = button.current.getBoundingClientRect();
    setPos({ top: r.bottom + 4, right: Math.max(8, window.innerWidth - r.right) });
  }, [open]);
  useEffect(() => {
    if (!open) return;
    const close = () => setOpen(false);
    const onDown = (e: MouseEvent) => {
      if (!menu.current?.contains(e.target as Node) && !button.current?.contains(e.target as Node)) close();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        close();
        button.current?.focus();
      }
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    window.addEventListener("resize", close);
    window.addEventListener("scroll", close, true);
    menu.current?.querySelector<HTMLButtonElement>('[role="menuitem"]')?.focus();
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
      window.removeEventListener("resize", close);
      window.removeEventListener("scroll", close, true);
    };
  }, [open]);
  if (!actions.length) return null;
  return (
    <>
      <button ref={button} type="button" className="btn-ghost ml-2 px-2" aria-label={label} title={label} aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen((o) => !o)}>
        …
      </button>
      {open ? (
        <div
          ref={menu}
          role="menu"
          aria-label={label}
          className="fixed z-50 min-w-[12rem] rounded-lg border border-line bg-surface py-1 text-left shadow-card"
          style={pos ? { top: pos.top, right: pos.right } : undefined}
        >
          {actions.map((a) => (
            <button
              key={a.label}
              type="button"
              role="menuitem"
              title={a.title}
              className={`block w-full px-3 py-1.5 text-left text-sm hover:bg-surface-muted ${a.danger ? "text-crit" : "text-ink"}`}
              onClick={() => {
                setOpen(false);
                a.onSelect();
              }}
            >
              {a.label}
            </button>
          ))}
        </div>
      ) : null}
    </>
  );
}

/** The number as the API logs it: masked (+91******0001). */
export const maskedNumber = (l: Pick<Lead, "waPhone" | "phone">) => maskPhone(l.waPhone ? `+${l.waPhone}` : l.phone);
const statusText = (l: Lead) => STATUS_LABEL[l.status] ?? l.status;

/** "Delete" (admins): the confirmation dialog. */
export function DeleteLeadModal({ lead, onClose }: { lead: Lead; onClose: () => void }) {
  const qc = useQueryClient();
  const toast = useToast();
  const who = lead.customerName ?? "No name";
  const del = useMutation({
    mutationFn: () => api(`${INTERESTED_LEADS_API}/leads/${lead.id}/delete`, { method: "POST", notify: false }),
    onSuccess: () => {
      toast.success(`${who} deleted — an admin can restore it from the Deleted tab`);
      onClose();
    },
    onSettled: () => void qc.invalidateQueries({ queryKey: INTERESTED_LEADS_KEY }),
  });
  return (
    <Modal open onClose={onClose} title="Delete this lead?">
      <div className="space-y-3 text-sm" data-testid="il-delete-dialog">
        <dl className="grid grid-cols-[6rem_1fr] gap-y-1">
          <dt className="text-slate-550">Contact</dt>
          <dd className="text-ink" data-testid="il-delete-name">
            {who}
          </dd>
          <dt className="text-slate-550">Number</dt>
          <dd className="text-ink" data-testid="il-delete-number">
            {maskedNumber(lead)}
          </dd>
          <dt className="text-slate-550">Status</dt>
          <dd className="text-ink" data-testid="il-delete-status">
            {statusText(lead)}
          </dd>
        </dl>
        <p className="text-slate-600" data-testid="il-delete-effect">
          {DELETE_EFFECT_TEXT}
        </p>
        {lead.sentBy ? (
          <p className="rounded-md border border-warn/40 bg-warn-soft px-3 py-2 text-warn" data-testid="il-delete-has-send">
            This lead has a WhatsApp message in the follow-ups send log, so it can't be deleted: its message history must stay visible.
          </p>
        ) : null}
        {del.error ? (
          <div data-testid="il-delete-error">
            <ErrorNote error={del.error} />
          </div>
        ) : null}
        <div className="flex justify-end gap-2">
          <button type="button" className="btn-ghost" onClick={onClose}>
            Cancel
          </button>
          <button type="button" className="btn-danger" disabled={del.isPending} onClick={() => del.mutate()}>
            Delete
          </button>
        </div>
      </div>
    </Modal>
  );
}

/** "Delete selected" (admins, at most BULK_DELETE_MAX): one result per lead; refused ones listed with their reason. */
export function BulkDeleteModal({ leads, onClose, onDone }: { leads: Lead[]; onClose: () => void; onDone: (deletedIds: string[]) => void }) {
  const qc = useQueryClient();
  const toast = useToast();
  const [result, setResult] = useState<BulkDeleteResult | null>(null);
  const del = useMutation({
    mutationFn: () => api<BulkDeleteResult>(`${INTERESTED_LEADS_API}/leads/bulk-delete`, { method: "POST", json: { ids: leads.map((l) => l.id) }, notify: false }),
    onSuccess: (r) => {
      onDone(r.results.filter((x) => x.ok).map((x) => x.id));
      if (r.refused) setResult(r);
      else {
        toast.success(`${r.deleted} lead${r.deleted === 1 ? "" : "s"} deleted — an admin can restore them from the Deleted tab`);
        onClose();
      }
    },
    onSettled: () => void qc.invalidateQueries({ queryKey: INTERESTED_LEADS_KEY }),
  });
  const nameOf = (id: string) => {
    const l = leads.find((x) => x.id === id);
    return l ? `${l.customerName ?? "No name"} (${maskedNumber(l)})` : id;
  };
  const over = leads.length > BULK_DELETE_MAX;
  return (
    <Modal open onClose={onClose} title={`Delete ${leads.length} selected lead${leads.length === 1 ? "" : "s"}?`}>
      <div className="space-y-3 text-sm" data-testid="il-bulk-delete-dialog">
        {result ? (
          <div data-testid="il-bulk-result">
            <p className="text-ink">
              {result.deleted} deleted, {result.refused} not deleted:
            </p>
            <ul className="mt-1 space-y-1 text-slate-600">
              {result.results
                .filter((r) => !r.ok)
                .map((r) => (
                  <li key={r.id} data-testid="il-bulk-refused">
                    {nameOf(r.id)}: {r.error}
                  </li>
                ))}
            </ul>
          </div>
        ) : (
          <>
            <ul className="max-h-48 space-y-0.5 overflow-y-auto text-slate-600">
              {leads.map((l) => (
                <li key={l.id}>
                  {l.customerName ?? "No name"} · {maskedNumber(l)} · {statusText(l)}
                </li>
              ))}
            </ul>
            <p className="text-slate-600">{DELETE_EFFECT_TEXT}. A lead with a message in the send log is not deleted.</p>
            {over ? <p className="text-crit">At most {BULK_DELETE_MAX} leads can be deleted at a time.</p> : null}
          </>
        )}
        {del.error ? <ErrorNote error={del.error} /> : null}
        <div className="flex justify-end gap-2">
          <button type="button" className="btn-ghost" onClick={onClose}>
            {result ? "Close" : "Cancel"}
          </button>
          {result ? null : (
            <button type="button" className="btn-danger" disabled={del.isPending || over || !leads.length} onClick={() => del.mutate()}>
              Delete {leads.length}
            </button>
          )}
        </div>
      </div>
    </Modal>
  );
}

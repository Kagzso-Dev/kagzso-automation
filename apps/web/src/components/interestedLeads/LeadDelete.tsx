// WhatsApp follow-ups — DELETE (migration 0059, admins only; a SOFT delete). Used by components/followups/LeadsTab on
// every language view (/whatsapp-followups and /:lang/whatsapp-followups).
//   DeleteLeadModal   name, masked number, status and what a delete does (and does not do); the API's reason when it
//                     is refused (a lead with any message in the send log)
//   BulkDeleteModal   "Delete selected" (at most 50), one result per lead
// Restore lives on the Deleted tab.

import { useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { maskPhone } from "@dispatch/shared";
import { t } from "../../i18n";
import { api } from "../../lib/api";
import { BULK_DELETE_MAX, INTERESTED_LEADS_API, INTERESTED_LEADS_KEY, STATUS_LABEL, type BulkDeleteResult, type Lead } from "../../lib/interestedLeads";
import { useToast } from "../toast";
import { ErrorNote, Modal } from "../ui";

/** The number as the API logs it: masked (+91******0001). */
export const maskedNumber = (l: Pick<Lead, "waPhone" | "phone">) => maskPhone(l.waPhone ? `+${l.waPhone}` : l.phone);
const statusText = (l: Lead) => STATUS_LABEL[l.status] ?? l.status;

/** "Delete" (admins): the confirmation dialog. */
export function DeleteLeadModal({ lead, onClose }: { lead: Lead; onClose: () => void }) {
  const qc = useQueryClient();
  const toast = useToast();
  const who = lead.customerName ?? t("common.noName");
  const del = useMutation({
    mutationFn: () => api(`${INTERESTED_LEADS_API}/leads/${lead.id}/delete`, { method: "POST", notify: false }),
    onSuccess: () => {
      toast.success(t("remove.done", { name: who }));
      onClose();
    },
    onSettled: () => void qc.invalidateQueries({ queryKey: INTERESTED_LEADS_KEY }),
  });
  return (
    <Modal open onClose={onClose} title={t("remove.title")}>
      <div className="space-y-3 text-sm" data-testid="il-delete-dialog">
        <dl className="grid grid-cols-[6rem_1fr] gap-y-1">
          <dt className="text-slate-550">{t("remove.contact")}</dt>
          <dd className="text-ink" data-testid="il-delete-name">
            {who}
          </dd>
          <dt className="text-slate-550">{t("remove.number")}</dt>
          <dd className="text-ink" data-testid="il-delete-number">
            {maskedNumber(lead)}
          </dd>
          <dt className="text-slate-550">{t("remove.status")}</dt>
          <dd className="text-ink" data-testid="il-delete-status">
            {statusText(lead)}
          </dd>
        </dl>
        <p className="text-slate-600" data-testid="il-delete-effect">
          {t("remove.effect")}
        </p>
        {lead.sentBy ? (
          <p className="rounded-md border border-warn/40 bg-warn-soft px-3 py-2 text-warn" data-testid="il-delete-has-send">
            {t("remove.hasMessage")}
          </p>
        ) : null}
        {del.error ? (
          <div data-testid="il-delete-error">
            <ErrorNote error={del.error} />
          </div>
        ) : null}
        <div className="flex justify-end gap-2">
          <button type="button" className="btn-ghost" onClick={onClose}>
            {t("common.cancel")}
          </button>
          <button type="button" className="btn-danger" disabled={del.isPending} onClick={() => del.mutate()}>
            {t("common.delete")}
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
        toast.success(t("remove.bulkDone", { count: r.deleted }));
        onClose();
      }
    },
    onSettled: () => void qc.invalidateQueries({ queryKey: INTERESTED_LEADS_KEY }),
  });
  const nameOf = (id: string) => {
    const l = leads.find((x) => x.id === id);
    return l ? `${l.customerName ?? t("common.noName")} (${maskedNumber(l)})` : id;
  };
  const over = leads.length > BULK_DELETE_MAX;
  return (
    <Modal open onClose={onClose} title={t("remove.bulkTitle", { count: leads.length })}>
      <div className="space-y-3 text-sm" data-testid="il-bulk-delete-dialog">
        {result ? (
          <div data-testid="il-bulk-result">
            <p className="text-ink">
              {t("remove.bulkResult", { deleted: result.deleted, refused: result.refused })}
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
                  {l.customerName ?? t("common.noName")} · {maskedNumber(l)} · {statusText(l)}
                </li>
              ))}
            </ul>
            <p className="text-slate-600">{t("remove.bulkEffect", { effect: t("remove.effect") })}</p>
            {over ? <p className="text-crit">{t("remove.bulkMax", { max: BULK_DELETE_MAX })}</p> : null}
          </>
        )}
        {del.error ? <ErrorNote error={del.error} /> : null}
        <div className="flex justify-end gap-2">
          <button type="button" className="btn-ghost" onClick={onClose}>
            {result ? t("common.close") : t("common.cancel")}
          </button>
          {result ? null : (
            <button type="button" className="btn-danger" disabled={del.isPending || over || !leads.length} onClick={() => del.mutate()}>
              {t("remove.bulkConfirm", { total: leads.length })}
            </button>
          )}
        </div>
      </div>
    </Modal>
  );
}

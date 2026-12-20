// "Remove from opt-out list" (admins only): takes this lead's number off the Interested leads opt-out list.
// Restores nothing — its leads, tag and messages stay as they are. When the opt-out had set the WhatsApp contact to
// Unsubscribed (INTERESTED_LEADS_OPTOUT_UNSUBSCRIBES), the contact stays Unsubscribed and the note says to set it back
// by hand in WhatsApp Contacts. POST /api/interested-leads/leads/:id/remove-opt-out.
import { useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { t } from "../../i18n";
import { api } from "../../lib/api";
import { INTERESTED_LEADS_API, INTERESTED_LEADS_KEY, SUPPRESSION_LABEL, type Lead, type RemoveOptOutResult } from "../../lib/interestedLeads";
import { useToast } from "../toast";
import { ErrorNote, Modal } from "../ui";

export function RemoveOptOutModal({ lead, onClose }: { lead: Lead; onClose: () => void }) {
  const qc = useQueryClient();
  const toast = useToast();
  const [note, setNote] = useState<string | null>(null);
  const who = lead.customerName ?? lead.phone;
  const remove = useMutation({
    mutationFn: () => api<RemoveOptOutResult>(`${INTERESTED_LEADS_API}/leads/${lead.id}/remove-opt-out`, { method: "POST", notify: false }),
    onSuccess: (r) => {
      toast.success(t("unlist.done", { name: who }));
      if (r.contactNote) setNote(r.contactNote);
      else onClose();
    },
    onSettled: () => void qc.invalidateQueries({ queryKey: INTERESTED_LEADS_KEY }),
  });
  return (
    <Modal open onClose={onClose} title={t("unlist.title", { name: who })}>
      <div className="space-y-3 text-sm" data-testid="il-remove-optout">
        {note ? (
          <p className="rounded-md border border-warn/40 bg-warn-soft px-3 py-2 text-warn" data-testid="il-remove-optout-note">
            {note}
          </p>
        ) : (
          <p className="text-slate-600">
            {lead.suppressed
              ? t("unlist.bodyListed", { number: lead.waPhone ?? lead.phone, reason: SUPPRESSION_LABEL[lead.suppressed] })
              : t("unlist.body", { number: lead.waPhone ?? lead.phone })}
          </p>
        )}
        {remove.error ? <ErrorNote error={remove.error} /> : null}
        <div className="flex justify-end gap-2">
          <button type="button" className="btn-ghost" onClick={onClose}>
            {note ? t("common.close") : t("common.cancel")}
          </button>
          {note ? null : (
            <button type="button" className="btn-danger" disabled={remove.isPending} onClick={() => remove.mutate()}>
              {t("unlist.confirm")}
            </button>
          )}
        </div>
      </div>
    </Modal>
  );
}

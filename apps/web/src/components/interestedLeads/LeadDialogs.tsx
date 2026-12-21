// WhatsApp follow-ups: what a lead's consent looks like, and the dialogs a lead's actions open. They call the API.
//   ConsentState   the evidence, "Said no to WhatsApp", no consent, or a stop request with its Do not call state (undo)
//   SendModal      Phase C's send modal (components/callFollowups/SendModal) with the evidence or the transcript tick boxes
//   ApproveModal   a real interested lead with consent → WhatsApp Contacts with its tag. Nothing is sent
//   FlagModal      "Add to opt-out" / "Wrong lead"

import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { t } from "../../i18n";
import { formatDateTime } from "../../i18n/format";
import { api } from "../../lib/api";
import { INTERESTED_LEADS_API, INTERESTED_LEADS_KEY, type ConsentEvidence, type Lead, type TranscriptLine, type UndoDoNotCallResult } from "../../lib/interestedLeads";
import { FollowUpSendModal } from "../callFollowups/SendModal";
import { useConfirm } from "../confirm";
import { useToast } from "../toast";
import { ErrorNote, Modal, Spinner } from "../ui";

const when = (d: string | null | undefined) => (d ? formatDateTime(d) : "—");

/* ================================================================== consent evidence */

/**
 * 0058: "Said no to WhatsApp" only when the customer really said no; a stop request on the call shows its line;
 * otherwise no consent (a person may confirm it with the call's lines when WhatsApp was offered), or the evidence.
 */
export function ConsentState({ lead: l, canUndo = false, open = false }: { lead: Lead; canUndo?: boolean; /** The evidence lines already unfolded. */ open?: boolean }) {
  if (l.stopRequested)
    return (
      <div>
        <div className="text-crit" data-testid="il-consent-state">
          {l.stopLine ? t("consent.stopLine", { line: l.stopLine }) : t("consent.stop")}
        </div>
        <StopDoNotCall lead={l} canUndo={canUndo} />
      </div>
    );
  if (l.whatsappConsent !== false || l.consent.lines.length) return <Evidence consent={l.consent} confirmed={l.consentConfirmed} open={open} />;
  if (l.whatsappDeclined === true)
    return (
      <span className="text-crit" data-testid="il-consent-state">
        {t("consent.declined")}
      </span>
    );
  return (
    <span className="text-warn" data-testid="il-consent-state">
      {l.canOverrideConsent ? t("consent.noneOffered") : t("consent.none")}
    </span>
  );
}

/**
 * A stop request and the call's AI Call Customer: Do not call set (admins may undo it), undone, or not set — and when
 * nothing was set, the step a person must take (a stop request alone does not stop AI calls).
 */
function StopDoNotCall({ lead, canUndo }: { lead: Lead; canUndo: boolean }) {
  const qc = useQueryClient();
  const toast = useToast();
  const confirm = useConfirm();
  const d = lead.doNotCall;
  const undo = useMutation({
    mutationFn: () => api<UndoDoNotCallResult>(`${INTERESTED_LEADS_API}/leads/${lead.id}/undo-do-not-call`, { method: "POST", notify: false }),
    onSuccess: (r) =>
      toast.success(t(r.stillOnDoNotCallList ? "doNotCall.undoDoneStillListed" : "doNotCall.undoDone", { stage: r.restoredStage.replace(/_/g, " ").toLowerCase() })),
    onError: (err) => toast.fromError(err),
    onSettled: () => void qc.invalidateQueries({ queryKey: INTERESTED_LEADS_KEY }),
  });
  if (d?.state === "set")
    return (
      <div className="text-slate-600" data-testid="il-dnc-state">
        {t("doNotCall.set", { when: when(d.at) })}
        {canUndo ? (
          <button
            type="button"
            className="btn-ghost ml-2 py-0.5 text-xs"
            disabled={undo.isPending}
            onClick={async () => {
              if (
                await confirm({
                  title: t("doNotCall.undoTitle"),
                  body: t("doNotCall.undoBody"),
                  confirmText: t("doNotCall.undo"),
                })
              )
                undo.mutate();
            }}
          >
            {t("doNotCall.undo")}
          </button>
        ) : null}
      </div>
    );
  if (d?.state === "undone")
    return (
      <div className="text-slate-600" data-testid="il-dnc-state">
        {t("doNotCall.undone", { name: d.byEmail ?? t("common.anAdmin"), when: when(d.at) })}
      </div>
    );
  return (
    <div className="text-slate-600" data-testid="il-dnc-state">
      {d?.state === "not_set" && d.detail ? `${d.detail} ` : ""}
      {t("doNotCall.notSet")}
    </div>
  );
}

function Evidence({ consent, confirmed, open = false }: { consent: ConsentEvidence; confirmed?: Lead["consentConfirmed"]; open?: boolean }) {
  if (!consent.lines.length) return <span className="text-crit">{t("consent.noEvidence")}</span>;
  const source = consent.source === "person" ? t("consent.tickedBy", { name: consent.byEmail ?? t("common.aPerson") }) : t("consent.foundByAi");
  return (
    <details open={open}>
      <summary className="cursor-pointer text-ok">{t("consent.evidence", { count: consent.lines.length })}</summary>
      <ul className="mt-1 space-y-0.5 italic text-slate-600">
        {consent.lines.map((l, i) => (
          <li key={i}>“{l}”</li>
        ))}
      </ul>
      <p className="mt-1 text-slate-550">
        {t("consent.callRef", { id: consent.callId ?? "—" })} · {when(consent.at)} · {consent.savedAt ? t("consent.sourceSaved", { source, when: when(consent.savedAt) }) : source}
      </p>
      {confirmed ? (
        <p className="mt-1 text-slate-600" data-testid="il-consent-confirmed">
          {t("consent.confirmedBy", { name: confirmed.byEmail ?? t("common.aPerson"), when: when(confirmed.at), text: t("consent.confirmText") })}
        </p>
      ) : null}
    </details>
  );
}

/* ================================================================== dialogs */

/** The transcript with tick boxes, to give consent evidence by hand (at least one customer line). */
function ConsentPicker({
  leadId,
  ticked,
  onTicked,
  confirmed,
  onConfirmed,
}: {
  leadId: string;
  ticked: number[];
  onTicked: (ticked: number[], customer: boolean) => void;
  confirmed: boolean;
  onConfirmed: (confirmed: boolean) => void;
}) {
  const transcript = useQuery({
    queryKey: [...INTERESTED_LEADS_KEY, "transcript", leadId],
    queryFn: () => api<{ lines: TranscriptLine[] }>(`${INTERESTED_LEADS_API}/leads/${leadId}/transcript`),
    retry: false,
  });
  const lines = transcript.data?.lines ?? [];
  const toggle = (i: number) => {
    const next = ticked.includes(i) ? ticked.filter((x) => x !== i) : [...ticked, i];
    onTicked(next, lines.some((l) => next.includes(l.index) && l.speaker === "customer"));
  };
  return (
    <fieldset className="space-y-1 rounded-lg border border-warn/40 bg-warn-soft px-3 py-2">
      <legend className="px-1 text-sm font-semibold text-ink">{t("consent.pick")}</legend>
      <p className="text-xs font-semibold text-warn" data-testid="il-pick-warning">
        {t("stages.pickWarning")}
      </p>
      {transcript.isLoading ? <Spinner /> : transcript.error ? <ErrorNote error={transcript.error} /> : null}
      <div className="max-h-64 space-y-0.5 overflow-y-auto">
        {lines.map((l) => (
          <label key={l.index} className={`flex items-start gap-2 text-xs ${l.speaker === "customer" ? "text-ink" : "text-slate-550"}`}>
            <input type="checkbox" className="mt-0.5" checked={ticked.includes(l.index)} onChange={() => toggle(l.index)} />
            <span>{l.text}</span>
          </label>
        ))}
      </div>
      <p className="text-xs text-slate-600">{t("consent.pickHint")}</p>
      {ticked.length ? (
        <label className="flex items-start gap-2 text-xs font-medium text-ink">
          <input type="checkbox" className="mt-0.5" data-testid="il-consent-confirm" checked={confirmed} onChange={(e) => onConfirmed(e.target.checked)} />
          <span>{t("consent.confirmText")}</span>
        </label>
      ) : null}
    </fieldset>
  );
}

/** "Approve" (admins): a real interested lead with consent → WhatsApp Contacts with its tag. Nothing is sent. */
export function ApproveModal({ lead, onClose }: { lead: Lead; onClose: () => void }) {
  const qc = useQueryClient();
  const toast = useToast();
  const needsLines = lead.consent.lines.length === 0;
  const [ticked, setTicked] = useState<number[]>([]);
  const [customerTicked, setCustomerTicked] = useState(false);
  const [confirmed, setConfirmed] = useState(false);
  const approve = useMutation({
    mutationFn: () =>
      api<Lead>(`${INTERESTED_LEADS_API}/leads/${lead.id}/approve`, { method: "POST", json: needsLines ? { consentLines: ticked, consentConfirmed: confirmed } : {}, notify: false }),
    onSuccess: (l) => {
      toast.success(l.contact.result === "skipped" ? t("approve.doneNotAdded", { note: l.contact.note ?? "" }) : t("approve.done", { name: lead.customerName ?? lead.phone }));
      onClose();
    },
    onSettled: () => void qc.invalidateQueries({ queryKey: INTERESTED_LEADS_KEY }),
  });
  return (
    <Modal open onClose={onClose} title={t("approve.title", { name: lead.customerName ?? lead.phone })}>
      <div className="space-y-3 text-sm">
        <p className="text-slate-600">
          {t("approve.body", { field: lead.field ?? "Other" })}
        </p>
        {needsLines ? (
          <ConsentPicker
            leadId={lead.id}
            ticked={ticked}
            onTicked={(t, c) => {
              setTicked(t);
              setCustomerTicked(c);
            }}
            confirmed={confirmed}
            onConfirmed={setConfirmed}
          />
        ) : (
          <div className="text-xs">
            <Evidence consent={lead.consent} confirmed={lead.consentConfirmed} />
          </div>
        )}
        {approve.error ? <ErrorNote error={approve.error} /> : null}
        <div className="flex justify-end gap-2">
          <button type="button" className="btn-ghost" onClick={onClose}>
            {t("common.cancel")}
          </button>
          <button type="button" className="btn-primary" disabled={(needsLines && (!customerTicked || !confirmed)) || approve.isPending} onClick={() => approve.mutate()}>
            {t("common.approve")}
          </button>
        </div>
      </div>
    </Modal>
  );
}

/** "Add to opt-out" / "Wrong lead" (admins and editors). */
export function FlagModal({ lead, kind, unsubscribes = false, onClose }: { lead: Lead; kind: "opt-out" | "wrong-lead"; unsubscribes?: boolean; onClose: () => void }) {
  const qc = useQueryClient();
  const toast = useToast();
  const [reason, setReason] = useState<"opted_out" | "do_not_contact">("opted_out");
  const [note, setNote] = useState("");
  const who = lead.customerName ?? lead.phone;
  const flag = useMutation({
    mutationFn: () =>
      api(`${INTERESTED_LEADS_API}/leads/${lead.id}/${kind}`, { method: "POST", json: kind === "opt-out" ? { reason, note: note.trim() || null } : { note: note.trim() || null }, notify: false }),
    onSuccess: () => {
      toast.success(t(kind === "opt-out" ? "flag.optOutDone" : "flag.wrongDone", { name: who }));
      onClose();
    },
    onSettled: () => void qc.invalidateQueries({ queryKey: INTERESTED_LEADS_KEY }),
  });
  return (
    <Modal open onClose={onClose} title={t(kind === "opt-out" ? "flag.optOutTitle" : "flag.wrongTitle", { name: who })}>
      <div className="space-y-3 text-sm">
        <p className="text-slate-600">
          {kind === "wrong-lead" ? `${t("flag.wrongBody")} ` : ""}
          {t("flag.body", { number: lead.waPhone ?? lead.phone })}{" "}
          {kind === "opt-out" && reason === "opted_out" && unsubscribes ? t("flag.unsubscribes") : t("flag.contactKept")}
        </p>
        {kind === "opt-out" ? (
          <div>
            <label className="label" htmlFor="il-optout-reason">
              {t("flag.reason")}
            </label>
            <select id="il-optout-reason" className="input" value={reason} onChange={(e) => setReason(e.target.value as typeof reason)}>
              <option value="opted_out">{t("flag.reasonOptedOut")}</option>
              <option value="do_not_contact">{t("suppression.do_not_contact")}</option>
            </select>
          </div>
        ) : null}
        <div>
          <label className="label" htmlFor="il-flag-note">
            {t("flag.note")}
          </label>
          <input id="il-flag-note" className="input" maxLength={300} value={note} onChange={(e) => setNote(e.target.value)} />
        </div>
        {flag.error ? <ErrorNote error={flag.error} /> : null}
        <div className="flex justify-end gap-2">
          <button type="button" className="btn-ghost" onClick={onClose}>
            {t("common.cancel")}
          </button>
          <button type="button" className="btn-danger" disabled={flag.isPending} onClick={() => flag.mutate()}>
            {kind === "opt-out" ? t("action.addOptOut") : t("flag.markWrong")}
          </button>
        </div>
      </div>
    </Modal>
  );
}

/** Phase C: the "WhatsApp" modal (components/callFollowups/SendModal), with this page's consent evidence / tick-boxes. */
export function SendModal({ lead, onClose }: { lead: Lead; onClose: () => void }) {
  const needsLines = lead.consent.lines.length === 0;
  const [ticked, setTicked] = useState<number[]>([]);
  const [customerTicked, setCustomerTicked] = useState(false);
  const [confirmed, setConfirmed] = useState(false);
  return (
    <FollowUpSendModal
      lead={lead}
      onClose={onClose}
      consentLines={needsLines ? ticked : undefined}
      consentConfirmed={needsLines ? confirmed : undefined}
      consentReady={!needsLines || (customerTicked && confirmed)}
      consent={
        needsLines ? (
          <ConsentPicker
            leadId={lead.id}
            ticked={ticked}
            onTicked={(t, c) => {
              setTicked(t);
              setCustomerTicked(c);
            }}
            confirmed={confirmed}
            onConfirmed={setConfirmed}
          />
        ) : (
          <div className="text-xs">
            <Evidence consent={lead.consent} confirmed={lead.consentConfirmed} />
          </div>
        )
      }
    />
  );
}

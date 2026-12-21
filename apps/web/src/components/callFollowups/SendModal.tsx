// Call follow-ups, Phase C — the "WhatsApp" modal on a lead row (admins). The matched template COPY and the first
// suggested listing are pre-selected; a person can pick another copy of the call's language and ONE listing (the
// suggestions first — one listing per message, no carousel). Picking another industry (0063) loads its template. The preview shows the message exactly as it will be
// sent (the listing's photo as a link in the text) and every rule that blocks it now, with the reason. The server
// checks every rule again when Send is clicked (Meta's approval asked fresh) and queues the message on the existing
// WhatsApp queue.
//
// The consent tick-boxes (when the lead has no saved evidence) come from the page, as `consent`.

import { useEffect, useState, type ReactNode } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { labels, t } from "../../i18n";
import { api } from "../../lib/api";
import { CALL_FOLLOWUPS_API, CALL_FOLLOWUPS_KEY, listingLine, type SendOptions, type SendPreview } from "../../lib/callFollowups";
import { INTERESTED_LEADS_KEY, type Lead } from "../../lib/interestedLeads";
import { useEarlierMessages } from "../followups/EarlierMessages";
import { IndustrySelect } from "../followups/industry";
import { reasonText, stageName } from "../followups/leads";
import { useToast } from "../toast";
import { ErrorNote, Modal, Spinner } from "../ui";

/** How the industry was found (0058 adds the business named on the call, and its conflict with the contact record). */
const MATCHED_BY_TEXT: Record<string, string> = labels("sendDialog.matchedBy", ["business", "topic", "stated", "stated_conflict", "person"]);

function copyLabel(c: SendOptions["copies"][number]): string {
  const name = t(c.kind === "company" ? "sendDialog.copyCompany" : "sendDialog.copyIndustry", { name: c.name });
  return c.usable ? name : t("sendDialog.cantSend", { name });
}

export function FollowUpSendModal({
  lead,
  onClose,
  consent,
  consentLines,
  consentConfirmed,
  consentReady,
}: {
  lead: Lead;
  onClose: () => void;
  /** The saved evidence, or the transcript tick-boxes when there is none. */
  consent: ReactNode;
  /** The ticked transcript lines (only when the lead has no saved evidence). */
  consentLines?: number[];
  /** "I confirm this line shows the customer agreed to WhatsApp" ticked (sent with the ticked lines). */
  consentConfirmed?: boolean;
  /** Saved evidence, or at least one customer line ticked. */
  consentReady: boolean;
}) {
  const qc = useQueryClient();
  const toast = useToast();
  const options = useQuery({
    queryKey: [...CALL_FOLLOWUPS_KEY, "send-options", lead.id],
    queryFn: () => api<SendOptions>(`${CALL_FOLLOWUPS_API}/leads/${lead.id}/send-options`),
    retry: false,
  });
  const [copyId, setCopyId] = useState<string>("");
  const [listingId, setListingId] = useState<string>("");
  useEffect(() => {
    if (!options.data) return;
    setCopyId(options.data.copyId ?? "");
    setListingId(options.data.listingId ?? "");
  }, [options.data]);

  const body = { copyId: copyId || null, listingId: listingId || null, ...(consentLines ? { consentLines, consentConfirmed: !!consentConfirmed } : {}) };
  const preview = useQuery({
    queryKey: [...CALL_FOLLOWUPS_KEY, "preview", lead.id, body],
    queryFn: () => api<SendPreview>(`${CALL_FOLLOWUPS_API}/leads/${lead.id}/preview`, { method: "POST", json: body, notify: false }),
    enabled: !!options.data,
    retry: false,
  });
  const send = useMutation({
    mutationFn: () => api<Lead>(`${CALL_FOLLOWUPS_API}/leads/${lead.id}/send`, { method: "POST", json: body, notify: false }),
    onSuccess: () => {
      toast.success(t("sendDialog.queued", { name: lead.customerName ?? lead.phone }));
      onClose();
    },
    onSettled: () => {
      void qc.invalidateQueries({ queryKey: INTERESTED_LEADS_KEY });
      void qc.invalidateQueries({ queryKey: CALL_FOLLOWUPS_KEY });
    },
  });

  const o = options.data;
  const copy = o?.copies.find((c) => c.id === copyId) ?? null;
  // A copy made for one listing always sends that listing.
  const fixedListing = copy?.listingId ?? null;
  const p = preview.data;
  const blocks = p?.blocks ?? [];
  // Only the same-template block: the button still opens the popup, which says so and lists what was sent.
  const sameTemplate = blocks.length === 1 && blocks[0]!.code === "duplicate_template";
  const earlier = useEarlierMessages();
  if (earlier.popup) return earlier.popup;
  return (
    <Modal open onClose={onClose} title={t("sendDialog.title", { name: lead.customerName ?? lead.phone })} wide>
      <div className="space-y-3 text-sm" data-testid="cf-send-modal">
        {options.isLoading ? <Spinner /> : options.error ? <ErrorNote error={options.error} /> : null}
        {o ? (
          <>
            <p className="text-xs text-slate-600" data-testid="cf-send-match">
              {o.industry ? t("sendDialog.industry", { name: o.industry.name, how: MATCHED_BY_TEXT[o.matchedBy ?? "topic"] ?? "" }) : t("sendDialog.noIndustry")}
              {" · "}
              {o.client ? t("sendDialog.client", { name: o.client.name }) : t("sendDialog.noClient")}
              {o.topic ? ` · ${t("sendDialog.topic", { name: o.topic })}` : ""}
              {o.location ? ` · ${t("sendDialog.place", { name: o.location })}` : ""}
              {o.budget ? ` · ${t("sendDialog.budget", { name: o.budget })}` : ""}
              {lead.stage ? <span data-testid="cf-send-stage">{` · ${t("stages.label")}: ${stageName(lead.stage)}`}</span> : null}
            </p>
            {consent}
            <div>
              <div className="label">{t("followups.industry.label")}</div>
              <IndustrySelect lead={{ ...lead, industryId: o.industry?.id ?? null, industryName: o.industry?.name ?? null, industryConfirmedByEmail: o.industryConfirmedByEmail ?? null, manualCheck: o.industryConfirmed === false }} channel="whatsapp" editable className="!h-10 !text-sm" />
            </div>
            <div className="grid gap-3 sm:grid-cols-2">
              <div>
                <label className="label" htmlFor="cf-send-copy">
                  {t("sendDialog.template")}
                </label>
                <select id="cf-send-copy" className="input" value={copyId} onChange={(e) => setCopyId(e.target.value)}>
                  <option value="">{t("sendDialog.choose")}</option>
                  {o.copies.map((c) => (
                    <option key={c.id} value={c.id} disabled={!c.usable}>
                      {copyLabel(c)}
                    </option>
                  ))}
                </select>
                {!o.copies.length ? <p className="mt-1 text-xs text-slate-550">{t("sendDialog.noCopies")}</p> : null}
              </div>
              <div>
                <label className="label" htmlFor="cf-send-listing">
                  {t("sendDialog.listing")}
                </label>
                <select id="cf-send-listing" className="input" value={fixedListing ?? listingId} disabled={!!fixedListing} onChange={(e) => setListingId(e.target.value)}>
                  <option value="">{t("sendDialog.noListing")}</option>
                  {o.listings.map((l) => (
                    <option key={l.id} value={l.id} disabled={!l.active}>
                      {l.suggested ? "★ " : ""}
                      {l.active ? listingLine(l) : t("sendDialog.inactive", { name: listingLine(l) })}
                    </option>
                  ))}
                </select>
                {o.listings.some((l) => l.suggested) ? <p className="mt-1 text-xs text-slate-550">{t("sendDialog.suggested")}</p> : null}
              </div>
            </div>
            <div>
              <div className="label">{t("sendDialog.preview")}</div>
              {preview.isLoading ? (
                <Spinner />
              ) : preview.error ? (
                <ErrorNote error={preview.error} />
              ) : p?.body ? (
                <div className="fu-chat rounded-lg p-3">
                  <p className="fu-bubble" lang={lead.language} data-testid="cf-send-preview">
                    {p.body}
                  </p>
                </div>
              ) : (
                <p className="text-xs text-slate-550">{t("sendDialog.pickTemplate")}</p>
              )}
            </div>
            {blocks.length ? (
              <ul className="space-y-1 rounded-md border border-crit/40 bg-crit-soft px-3 py-2 text-xs text-crit" data-testid="cf-send-blocks">
                {blocks.map((b) => (
                  <li key={b.code + b.reason} data-code={b.code}>
                    {b.code === "test_mode" || b.code === "stop_heard" ? t(`stages.reason.${b.code}`) : reasonText(b.reason)}
                  </li>
                ))}
              </ul>
            ) : null}
          </>
        ) : null}
        {(earlier.error ?? send.error) ? <ErrorNote error={earlier.error ?? send.error} /> : null}
        <div className="flex justify-end gap-2">
          <button type="button" className="btn-ghost" onClick={onClose}>
            {t("common.cancel")}
          </button>
          <button
            type="button"
            className="btn-primary"
            disabled={!copyId || !consentReady || !(p?.canSend || sameTemplate) || earlier.checking || send.isPending}
            onClick={() => earlier.ask({ channel: "whatsapp", leads: [{ leadId: lead.id, templateId: copyId }] }, { ids: [lead.id], send: () => send.mutate() })}
          >
            {t("common.send")}
          </button>
        </div>
      </div>
    </Modal>
  );
}

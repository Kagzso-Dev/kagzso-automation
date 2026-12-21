import { useState } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { parseTemplateLocation, type TemplateLocation } from "@dispatch/shared";
import { api } from "../lib/api";
import { useTemplateVerification } from "../lib/whatsapp";
import { useToast } from "./toast";
import { ErrorNote, Modal } from "./ui";
import { EMPTY_LOCATION, LocationFields, checkLocation, locationDraft, locationSummary, type LocationDraft } from "./WhatsAppLocationFields";

/** A recipient for a WhatsApp send. `id` is a whatsapp_contacts id or an email
 * contacts id depending on `source`. */
export interface WhatsAppRecipient {
  id: string;
  phone?: string | null;
  firstName?: string | null;
  lastName?: string | null;
  industry?: string | null;
  businessName?: string | null;
}

interface WhatsAppTemplate {
  id: string;
  name: string;
  /** Null until the Meta template name is set on the WhatsApp Templates page. */
  providerTemplateName: string | null;
  variables: string[];
  buttonLabels: string[];
  /** Archived on the WhatsApp Templates page — never offered here. */
  archived?: boolean;
  /** Header media set on the WhatsApp Templates page (needed when the Meta template has a media header). */
  headerMedia?: { kind: string } | null;
  /** Meta header format stored on the row; "LOCATION" means every send carries a location. */
  headerType?: string | null;
  /** LOCATION only: the template's default location (set on the WhatsApp Templates page). */
  headerLocation?: TemplateLocation | null;
}

/**
 * "Send message" for one or more selected contacts. Confirming creates a
 * server-side paced drip batch (one message at a time with a random gap) and
 * hands off immediately — the modal closes and progress is tracked on the Send
 * Queue page, not here. Used by both the WhatsApp Contacts page and the email
 * Contacts page — the WhatsApp code path is identical for both.
 */
export function SendWhatsApp({
  recipients,
  source,
  onClose,
  onSelectionConsumed,
}: {
  recipients: WhatsAppRecipient[] | null;
  source: "whatsapp" | "contacts";
  onClose: () => void;
  onSelectionConsumed?: () => void;
}) {
  const open = !!recipients && recipients.length > 0;
  const count = recipients?.length ?? 0;

  return (
    <Modal open={open} onClose={onClose} title={`Send message to ${count} contact${count === 1 ? "" : "s"}`}>
      {open ? (
        <SendBody
          key={recipients!.map((r) => r.id).join(",")}
          recipients={recipients!}
          source={source}
          onClose={onClose}
          onSelectionConsumed={onSelectionConsumed}
        />
      ) : null}
    </Modal>
  );
}

function SendBody({
  recipients,
  source,
  onClose,
  onSelectionConsumed,
}: {
  recipients: WhatsAppRecipient[];
  source: "whatsapp" | "contacts";
  onClose: () => void;
  onSelectionConsumed?: () => void;
}) {
  const toast = useToast();
  const [templateId, setTemplateId] = useState("");
  const [purgeAfter, setPurgeAfter] = useState(false);
  // LOCATION header templates: a location for this send only (instead of the template's default).
  const [ownLocation, setOwnLocation] = useState(false);
  const [location, setLocation] = useState<LocationDraft>(EMPTY_LOCATION);

  const templates = useQuery({
    queryKey: ["whatsapp-templates"],
    queryFn: () => api<{ items: WhatsAppTemplate[] }>("/api/whatsapp/templates"),
  });
  // Only templates Meta reports as approved (badge "Verified") and that Dispatch can
  // actually send are offered here. Every row stays listed on the WhatsApp Templates page.
  const verification = useTemplateVerification().byId;
  const verified = (templates.data?.items ?? []).filter(
    (t) => !t.archived && t.providerTemplateName && verification.get(t.id)?.status === "verified",
  );
  // A media header (image / video / document) is sent from the file set on the WhatsApp
  // Templates page; until it is set — or for header types Dispatch can't fill — the template is blocked.
  const headerKind: Record<string, string> = { IMAGE: "image", VIDEO: "video", DOCUMENT: "document" };
  // A location header is filled from the template's default or the location entered below, so it never blocks here.
  const isLocation = (t: WhatsAppTemplate) => t.headerType === "LOCATION" || verification.get(t.id)?.headerNeedsParameter === "LOCATION";
  const headerProblem = (t: WhatsAppTemplate): string | null => {
    const needs = verification.get(t.id)?.headerNeedsParameter;
    if (!needs || isLocation(t)) return null;
    const kind = headerKind[needs];
    if (!kind) return `${needs.toLowerCase()} header not supported`;
    return t.headerMedia?.kind === kind ? null : `needs a header ${kind} (add it on the WhatsApp Templates page)`;
  };
  const blocked = verified.filter((t) => headerProblem(t));
  const sendable = verified.filter((t) => !headerProblem(t));

  const selected = sendable.find((t) => t.id === templateId) ?? null;
  const needsLocation = !!selected && isLocation(selected);
  const defaultLocation = selected ? parseTemplateLocation(selected.headerLocation) : null;
  // No default: this send must give its own. With one: only when "Use a different location" is ticked.
  const sendOwnLocation = needsLocation && (ownLocation || !defaultLocation);
  const locationCheck = checkLocation(location);
  const locationProblems = sendOwnLocation && !locationCheck.ok ? locationCheck.problems : [];
  const [showLocationErrors, setShowLocationErrors] = useState(false);

  const start = useMutation({
    mutationFn: () =>
      api<{ batchId: string }>("/api/whatsapp/send", {
        method: "POST",
        json: {
          templateId,
          contactIds: recipients.map((r) => r.id),
          source,
          purgeAfter,
          ...(sendOwnLocation && locationCheck.ok ? { headerLocation: locationCheck.location } : {}),
        },
        notify: false,
      }),
    onSuccess: () => {
      toast.success("WhatsApp send started", [
        "Track progress on the Send Queue page (WhatsApp tab).",
        ...(purgeAfter ? ["Contacts are deleted only once Meta confirms the message was delivered. Failed contacts are kept."] : []),
      ]);
      onSelectionConsumed?.();
      onClose();
    },
  });

  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        setShowLocationErrors(true);
        if (locationProblems.length) return;
        start.mutate();
      }}
    >
      <p className="mb-3 text-sm text-slate-550">
        Sends the selected template to all <b>{recipients.length}</b> selected contacts, one at a time
        with a random gap between each. Contacts with no valid phone number{" "}
        {source === "whatsapp" ? "or that aren't active " : ""}are skipped. Once you start, this window
        closes — follow the batch on the <b>Send Queue</b> page.
      </p>

      <label className="label">Template</label>
      <select
        className="input mb-3"
        value={templateId}
        onChange={(e) => {
          setTemplateId(e.target.value);
          // Start from the new template's default location (empty when it has none).
          setOwnLocation(false);
          setShowLocationErrors(false);
          setLocation(locationDraft(parseTemplateLocation(sendable.find((t) => t.id === e.target.value)?.headerLocation)));
        }}
        disabled={start.isPending}
        required
      >
        <option value="">Select…</option>
        {sendable.map((t) => (
          <option key={t.id} value={t.id}>
            {t.name}
          </option>
        ))}
      </select>
      {blocked.length > 0 && (
        <p className="-mt-2 mb-3 text-xs text-warn">
          Not available: {blocked.map((t) => `${t.name} — ${headerProblem(t)}`).join("; ")}.
        </p>
      )}
      {needsLocation && (
        <div className="mb-3 space-y-2 rounded-lg bg-surface-muted px-3 py-2.5">
          <div className="text-sm font-medium">Location (template header)</div>
          {defaultLocation ? (
            <>
              <p className="text-xs text-slate-550">
                Default: <b>{locationSummary(defaultLocation)}</b> — {defaultLocation.address}
              </p>
              <label className="flex items-center gap-2 text-sm">
                <input
                  type="checkbox"
                  checked={ownLocation}
                  disabled={start.isPending}
                  onChange={(e) => setOwnLocation(e.target.checked)}
                />
                Use a different location for this send
              </label>
            </>
          ) : (
            <p className="text-xs text-warn">This template has no default location — enter the location this send shows.</p>
          )}
          {sendOwnLocation && <LocationFields value={location} onChange={setLocation} disabled={start.isPending} />}
          {showLocationErrors && locationProblems.length > 0 && (
            <ul className="list-disc rounded-lg bg-crit-soft py-2 pl-6 pr-3 text-xs text-crit">
              {locationProblems.map((p) => (
                <li key={p}>{p}</li>
              ))}
            </ul>
          )}
        </div>
      )}
      {templates.data && templates.data.items.length === 0 && (
        <p className="mb-3 text-xs text-warn">
          No WhatsApp templates yet — create one on the WhatsApp Templates page first.
        </p>
      )}

      <label className="mb-3 flex items-start gap-2 text-sm">
        <input
          type="checkbox"
          className="mt-0.5"
          checked={purgeAfter}
          disabled={start.isPending}
          onChange={(e) => setPurgeAfter(e.target.checked)}
        />
        <span>
          Remove contacts the message reaches
          <span className="block text-xs text-slate-550">
            For lead-generation blasts — deletes a recipient only once Meta confirms the message was
            delivered. Failed, skipped or unconfirmed recipients are never deleted.
          </span>
        </span>
      </label>

      {start.error && <ErrorNote error={start.error} />}
      <div className="mt-4 flex justify-end gap-2">
        <button type="button" className="btn-ghost" onClick={onClose}>
          Cancel
        </button>
        <button className="btn-whatsapp" disabled={start.isPending || !templateId}>
          {start.isPending ? "Starting…" : `Start sending (${recipients.length})`}
        </button>
      </div>
    </form>
  );
}

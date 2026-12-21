// Email follow-ups: one customer's email exactly as it will be sent, with the address (typed here when none is saved), the
// industry, every rule that stops it, and Send now or a time. The API checks every rule again.

import { useState } from "react";
import { keepPreviousData, useMutation, useQuery } from "@tanstack/react-query";
import { t } from "../../i18n";
import { api } from "../../lib/api";
import type { BulkSendResult } from "../../lib/callFollowups";
import { EMAIL_FOLLOWUPS_API, EMAIL_FOLLOWUPS_KEY, type EmailItem, type EmailPreview } from "../../lib/emailFollowups";
import { useToast } from "../toast";
import { ErrorNote, Modal, Spinner } from "../ui";
import { useEarlierMessages } from "./EarlierMessages";
import { readTime, suggestedTime, TimeField } from "./BulkSend";
import { IndustrySelect, useRefreshFollowUps } from "./industry";
import { fmtWhen, who } from "./leads";

export function EmailSendModal({ item, onClose }: { item: EmailItem; onClose: () => void }) {
  const { lead, email } = item;
  const toast = useToast();
  const refresh = useRefreshFollowUps();
  const name = who(lead);
  const [templateId, setTemplateId] = useState<string | null>(null); // null: the one the API picks (the industry's, else the default)
  const preview = useQuery({
    queryKey: [...EMAIL_FOLLOWUPS_KEY, "preview", lead.id, templateId],
    queryFn: () => api<EmailPreview>(`${EMAIL_FOLLOWUPS_API}/leads/${lead.id}/preview${templateId ? `?templateId=${encodeURIComponent(templateId)}` : ""}`, { notify: false }),
    placeholderData: keepPreviousData,
    retry: false,
    gcTime: 0,
  });
  const p = preview.data;
  const [address, setAddress] = useState<string | null>(null); // null: the one the API has
  const [later, setLater] = useState(false);
  const [time, setTime] = useState(() => suggestedTime());
  const [timeProblem, setTimeProblem] = useState<string | null>(null);
  const unsaved = address !== null && address.trim() !== (p?.email ?? "");
  const save = useMutation({
    mutationFn: (value: string | null) => api(`${EMAIL_FOLLOWUPS_API}/leads/${lead.id}/address`, { method: "PUT", json: { email: value }, notify: false }),
    onSuccess: () => {
      setAddress(null);
      toast.success(t("emailFollowups.preview.addressSaved"));
    },
    onSettled: refresh,
  });
  const send = useMutation({
    mutationFn: async (at: string | null) => {
      const r = await api<BulkSendResult>(`${EMAIL_FOLLOWUPS_API}/send`, { method: "POST", json: { leadIds: [lead.id], ...(templateId ? { templateId } : {}), ...(at ? { scheduledAt: at } : {}) }, notify: false });
      if (!r.accepted) throw new Error(r.results[0]?.error ?? t("common.somethingWrong"));
    },
    onSuccess: (_r, at) => {
      toast.success(at ? t("emailFollowups.preview.scheduled", { name, when: fmtWhen(at) }) : t("emailFollowups.preview.sent", { name }));
      onClose();
    },
    onSettled: refresh,
  });
  const earlier = useEarlierMessages();
  const start = (at: string | null) => earlier.ask({ channel: "email", leads: [{ leadId: lead.id, templateId }] }, { ids: [lead.id], send: () => send.mutate(at) });
  const go = () => {
    if (!later) return start(null);
    const picked = readTime(time);
    if ("problem" in picked) return setTimeProblem(picked.problem);
    setTimeProblem(null);
    start(picked.at);
  };
  if (earlier.popup) return earlier.popup;
  // Only the same-template block: the button still opens the popup, which says so and lists what was sent.
  const sameTemplate = p?.blocks.length === 1 && p.blocks[0]!.code === "duplicate_template";
  return (
    <Modal open onClose={onClose} title={t("emailFollowups.preview.title", { name })} wide>
      <div className="space-y-4 text-sm" data-testid="ef-send-modal">
        {preview.isLoading ? <Spinner /> : null}
        {preview.error ? <ErrorNote error={preview.error} /> : null}
        {p ? (
          <>
            <div className="grid gap-4 sm:grid-cols-2">
              <div>
                <label className="label" htmlFor="ef-to">
                  {t("emailFollowups.preview.to")}
                </label>
                <input id="ef-to" type="email" className="input" value={address ?? p.email ?? ""} onChange={(e) => setAddress(e.target.value)} />
                {unsaved ? (
                  <button type="button" className="btn-ghost mt-1" disabled={!address?.trim() || save.isPending} onClick={() => save.mutate(address!.trim())}>
                    {t("emailFollowups.preview.saveAddress")}
                  </button>
                ) : email.addressTyped ? (
                  <button type="button" className="btn-ghost mt-1" disabled={save.isPending} onClick={() => save.mutate(null)}>
                    {t("emailFollowups.preview.useSaved")}
                  </button>
                ) : null}
                {save.error ? <ErrorNote error={save.error} /> : null}
              </div>
              <div>
                <div className="label">{t("followups.industry.label")}</div>
                {/* Another industry brings its own template again. */}
                <div onChange={() => setTemplateId(null)}>
                  <IndustrySelect lead={lead} channel="email" editable className="!h-10 !text-sm" />
                </div>
                {p.templates?.length ? (
                  <>
                    <label className="label mt-3" htmlFor="ef-template">
                      {t("emailFollowups.templates.template")}
                    </label>
                    <select id="ef-template" className="input" value={templateId ?? p.templateId ?? ""} onChange={(e) => setTemplateId(e.target.value || null)}>
                      {p.templateId && p.templates.some((x) => x.id === p.templateId) ? null : <option value={p.templateId ?? ""}>{p.templateName ?? t("followups.bulk.noTemplate")}</option>}
                      {p.templates.map((x) => (
                        <option key={x.id} value={x.id}>
                          {x.generic ? t("followups.default.optionName", { name: x.name }) : x.name}
                        </option>
                      ))}
                    </select>
                  </>
                ) : (
                  <p className="mt-1 text-xs text-slate-550">
                    {!p.templateName ? t("followups.bulk.noTemplate") : p.generic ? t("emailFollowups.preview.generic", { name: p.templateName }) : p.templateName}
                  </p>
                )}
              </div>
            </div>
            {p.html ? (
              <div className="overflow-hidden rounded-lg border border-line">
                <p className="border-b border-line bg-surface-muted px-3 py-2 text-ink" data-testid="ef-subject">
                  <span className="text-slate-550">{t("emailFollowups.preview.subject")}:</span> {p.subject}
                </p>
                {/* The email's own HTML: no scripts, no access to this page. */}
                <iframe title={t("emailFollowups.preview.body")} sandbox="" srcDoc={p.html} className="h-72 w-full bg-white" />
              </div>
            ) : (
              <p className="text-slate-550">{t("emailFollowups.preview.none")}</p>
            )}
            {p.blocks.length ? (
              <Problems items={p.blocks} tone="border-crit/40 bg-crit-soft text-crit" />
            ) : p.warnings.length ? (
              <Problems title={t("emailFollowups.preview.warnings")} items={p.warnings} tone="border-warn-bright/40 bg-warn-soft text-warn" />
            ) : null}
            <label className="flex items-center gap-2 text-ink">
              <input type="checkbox" checked={later} onChange={(e) => setLater(e.target.checked)} /> {t("emailFollowups.preview.time")}
            </label>
            {later ? <TimeField value={time} onChange={setTime} channel="email" /> : null}
            {timeProblem ? (
              <p role="alert" className="text-xs text-crit">
                {timeProblem}
              </p>
            ) : null}
          </>
        ) : null}
        {(earlier.error ?? send.error) ? <ErrorNote error={earlier.error ?? send.error} /> : null}
        <div className="flex justify-end gap-2">
          <button type="button" className="btn-ghost" onClick={onClose}>
            {t("common.cancel")}
          </button>
          <button type="button" className="btn-primary" disabled={!(p?.canSend || sameTemplate) || unsaved || preview.isFetching || earlier.checking || send.isPending} onClick={go}>
            {later ? t("emailFollowups.preview.schedule") : t("emailFollowups.preview.sendNow")}
          </button>
        </div>
      </div>
    </Modal>
  );
}

const Problems = ({ title, items, tone }: { title?: string; items: { code: string; reason: string }[]; tone: string }) => (
  <div className={`rounded-md border px-3 py-2 text-xs ${tone}`} data-testid="ef-problems">
    {title ? <p className="mb-1 font-semibold">{title}</p> : null}
    <ul className="space-y-1">
      {items.map((b) => (
        <li key={b.code + b.reason}>{b.reason}</li>
      ))}
    </ul>
  </div>
);

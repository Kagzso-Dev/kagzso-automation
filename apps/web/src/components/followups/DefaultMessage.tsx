// "Default message" in the Templates tab of the WhatsApp and the Email follow-ups pages (migration 0065): the fallback of
// a call language, and the two options that let automatic sending use it (both start OFF, and cover every language):
//   missing   the industry has no approved template of its own (its auto switch must be on)
//   unclear   the industry is unclear (else the customer waits in Manual Check)
// WhatsApp picks one of the Generic copies Meta has approved; Email passes its own picker (the Generic email template).
// Turning an option ON asks first. Admins only; editors see the state. The API checks and logs every change.

import { TriangleAlert } from "lucide-react";
import type { ReactNode } from "react";
import { useMutation } from "@tanstack/react-query";
import { t } from "../../i18n";
import { languageName } from "../../i18n/format";
import { api } from "../../lib/api";
import { CALL_FOLLOWUPS_API, useDefaultMessage, type DefaultMessage, type DefaultWhy } from "../../lib/callFollowups";
import { useConfirm } from "../confirm";
import { Switch } from "../Switch";
import { useToast } from "../toast";
import { ErrorNote } from "../ui";
import { useRefreshFollowUps, type Channel } from "./industry";
import { language as languageInfo } from "./leads";

/** "General mail · Default message, industry unclear": which message a row used, and why when it was the default. */
export const withDefault = (name: string | null, used: DefaultWhy | null | undefined) =>
  used ? [name, t(`followups.default.used.${used}`)].filter(Boolean).join(" · ") : name;

export function DefaultMessageSection({ channel, language, canEdit, picker }: { channel: Channel; language: string; canEdit: boolean; picker?: ReactNode }) {
  const toast = useToast();
  const confirm = useConfirm();
  const refresh = useRefreshFollowUps();
  const q = useDefaultMessage(channel, language);
  const save = useMutation({
    mutationFn: ({ path, json }: { path: "template" | "options"; json: unknown; done: string }) => api(`${CALL_FOLLOWUPS_API}/default-message/${path}`, { method: "PUT", json, notify: false }),
    onSuccess: (_r, v) => toast.success(v.done),
    onError: (err) => toast.fromError(err),
    onSettled: refresh,
  });
  const name = languageName(language, languageInfo(language).name);
  const d = q.data;
  const setOption = async (why: DefaultWhy, on: boolean) => {
    if (on && !(await confirm({ title: t(`followups.default.ask.${why}`), body: <Asked d={d!} why={why} language={name} />, confirmText: t("followups.auto.turnOn") }))) return;
    save.mutate({ path: "options", json: { channel, language, [why]: on, ...(on ? { confirm: true } : {}) }, done: t(on ? "followups.default.turnedOn" : "followups.default.turnedOff") });
  };
  return (
    <section aria-labelledby="fu-default" className="space-y-4 rounded-lg border border-line bg-surface p-5 shadow-card" data-testid="fu-default">
      <div>
        <h2 id="fu-default" className="text-base font-semibold text-ink">
          {t("followups.default.title", { language: name })}
        </h2>
        <p className="max-w-2xl text-sm text-slate-600">{t("followups.default.body")}</p>
      </div>
      {picker ?? (d ? <WhatsAppPicker d={d} canEdit={canEdit} pending={save.isPending} onPick={(copyId) => save.mutate({ path: "template", json: { language, copyId }, done: t(copyId ? "followups.default.saved" : "followups.default.removed") })} /> : null)}
      {q.error ? <ErrorNote error={q.error} /> : null}
      {d ? (
        <>
          <StateWarning d={d} />
          <div className="space-y-3">
            {(["missing", "unclear"] as const).map((why) => (
              <div key={why} className="flex items-start gap-3 text-sm" title={canEdit ? undefined : t("followups.auto.adminHint")}>
                <Switch on={d[why]} label={t(`followups.default.option.${why}`)} disabled={!canEdit || save.isPending} onChange={(on) => void setOption(why, on)} />
                <div>
                  <p className="text-ink">
                    {t(`followups.default.option.${why}`)}: <strong>{d[why] ? t("followups.auto.on") : t("followups.auto.off")}</strong>
                  </p>
                  <p className="text-xs text-slate-550">{t(`followups.default.hint.${why}`)}</p>
                </div>
              </div>
            ))}
          </div>
          <p className="text-xs text-slate-550">
            {t("followups.default.everyLanguage")} {d.autoOn ? (d.testMode ? t("followups.auto.testModeOn") : t("followups.auto.testModeOff")) : t("followups.default.autoOff")}
          </p>
        </>
      ) : null}
    </section>
  );
}

/** What turning an option on means: who gets it, what still stops it, and the test mode. */
function Asked({ d, why, language }: { d: DefaultMessage; why: DefaultWhy; language: string }) {
  return (
    <span className="block space-y-2">
      <span className="block">{t(`followups.default.who.${why}`)}</span>
      <span className="block">{t("followups.default.rules")}</span>
      <span className="block font-semibold text-warn">{d.testMode ? t("followups.default.testOn") : t("followups.auto.testOff")}</span>
      {d.state === "ready" ? null : <span className="block font-semibold text-warn">{t("followups.default.notReady", { language })}</span>}
    </span>
  );
}

function StateWarning({ d }: { d: DefaultMessage }) {
  if (d.state === "ready") return null;
  return (
    <p role="alert" className="flex gap-2 rounded-lg border border-warn-bright/40 bg-warn-soft px-3 py-2 text-[13px] text-warn">
      <TriangleAlert size={16} className="mt-0.5 shrink-0" aria-hidden="true" />
      <span>
        {t(`followups.default.state.${d.state}`, { name: d.templateName ?? "" })}
        {d.problem ? <span className="block text-xs">{d.problem}</span> : null}
      </span>
    </p>
  );
}

function WhatsAppPicker({ d, canEdit, pending, onPick }: { d: DefaultMessage; canEdit: boolean; pending: boolean; onPick: (copyId: string | null) => void }) {
  const label = t("followups.default.template");
  return (
    <div className="max-w-xl text-sm">
      {canEdit ? (
        <>
          <label className="label" htmlFor="fu-default-template">
            {label}
          </label>
          <select id="fu-default-template" className="fu-field w-full" value={d.templateId ?? ""} disabled={pending} onChange={(e) => onPick(e.target.value || null)}>
            <option value="">{t("followups.default.none")}</option>
            {/* No longer approved: shown, but it can't be picked again. */}
            {d.templateId && !d.options.some((o) => o.id === d.templateId) ? (
              <option value={d.templateId} disabled>
                {d.templateName}
              </option>
            ) : null}
            {d.options.map((o) => (
              <option key={o.id} value={o.id}>
                {o.name}
              </option>
            ))}
          </select>
          <p className="mt-1 text-xs text-slate-550">{d.options.length ? t("followups.default.approvedOnly") : t("followups.default.noOptions")}</p>
        </>
      ) : (
        <p className="text-ink">
          {label}: {d.templateName ?? t("followups.default.none")}
        </p>
      )}
      {d.body ? <p className="mt-2 whitespace-pre-wrap rounded-lg border border-line bg-surface-muted px-3 py-2 text-[13px] text-slate-600">{d.body}</p> : null}
    </div>
  );
}

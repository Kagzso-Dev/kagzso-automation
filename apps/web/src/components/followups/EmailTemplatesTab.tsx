// Email follow-ups → Templates: which email template each industry uses in this language, its approval by an admin, the
// industry's automatic-email switch, the default message (the Generic template), and the settings. The templates
// themselves (subject + body) are written in Email Templates; a change there needs a new approval here.

import { useState } from "react";
import { Link } from "react-router-dom";
import { useMutation } from "@tanstack/react-query";
import { aiCallLanguagePath, isAiCallLanguage } from "@dispatch/shared";
import { t } from "../../i18n";
import { languageName } from "../../i18n/format";
import { api } from "../../lib/api";
import { CALL_FOLLOWUPS_API, FOLLOWUPS_PATH } from "../../lib/callFollowups";
import { EMAIL_FOLLOWUPS_API, EMAIL_TEST_MAX, useEmailTemplates, type EmailConfig, type EmailTemplateRow, type EmailTemplates } from "../../lib/emailFollowups";
import { useConfirm } from "../confirm";
import { useToast } from "../toast";
import { ErrorNote, Spinner } from "../ui";
import { DefaultMessageSection } from "./DefaultMessage";
import { useRefreshFollowUps } from "./industry";
import { language as languageInfo } from "./leads";
import { PILL, TONE } from "./parts";

/** One save and its toast; then every list is read again. */
function useSave() {
  const toast = useToast();
  const refresh = useRefreshFollowUps();
  return useMutation({
    mutationFn: ({ path, method, json }: { path: string; method: "PUT" | "POST" | "PATCH"; json: unknown; done: string }) => api(path, { method, json, notify: false }),
    onSuccess: (_r, v) => toast.success(v.done),
    onError: (err) => toast.fromError(err),
    onSettled: refresh,
  });
}

export function EmailTemplatesTab({ language, config }: { language: string; config: EmailConfig }) {
  const q = useEmailTemplates(language);
  if (q.isLoading) return <Spinner />;
  if (!q.data) return <ErrorNote error={q.error} />;
  const { items, templates } = q.data;
  const generic = items.find((i) => !i.industryId);
  const industriesPage = `${isAiCallLanguage(language) ? aiCallLanguagePath(language, FOLLOWUPS_PATH) : FOLLOWUPS_PATH}?tab=templates`;
  return (
    <div className="space-y-8">
      <section aria-labelledby="ef-templates" className="space-y-3">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <h2 id="ef-templates" className="text-base font-semibold text-ink">
              {t("emailFollowups.templates.title", { language: languageName(language, languageInfo(language).name) })}
            </h2>
            <p className="max-w-2xl text-sm text-slate-600">{t("emailFollowups.templates.body")}</p>
          </div>
          <div className="flex flex-wrap gap-2">
            <Link className="fu-btn" to="/templates">
              {t("emailFollowups.templates.openTemplates")}
            </Link>
            <Link className="fu-btn" to={industriesPage}>
              {t("emailFollowups.templates.addIndustry")}
            </Link>
          </div>
        </div>
        <div className="overflow-x-auto rounded-lg border border-line bg-surface shadow-card">
          <table className="w-full min-w-[860px] text-left text-[13px]">
            <thead className="bg-surface-sunken text-xs text-slate-550">
              <tr>
                {(["industry", "template", "subject", "status", "auto"] as const).map((c) => (
                  <th key={c} scope="col" className="px-3 py-2.5 font-semibold">
                    {t(`emailFollowups.templates.${c}`)}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {items
                .filter((i) => i.industryId)
                .map((row) => (
                  <TemplateRow key={row.industryId} row={row} language={language} templates={templates} canEdit={config.canEdit} />
                ))}
            </tbody>
          </table>
        </div>
      </section>
      {generic ? (
        <DefaultMessageSection
          channel="email"
          language={language}
          canEdit={config.canEdit}
          picker={
            <div className="flex flex-wrap items-center gap-3 text-sm">
              <TemplateSelect row={generic} language={language} templates={templates} canEdit={config.canEdit} />
              <TemplateState row={generic} language={language} canEdit={config.canEdit} />
              {generic.subject ? (
                <span className="text-slate-600">
                  {t("emailFollowups.preview.subject")}: {generic.subject}
                </span>
              ) : null}
            </div>
          }
        />
      ) : null}
      {config.canEdit ? <AutoSettings key={`${config.dailyCap}|${config.testAllowlist.join()}`} config={config} /> : null}
    </div>
  );
}

interface RowProps {
  row: EmailTemplateRow;
  language: string;
  canEdit: boolean;
}
const nameOf = (r: EmailTemplateRow) => (r.industryId ? r.name : t("followups.default.name"));

function TemplateSelect({ row: r, language, templates, canEdit }: RowProps & { templates: EmailTemplates["templates"] }) {
  const save = useSave();
  const generic = !r.industryId;
  const none = generic ? t("followups.default.none") : t("emailFollowups.templates.none");
  const pick = (templateId: string | null) =>
    save.mutate({
      path: `${EMAIL_FOLLOWUPS_API}/templates`,
      method: "PUT",
      json: { industryId: r.industryId, language, templateId },
      done: t(templateId ? "emailFollowups.templates.saved" : "emailFollowups.templates.removed"),
    });
  if (!canEdit) return <>{r.templateName ?? none}</>;
  return (
    <select
      className="fu-field fu-field-sm w-full max-w-[260px]"
      aria-label={`${t("emailFollowups.templates.template")}: ${nameOf(r)}`}
      value={r.templateId ?? ""}
      disabled={save.isPending}
      onChange={(e) => pick(e.target.value || null)}
    >
      {/* The default message can be replaced, not removed. */}
      <option value="" disabled={generic}>
        {none}
      </option>
      {r.templateId && !templates.some((x) => x.id === r.templateId) ? <option value={r.templateId}>{t("emailFollowups.templates.state.deleted")}</option> : null}
      {templates.map((x) => (
        <option key={x.id} value={x.id}>
          {x.name}
        </option>
      ))}
    </select>
  );
}

function TemplateState({ row: r, language, canEdit }: RowProps) {
  const save = useSave();
  const confirm = useConfirm();
  const name = nameOf(r);
  const template = r.templateName ?? "";
  const approve = async () => {
    const ok = await confirm({
      title: t("emailFollowups.templates.approveTitle", { name: template, industry: name }),
      body: t("emailFollowups.templates.approveBody", { subject: r.subject ?? "" }),
      confirmText: t("emailFollowups.templates.approve"),
    });
    if (ok) save.mutate({ path: `${EMAIL_FOLLOWUPS_API}/templates/approve`, method: "POST", json: { industryId: r.industryId, language }, done: t("emailFollowups.templates.approved", { name: template }) });
  };
  return (
    <div className="flex flex-wrap items-center gap-2">
      {r.state ? <span className={`${PILL} ${r.state === "approved" ? TONE.ok : r.state === "deleted" ? TONE.crit : TONE.warn}`}>{t(`emailFollowups.templates.state.${r.state}`)}</span> : "—"}
      {canEdit && (r.state === "not_approved" || r.state === "changed") ? (
        <button type="button" className="fu-btn fu-btn-sm" disabled={save.isPending} onClick={() => void approve()}>
          {t("emailFollowups.templates.approve")}
        </button>
      ) : null}
    </div>
  );
}

function TemplateRow({ row: r, language, templates, canEdit }: RowProps & { templates: EmailTemplates["templates"] }) {
  const save = useSave();
  const confirm = useConfirm();
  const name = r.name;
  const setAuto = async (on: boolean) => {
    if (on && !(await confirm({ title: t("emailFollowups.templates.autoTitle", { name }), body: t("emailFollowups.templates.autoBody", { name }), confirmText: t("emailFollowups.templates.autoConfirm") }))) return;
    save.mutate({
      path: `${CALL_FOLLOWUPS_API}/industries/${r.industryId}`,
      method: "PATCH",
      json: { emailAutoSend: on },
      done: t("emailFollowups.templates.autoSaved", { name, state: on ? t("followups.auto.on") : t("followups.auto.off") }),
    });
  };
  return (
    <tr className="border-t border-line-subtle align-middle" data-testid="ef-template-row">
      <th scope="row" className="px-3 py-3 font-semibold text-ink">
        {name}
      </th>
      <td className="px-3 py-3">
        <TemplateSelect row={r} language={language} templates={templates} canEdit={canEdit} />
      </td>
      <td className="max-w-[280px] px-3 py-3 text-slate-600">{r.subject ?? "—"}</td>
      <td className="px-3 py-3">
        <TemplateState row={r} language={language} canEdit={canEdit} />
      </td>
      <td className="px-3 py-3">
        <input
          type="checkbox"
          className="h-4 w-4"
          aria-label={t("emailFollowups.templates.autoFor", { name })}
          checked={r.autoSend}
          disabled={!canEdit || save.isPending}
          onChange={(e) => void setAuto(e.target.checked)}
        />
      </td>
    </tr>
  );
}

/** Test mode, the test addresses and the daily limit, for automatic email only. Its ON / OFF button is in the page's header. */
function AutoSettings({ config: c }: { config: EmailConfig }) {
  const save = useSave();
  const confirm = useConfirm();
  const [list, setList] = useState(c.testAllowlist.join("\n"));
  const [cap, setCap] = useState(String(c.dailyCap));
  const put = (json: unknown) => save.mutate({ path: `${EMAIL_FOLLOWUPS_API}/settings`, method: "PUT", json, done: t("emailFollowups.settings.saved") });
  const setTestMode = async (on: boolean) => {
    if (on) return put({ testMode: true });
    const ok = await confirm({
      title: t("emailFollowups.settings.testOffTitle"),
      body: t("emailFollowups.settings.testOffBody"),
      confirmText: t("emailFollowups.settings.testOffConfirm"),
      tone: "danger",
    });
    if (ok) put({ testMode: false, confirmTestModeOff: true });
  };
  const addresses = list
    .split(/[\n,]+/)
    .map((x) => x.trim())
    .filter(Boolean);
  return (
    <section aria-labelledby="ef-settings" className="space-y-4 rounded-lg border border-line bg-surface p-5 shadow-card">
      <h2 id="ef-settings" className="text-base font-semibold text-ink">
        {t("emailFollowups.settings.title")}
      </h2>
      <label className="inline-flex items-center gap-2 text-sm text-ink">
        <input type="checkbox" checked={c.testMode} disabled={save.isPending} onChange={(e) => void setTestMode(e.target.checked)} />
        {t("emailFollowups.settings.testMode")}
      </label>
      <div className="grid gap-4 sm:grid-cols-2">
        <div>
          <label className="label" htmlFor="ef-allowlist">
            {t("emailFollowups.settings.allowlist", { max: EMAIL_TEST_MAX })}
          </label>
          <textarea id="ef-allowlist" className="input min-h-[6rem] text-[13px]" value={list} onChange={(e) => setList(e.target.value)} />
        </div>
        <div>
          <label className="label" htmlFor="ef-cap">
            {t("emailFollowups.settings.cap")}
          </label>
          <input id="ef-cap" type="number" min={1} step={1} className="input" value={cap} onChange={(e) => setCap(e.target.value)} />
          <p className="mt-1 text-xs text-slate-550">{t("emailFollowups.settings.capHint", { value: c.sentToday })}</p>
        </div>
      </div>
      <button type="button" className="fu-btn fu-btn-primary" disabled={save.isPending} onClick={() => put({ testAllowlist: addresses, dailyCap: Number(cap) })}>
        {t("emailFollowups.settings.save")}
      </button>
    </section>
  );
}

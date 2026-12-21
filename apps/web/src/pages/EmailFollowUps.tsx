// Email follow-ups (migration 0063), at /email-followups (English) and /<lang>/email-followups: the same interested
// customers as WhatsApp follow-ups, followed up by email. The industry, both comments, Manual Check and the way to send
// (now, at a time, or Auto) are shared with that page; the address, the template, the status and the Auto button are
// Email's own. Admins and editors (editors only look).
//   Leads, Manual Check, All   components/followups/EmailTab
//   Templates                  the email template per industry, and the automatic email's settings (EmailTemplatesTab)

import { Info, Moon, Sun } from "lucide-react";
import { useQuery } from "@tanstack/react-query";
import { useSearchParams } from "react-router-dom";
import "../components/followups/followups.css";
import { EmailAutoSwitch } from "../components/followups/AutoSwitch";
import { HoldNote } from "../components/followups/Hold";
import { EmailTab } from "../components/followups/EmailTab";
import { EmailTemplatesTab } from "../components/followups/EmailTemplatesTab";
import { ALL, language as languageInfo } from "../components/followups/leads";
import { ListSkeleton, useDesktop } from "../components/followups/LeadsList";
import { ErrorNote } from "../components/ui";
import { t, useUiLanguage } from "../i18n";
import { languageName as shownLanguage } from "../i18n/format";
import { useAiCallLanguage } from "../lib/aiCallLanguage";
import { EMAIL_FOLLOWUPS_PATH } from "../lib/callFollowups";
import { EMAIL_FOLLOWUPS_KEY, fetchEmails, useEmailConfig, type EmailConfig, type EmailTab as EmailList } from "../lib/emailFollowups";
import { useInterestedLeadsConfig, type InterestedLeadsConfig } from "../lib/interestedLeads";
import { LanguageMenu, TabBar, useFonts, useTheme } from "./WhatsAppFollowUps";

type Tab = EmailList | "templates";
const TABS: readonly Tab[] = ["leads", "manual_check", "templates", "all"];

export function EmailFollowUpsPage() {
  useFonts();
  useUiLanguage();
  const route = useAiCallLanguage();
  const [params] = useSearchParams();
  const lang = route === "en" && params.get("lang") === ALL ? ALL : route;
  const leads = useInterestedLeadsConfig();
  const email = useEmailConfig();
  const desktop = useDesktop();
  const error = leads.error ?? email.error;
  return <div className="fu">{error ? <ErrorNote error={error} /> : leads.data && email.data ? <FollowUps key={lang} config={leads.data} email={email.data} lang={lang} /> : <ListSkeleton desktop={desktop} />}</div>;
}

function FollowUps({ config: c, email, lang }: { config: InterestedLeadsConfig; email: EmailConfig; lang: string }) {
  const [dark, setDark] = useTheme();
  const [params, setParams] = useSearchParams();
  const tab = TABS.find((x) => x === params.get("tab")) ?? "leads";
  const setTab = (next: Tab) =>
    setParams(
      (p) => {
        if (next === "leads") p.delete("tab");
        else p.set("tab", next);
        return p;
      },
      { replace: true },
    );
  const name = lang === ALL ? t("leads.allLanguages") : shownLanguage(lang, c.languages.find((l) => l.code === lang)?.name ?? languageInfo(lang).name);
  const total = (which: EmailList) => ({
    queryKey: [...EMAIL_FOLLOWUPS_KEY, "count", which, lang],
    queryFn: () => fetchEmails({ tab: which, language: lang, page: 1, pageSize: 1 }),
    retry: false,
    staleTime: 30_000,
  });
  const open = useQuery(total("leads")); // also carries Manual Check's total
  const all = useQuery(total("all"));
  return (
    <>
      <header className="relative mb-5 flex flex-wrap items-start justify-between gap-x-6 gap-y-4">
        <div className="min-w-0 max-sm:pr-12">
          <h1 className="text-[26px] font-bold leading-tight tracking-[-0.02em] text-ink">{t("emailFollowups.title", { language: name })}</h1>
          <p className="mt-1 text-sm text-slate-550">{t("emailFollowups.subtitle")}</p>
        </div>
        <div className="flex flex-wrap items-center gap-2 max-sm:w-full">
          <EmailAutoSwitch config={email} />
          <LanguageMenu lang={lang} tab={tab} path={EMAIL_FOLLOWUPS_PATH} />
          <button
            type="button"
            className="fu-btn !w-10 !px-0 max-sm:absolute max-sm:right-0 max-sm:top-0"
            aria-label={dark ? t("leads.useLightMode") : t("leads.useDarkMode")}
            title={dark ? t("leads.lightMode") : t("leads.darkMode")}
            onClick={() => setDark(!dark)}
          >
            {dark ? <Sun size={17} aria-hidden="true" /> : <Moon size={17} aria-hidden="true" />}
          </button>
        </div>
      </header>

      <HoldNote hold={email.hold} />
      {email.reading ? null : (
        <div role="note" className="mb-5 flex items-start gap-3 rounded-lg border border-line bg-surface-muted px-4 py-2.5 text-[13px] leading-relaxed text-slate-600">
          <Info size={16} className="mt-0.5 shrink-0" aria-hidden="true" />
          <p className="flex-1">{t("emailFollowups.notReading")}</p>
        </div>
      )}

      <TabBar
        label={t("emailFollowups.label")}
        tabs={TABS.map((value) => ({ value, label: t(`emailFollowups.tab.${value}`) }))}
        tab={tab}
        onChange={setTab}
        counts={{ leads: open.data?.total, manual_check: open.data?.manualCheck, all: all.data?.total }}
      />
      <div id="il-panel" role="tabpanel" aria-labelledby={`il-tab-${tab}`}>
        {tab === "templates" ? <EmailTemplatesTab language={lang === ALL ? "en" : lang} config={email} /> : <EmailTab tab={tab} language={lang} config={c} />}
      </div>
    </>
  );
}

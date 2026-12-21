// WhatsApp follow-ups: one page for every AI call language, at /whatsapp-followups (English) and /<lang>/whatsapp-followups,
// one link per Calls section. The language comes from the address; the Language menu goes to another language's address, or
// to ?lang=all (every language together). The tab is in the address too (?tab=needs_review). Admins and editors (editors
// view, "Add to opt-out" and "Wrong lead" only). The old /interested-leads address redirects here.
//   Leads, Needs review, All, Deleted   components/followups/LeadsTab
//   Templates                           Industry → Clients → Listings and the template copies (callFollowups/TemplatesTab)
//   Shadow decisions, Auto-sent, Opt-outs   components/interestedLeads
// The mode (Off / Review first / Shadow / Full auto) is shown here and changed in Settings → Interested leads; the Auto
// button (0063) turns Full auto on, or back to Review first. The Email follow-ups page (pages/EmailFollowUps) uses this
// page's header, language menu and tab bar.

import { CircleAlert, Info, Languages, Moon, Send, ShieldCheck, Sun, TrendingDown, TrendingUp, UserPlus, X, type LucideIcon } from "lucide-react";
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { Link, useNavigate, useSearchParams } from "react-router-dom";
import { useQuery } from "@tanstack/react-query";
import { aiCallLanguagePath, isAiCallLanguage } from "@dispatch/shared";
import "../components/followups/followups.css";
import { WhatsAppAutoSwitch } from "../components/followups/AutoSwitch";
import { HoldNote } from "../components/followups/Hold";
import { TemplatesTab } from "../components/callFollowups/TemplatesTab";
import { ALL, dayStats, language as languageInfo, modeLabel, tabsFor, type Tab } from "../components/followups/leads";
import { ListSkeleton, useDesktop } from "../components/followups/LeadsList";
import { fetchLeads, LeadsTab, type LeadPage } from "../components/followups/LeadsTab";
import { Overlay } from "../components/followups/parts";
import { AutoSentTab } from "../components/interestedLeads/AutoSentTab";
import { OptOutsTab } from "../components/interestedLeads/OptOutsTab";
import { ShadowTab } from "../components/interestedLeads/ShadowTab";
import { ErrorNote } from "../components/ui";
import { t as text, useUiLanguage } from "../i18n";
import { formatCount, languageName as shownLanguage } from "../i18n/format";
import { useAiCallLanguage } from "../lib/aiCallLanguage";
import { useAiCallsConfig } from "../lib/aiCalls";
import { api } from "../lib/api";
import { FOLLOWUPS_PATH, useTemplateCopies } from "../lib/callFollowups";
import { INTERESTED_LEADS_API, INTERESTED_LEADS_KEY, useInterestedLeadsConfig, type InterestedLeadsConfig } from "../lib/interestedLeads";

const THEME_KEY = "dispatch:followups-theme";
const FONTS =
  "https://fonts.googleapis.com/css2?family=Inter:wght@400..700&family=Noto+Sans+Devanagari:wght@400..700&family=Noto+Sans+Kannada:wght@400..700&family=Noto+Sans+Malayalam:wght@400..700&family=Noto+Sans+Tamil:wght@400..700&family=Noto+Sans+Telugu:wght@400..700&display=swap";

/** The page's fonts, asked for the first time it opens. A browser downloads a script's font only when that script is on screen. */
export function useFonts() {
  useEffect(() => {
    if (document.getElementById("fu-fonts")) return;
    const link = Object.assign(document.createElement("link"), { id: "fu-fonts", rel: "stylesheet", href: FONTS });
    document.head.appendChild(link);
  }, []);
}

/** Dark mode for this page: set on <html> while it is open, so the sidebar, dialogs and toasts follow. */
export function useTheme() {
  const [dark, setDark] = useState(() => {
    try {
      return localStorage.getItem(THEME_KEY) === "dark";
    } catch {
      return false;
    }
  });
  useLayoutEffect(() => {
    document.documentElement.dataset.theme = dark ? "dark" : "light";
    try {
      localStorage.setItem(THEME_KEY, dark ? "dark" : "light");
    } catch {
      /* storage unavailable: the choice lasts until the page closes */
    }
    return () => {
      delete document.documentElement.dataset.theme;
    };
  }, [dark]);
  return [dark, setDark] as const;
}

export function WhatsAppFollowUpsPage() {
  useFonts();
  useUiLanguage();
  const routeLanguage = useAiCallLanguage();
  const [params] = useSearchParams();
  const lang = routeLanguage === "en" && params.get("lang") === ALL ? ALL : routeLanguage;
  const config = useInterestedLeadsConfig();
  const desktop = useDesktop();
  return (
    <div className="fu">
      {config.isLoading ? <ListSkeleton desktop={desktop} /> : config.error ? <ErrorNote error={config.error} /> : <FollowUps key={lang} config={config.data!} lang={lang} />}
    </div>
  );
}

function FollowUps({ config: c, lang }: { config: InterestedLeadsConfig; lang: string }) {
  const [dark, setDark] = useTheme();
  const [params, setParams] = useSearchParams();
  const englishName = c.languages.find((l) => l.code === lang)?.name ?? languageInfo(lang).name;
  const languageName = lang === ALL ? text("leads.allLanguages") : shownLanguage(lang, englishName);
  const tabs = tabsFor(c.canEdit);
  const tab: Tab = tabs.find((t) => t.value === params.get("tab"))?.value ?? "leads";
  const setTab = (t: Tab) =>
    setParams(
      (p) => {
        if (t === "leads") p.delete("tab");
        else p.set("tab", t);
        return p;
      },
      { replace: true },
    );
  const { counts, newest } = useCounts(c, lang);
  const industries = [...new Set((newest?.items ?? []).flatMap((l) => (l.field ? [l.field] : [])))].sort();
  return (
    <>
      <header className="relative mb-5 flex flex-wrap items-start justify-between gap-x-6 gap-y-4">
        <div className="min-w-0 max-sm:pr-12">
          <h1 className="text-[26px] font-bold leading-tight tracking-[-0.02em] text-ink">{text("leads.title", { language: languageName })}</h1>
          <p className="mt-1 text-sm text-slate-550">{lang === ALL ? text("leads.subtitleAll") : text("leads.subtitle", { context: /^[AEIOU]/.test(languageName) ? "an" : undefined, language: languageName })}</p>
        </div>
        <div className="flex flex-wrap items-center gap-2 max-sm:w-full">
          <ModeBadge config={c} />
          <WhatsAppAutoSwitch config={c} />
          <LanguageMenu lang={lang} tab={tab} path={FOLLOWUPS_PATH} />
          <button type="button" className="fu-btn !w-10 !px-0 max-sm:absolute max-sm:right-0 max-sm:top-0" aria-label={dark ? text("leads.useLightMode") : text("leads.useDarkMode")} title={dark ? text("leads.lightMode") : text("leads.darkMode")} onClick={() => setDark(!dark)}>
            {dark ? <Sun size={17} aria-hidden="true" /> : <Moon size={17} aria-hidden="true" />}
          </button>
        </div>
      </header>

      <Banners config={c} onShowShadow={() => setTab("shadow")} />
      <StatsRow newest={newest} needsReview={counts.needs_review} />
      <TabBar label={text("leads.label")} tabs={tabs} tab={tab} onChange={setTab} counts={counts} />

      <div id="il-panel" role="tabpanel" aria-labelledby={`il-tab-${tab}`}>
        {tab === "templates" ? (
          // The copies belong to one language: with every language shown, English's (the section's title says so).
          <TemplatesTab language={lang === ALL ? "en" : lang} languageName={lang === ALL ? "English" : englishName} canEdit={c.canEdit} />
        ) : tab === "optouts" ? (
          <OptOutsTab />
        ) : tab === "auto" ? (
          <AutoSentTab canFlag={!!c.canFlag} />
        ) : tab === "shadow" ? (
          <ShadowTab config={c} language={lang === ALL ? "" : lang} />
        ) : (
          <LeadsTab tab={tab} onTab={setTab} config={c} language={lang} industries={industries} />
        )}
      </div>
    </>
  );
}

/* ================================================================== header */

function ModeBadge({ config: c }: { config: InterestedLeadsConfig }) {
  const tone = c.paused
    ? "border-crit-line bg-crit-soft text-crit"
    : c.effectiveMode === "shadow"
      ? "border-warn-bright/50 bg-warn-soft text-warn"
      : c.effectiveMode === "off"
        ? "border-line-strong bg-surface text-slate-600"
        : "border-accent/40 bg-accent-soft text-accent-ink";
  const look = `flex h-10 shrink-0 items-center gap-2 rounded-lg border px-3 text-sm font-medium ${tone}`;
  const body = (
    <>
      <span aria-hidden="true" className="h-2 w-2 rounded-full bg-current" />
      <span>
        <span className="sr-only">{text("mode.label")}</span>
        {c.paused ? text("mode.paused") : c.effectiveMode === "shadow" ? text("mode.shadowMode") : modeLabel(c)}
      </span>
    </>
  );
  return c.canEdit ? (
    <Link to="/settings" className={look} title={text("mode.changeHint")}>
      {body}
    </Link>
  ) : (
    <span className={look} title={text("mode.adminHint")}>
      {body}
    </span>
  );
}

/** Goes to the chosen language's own address, so the menu on the left shows where you are. */
export function LanguageMenu({ lang, tab, path }: { lang: string; tab: string; path: string }) {
  const navigate = useNavigate();
  const calls = useAiCallsConfig();
  const enabled = (calls.data?.languages ?? []).filter((l) => l.enabled && l.code !== "en");
  const options = [{ code: "en", name: "English" }, ...enabled];
  return (
    <div className="relative max-sm:flex-1">
      <Languages size={16} className="pointer-events-none absolute left-3 top-3 text-slate-500" aria-hidden="true" />
      <select
        aria-label={text("leads.callLanguage")}
        className="fu-field w-full !pl-9 font-medium sm:w-[168px]"
        value={lang}
        onChange={(e) => {
          const to = e.target.value;
          const query = new URLSearchParams();
          if (to === ALL) query.set("lang", ALL);
          if (tab !== "leads") query.set("tab", tab);
          navigate({ pathname: isAiCallLanguage(to) ? aiCallLanguagePath(to, path) : path, search: query.toString() });
        }}
      >
        <option value={ALL}>{text("leads.allLanguages")}</option>
        {options.map((l) => (
          <option key={l.code} value={l.code}>
            {shownLanguage(l.code, l.name)}
          </option>
        ))}
        {lang !== ALL && !options.some((l) => l.code === lang) ? <option value={lang}>{shownLanguage(lang, languageInfo(lang).name)}</option> : null}
      </select>
    </div>
  );
}

/* ================================================================== banners */

const NOTE = "mb-5 flex items-start gap-3 rounded-lg border py-2.5 pl-4 pr-2 text-[13px] leading-relaxed";

function Banners({ config: c, onShowShadow }: { config: InterestedLeadsConfig; onShowShadow: () => void }) {
  const [shadowNote, setShadowNote] = useState(true);
  const [explain, setExplain] = useState(false);
  const note = (tone: string, children: ReactNode, role: "note" | "alert" = "note", testId?: string) => (
    <div role={role} className={`${NOTE} ${tone}`} data-testid={testId}>
      <Info size={16} className="mt-0.5 shrink-0" aria-hidden="true" />
      <p className="flex-1">{children}</p>
    </div>
  );
  return (
    <>
      {c.mode === "off"
        ? note(
            "border-line bg-surface-muted text-slate-600",
            <>{text("banner.off")} {c.canEdit ? text("banner.offAdmin") : text("banner.offEditor")}</>,
          )
        : null}
      {c.effectiveMode === "shadow" && shadowNote ? (
        <div role="note" className={`${NOTE} !items-center !py-1.5 border-warn-bright/40 bg-warn-soft text-warn`}>
          <Info size={16} className="shrink-0" aria-hidden="true" />
          <p className="flex-1 py-1">
            <strong className="font-semibold">{text("banner.shadowOn")}</strong> {text("banner.shadowBody")}{" "}
            <button type="button" className="font-semibold underline underline-offset-2" onClick={() => setExplain(true)}>
              {text("banner.learnMore")}
            </button>
          </p>
          <button type="button" className="fu-icon-btn !text-warn" aria-label={text("banner.dismiss")} onClick={() => setShadowNote(false)}>
            <X size={16} aria-hidden="true" />
          </button>
        </div>
      ) : null}
      {c.effectiveMode === "full_auto"
        ? note("border-accent/30 bg-accent-soft text-ink", text("banner.fullAuto"))
        : null}
      {c.hold ? (
        <HoldNote hold={c.hold} testId={c.paused ? "il-paused-banner" : "auto-hold"} />
      ) : c.paused // an older API
        ? note(
            "border-crit-line bg-crit-soft text-ink",
            <>{text("banner.paused")} {c.canEdit ? text("banner.pausedAdmin") : text("banner.pausedEditor")}</>,
            "alert",
            "il-paused-banner",
          )
        : null}
      {explain ? (
        <Overlay label={text("banner.howTitle")} onClose={() => setExplain(false)} className="w-full max-w-[460px] rounded-xl p-6">
          <h2 className="text-lg font-semibold text-ink">{text("banner.howTitle")}</h2>
          <div className="mt-3 space-y-3 text-sm leading-relaxed text-slate-600">
            <p>{text("banner.how1")}</p>
            <p>{text("banner.how2")}</p>
          </div>
          <div className="mt-6 flex justify-end gap-2">
            <button type="button" className="fu-btn" onClick={() => setExplain(false)}>
              {text("common.close")}
            </button>
            <button
              type="button"
              className="fu-btn fu-btn-primary"
              data-autofocus
              onClick={() => {
                setExplain(false);
                onShowShadow();
              }}
            >
              {text("banner.seeDecisions")}
            </button>
          </div>
        </Overlay>
      ) : null}
    </>
  );
}

/* ================================================================== numbers */

/** Each tab's total, and the newest leads (for today's numbers and the business list). A total that can't be read is left out. */
function useCounts(c: InterestedLeadsConfig, lang: string) {
  const opts = { retry: false, staleTime: 30_000 };
  const leads = (tab: "leads" | "needs_review" | "deleted") => ({
    queryKey: [...INTERESTED_LEADS_KEY, "count", tab, lang],
    queryFn: () => fetchLeads({ tab, language: lang, page: 1, pageSize: 1 }),
    ...opts,
  });
  const total = (path: string) => ({
    queryKey: [...INTERESTED_LEADS_KEY, "count", path],
    queryFn: () => api<{ total: number }>(`${INTERESTED_LEADS_API}/${path}page=1&pageSize=1`, { notify: false }),
    ...opts,
  });
  const newest = useQuery({ queryKey: [...INTERESTED_LEADS_KEY, "newest", lang], queryFn: () => fetchLeads({ tab: "all", language: lang, page: 1, pageSize: 100 }), ...opts });
  const inLeads = useQuery(leads("leads"));
  const review = useQuery(leads("needs_review"));
  const deleted = useQuery({ ...leads("deleted"), enabled: c.canEdit });
  const optOuts = useQuery({ ...total("opt-outs?"), enabled: c.canEdit });
  const shadow = useQuery(total(`shadow?${lang === ALL ? "" : `language=${encodeURIComponent(lang)}&`}`));
  const auto = useQuery(total("auto?"));
  const copies = useTemplateCopies(lang === ALL ? "en" : lang);
  const counts: Partial<Record<Tab, number>> = {
    leads: inLeads.data?.total,
    needs_review: review.data?.total,
    templates: copies.data?.items.length,
    shadow: shadow.data?.total,
    auto: auto.data?.total,
    optouts: optOuts.data?.total,
    deleted: deleted.data?.total,
    all: newest.data?.total,
  };
  return { counts, newest: newest.data };
}

function StatsRow({ newest, needsReview }: { newest?: LeadPage; needsReview?: number }) {
  const s = newest && dayStats(newest.items, newest.total);
  const cards: { label: string; icon: LucideIcon; tone: string; value?: number; note?: ReactNode }[] = [
    { label: text("stats.leadsToday"), icon: UserPlus, tone: "bg-accent-soft text-accent-ink", value: s?.leads.today, note: s && <Change {...s.leads} /> },
    { label: text("stats.needsReview"), icon: ShieldCheck, tone: "bg-warn-soft text-warn", value: needsReview, note: s && (s.reviewToday ? text("stats.newToday", { value: formatCount(s.reviewToday) }) : text("stats.noneNewToday")) },
    { label: text("stats.sentToday"), icon: Send, tone: "bg-ok-soft text-ok", value: s?.sent.today, note: s && <Change {...s.sent} /> },
    { label: text("stats.failed"), icon: CircleAlert, tone: "bg-crit-soft text-crit", value: s?.failed.all, note: s && (s.failed.today ? text("stats.today", { value: formatCount(s.failed.today) }) : text("stats.noneToday")) },
  ];
  return (
    <div className="mb-6">
      <ul className="grid grid-cols-2 gap-3 sm:gap-4 xl:grid-cols-4">
        {cards.map(({ label, icon: Icon, tone, value, note }) => (
          <li key={label} className="rounded-lg border border-line bg-surface p-4 shadow-card">
            <div className="flex items-center justify-between gap-2">
              <span className="text-[13px] text-slate-550">{label}</span>
              <span className={`grid h-8 w-8 shrink-0 place-items-center rounded-lg ${tone}`}>
                <Icon size={16} aria-hidden="true" />
              </span>
            </div>
            <div className="mt-1 text-[26px] font-semibold leading-8 tabular-nums text-ink">{value === undefined ? "—" : formatCount(value)}</div>
            <p className="mt-1 flex min-h-4 items-center gap-1 text-xs text-slate-550">{note}</p>
          </li>
        ))}
      </ul>
      {newest && newest.total > newest.items.length ? <p className="mt-2 text-xs text-slate-550">{text("stats.countedOver", { value: formatCount(newest.items.length) })}</p> : null}
    </div>
  );
}

function Change({ today, yesterday }: { today: number; yesterday: number | null }) {
  if (yesterday == null) return null;
  const change = today - yesterday;
  if (!change) return <>{text("stats.same")}</>;
  const Trend = change > 0 ? TrendingUp : TrendingDown;
  return (
    <>
      <Trend size={14} className={change > 0 ? "text-ok" : "text-crit"} aria-hidden="true" />
      {text(change > 0 ? "stats.more" : "stats.fewer", { value: formatCount(Math.abs(change)) })}
    </>
  );
}

/* ================================================================== tabs */

const COUNT_TONE: Record<string, string | undefined> = { needs_review: "bg-warn-soft text-warn", manual_check: "bg-warn-soft text-warn", optouts: "bg-crit-soft text-crit" };

export function TabBar<T extends string>({ label, tabs, tab, onChange, counts }: { label: string; tabs: { value: T; label: string }[]; tab: T; onChange: (t: T) => void; counts: Partial<Record<T, number>> }) {
  const bar = useRef<HTMLDivElement>(null);
  const button = (t: T) => bar.current?.querySelector<HTMLElement>(`#il-tab-${t}`);
  // On a phone the bar scrolls sideways: keep the active tab in view.
  useEffect(() => {
    const el = button(tab);
    if (bar.current && el) bar.current.scrollLeft = el.offsetLeft - 24;
  }, [tab]);
  return (
    <div
      ref={bar}
      role="tablist"
      aria-label={label}
      className="relative -mx-4 mb-4 flex overflow-x-auto border-b border-line px-4 [scrollbar-width:none] sm:mx-0 sm:px-0 [&::-webkit-scrollbar]:hidden"
      onKeyDown={(e) => {
        const at = tabs.findIndex((t) => t.value === tab);
        const next = { ArrowRight: at + 1, ArrowLeft: at - 1, Home: 0, End: tabs.length - 1 }[e.key];
        if (next === undefined) return;
        e.preventDefault();
        const t = tabs[(next + tabs.length) % tabs.length]!.value;
        onChange(t);
        button(t)?.focus();
      }}
    >
      {tabs.map((t) => {
        const active = t.value === tab;
        const n = counts[t.value];
        return (
          <button
            key={t.value}
            id={`il-tab-${t.value}`}
            type="button"
            role="tab"
            aria-label={t.label}
            aria-description={n === undefined ? undefined : formatCount(n)}
            aria-selected={active}
            aria-controls="il-panel"
            tabIndex={active ? 0 : -1}
            className={`flex h-11 shrink-0 items-center gap-2 border-b-2 px-3 text-sm focus-visible:!ring-inset focus-visible:!ring-offset-0 ${active ? "border-accent font-semibold text-ink" : "border-transparent font-medium text-slate-550 hover:text-ink"}`}
            onClick={() => onChange(t.value)}
          >
            {t.label}
            {n === undefined ? null : (
              <span className={`min-w-[22px] rounded-full px-1.5 text-center text-xs font-semibold leading-5 tabular-nums ${active ? "bg-accent-soft text-accent-ink" : (n && COUNT_TONE[t.value]) || "bg-surface-muted text-slate-550"}`}>{formatCount(n)}</span>
            )}
          </button>
        );
      })}
    </div>
  );
}

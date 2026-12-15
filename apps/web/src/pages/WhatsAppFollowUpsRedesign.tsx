// WhatsApp Follow-ups REDESIGN, a PREVIEW at /whatsapp-followups/preview. UI only: the data is made up
// (components/followupsRedesign/mock.ts), nothing is read from or sent to the API, and a reload starts over.
// The working page (/whatsapp-followups and /<lang>/whatsapp-followups) is untouched.
// One page for every language: the language and the tab are in the address (?lang=ta&tab=needs_review).
// Shown on the dev server, or in a build made with VITE_FOLLOWUPS_REDESIGN_PREVIEW=true (App.tsx).

import { ChevronLeft, ChevronRight, CircleAlert, Info, Languages, ListFilter, Moon, Search, Send, ShieldCheck, Sun, Tag, Trash2, TrendingDown, TrendingUp, UserPlus, X, type LucideIcon } from "lucide-react";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useSearchParams } from "react-router-dom";
import "../components/followupsRedesign/followups.css";
import { useConfirm } from "../components/confirm";
import { LeadDrawer, PreviewModal } from "../components/followupsRedesign/LeadPanels";
import { LeadCards, LeadsTable, ListSkeleton, useDesktop } from "../components/followupsRedesign/LeadsList";
import {
  activeFilterCount,
  ADMIN,
  applyFilters,
  BUSINESSES,
  canSend,
  DATE_FILTERS,
  isLang,
  isTab,
  language,
  LANGUAGES,
  leadsInTab,
  META_ERROR,
  mockLeads,
  NO_FILTERS,
  stats,
  STATUS_FILTERS,
  TABS,
  templateById,
  TEMPLATES,
  type Filters,
  type LangFilter,
  type Lead,
  type Stat,
  type Tab,
  type Template,
} from "../components/followupsRedesign/mock";
import { AutoSentEmpty, OptOutList, ShadowList, TemplatesGrid } from "../components/followupsRedesign/OtherTabs";
import { Empty, Overlay, type LeadActions } from "../components/followupsRedesign/parts";
import { useToast } from "../components/toast";

const THEME_KEY = "dispatch:followups-theme";
const LOAD_MS = 600;
const SEND_MS = 900;

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** Dark mode for this page: set on <html> while it is open, so the sidebar, dialogs and toasts follow. */
function useTheme() {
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

export function WhatsAppFollowUpsRedesignPage() {
  const toast = useToast();
  const confirm = useConfirm();
  const desktop = useDesktop();
  const [dark, setDark] = useTheme();
  const [params, setParams] = useSearchParams();
  const langParam = params.get("lang");
  const tabParam = params.get("tab");
  const lang: LangFilter = isLang(langParam) ? langParam : "all";
  const tab: Tab = isTab(tabParam) ? tabParam : "leads";

  const [leads, setLeads] = useState(() => mockLeads());
  const [loading, setLoading] = useState(true);
  const [shadow, setShadow] = useState(true);
  const [banner, setBanner] = useState(true);
  const [explain, setExplain] = useState(false);
  const [filters, setFilters] = useState<Filters>(NO_FILTERS);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(10);
  const [openId, setOpenId] = useState<string | null>(null);
  const [preview, setPreview] = useState<{ template: Template; vars: Lead["vars"] } | null>(null);

  // The mock "loads" on arrival and when the language changes, to show the skeletons.
  useEffect(() => {
    setLoading(true);
    const t = window.setTimeout(() => setLoading(false), LOAD_MS);
    return () => window.clearTimeout(t);
  }, [lang]);
  const timers = useRef<number[]>([]);
  useEffect(() => () => timers.current.forEach((t) => window.clearTimeout(t)), []);

  const setParam = (key: "lang" | "tab", value: string, fallback: string) => {
    setParams(
      (p) => {
        if (value === fallback) p.delete(key);
        else p.set(key, value);
        return p;
      },
      { replace: true },
    );
    setPage(1);
    setSelected(new Set());
  };
  const setLang = (l: string) => setParam("lang", l, "all");
  const setTab = (t: Tab) => setParam("tab", t, "leads");
  const setFilter = (patch: Partial<Filters>) => {
    setFilters((f) => ({ ...f, ...patch }));
    setPage(1);
    setSelected(new Set());
  };

  const inLang = useMemo(() => (lang === "all" ? leads : leads.filter((l) => l.language === lang)), [leads, lang]);
  const templates = useMemo(() => TEMPLATES.filter((t) => lang === "all" || t.language === lang), [lang]);
  const inTab = leadsInTab(inLang, tab);
  const found = applyFilters(inTab, filters);
  const pages = Math.max(1, Math.ceil(found.length / pageSize));
  const current = Math.min(page, pages);
  const rows = found.slice((current - 1) * pageSize, current * pageSize);
  const picked = leads.filter((l) => selected.has(l.id));
  const openLead = leads.find((l) => l.id === openId) ?? null;
  const langName = lang === "all" ? "" : `${language(lang).name} `;
  const isList = tab !== "templates" && tab !== "auto";
  const selectable = tab === "leads" || tab === "needs_review" || tab === "all";

  /* ---------------------------------------------------------------- actions (mock state only) */

  const update = (id: string, patch: Partial<Lead>) => setLeads((all) => all.map((l) => (l.id === id ? { ...l, ...patch } : l)));

  /** "Sends" after a moment, the way the real result comes back. The mock lead decides if Meta refuses it. */
  const deliver = (batch: Lead[], channel: "whatsapp" | "sms", done: (failed: Lead[]) => void) => {
    const ids = new Set(batch.map((l) => l.id));
    setLeads((all) => all.map((l) => (ids.has(l.id) ? { ...l, status: "sending" } : l)));
    timers.current.push(
      window.setTimeout(() => {
        const refused = channel === "sms" ? [] : batch.filter((l) => l.simulateError);
        const sentAt = Date.now();
        setLeads((all) =>
          all.map((l) => {
            if (!ids.has(l.id)) return l;
            const result = { channel, sentBy: ADMIN, sentAt, scheduledFor: undefined };
            return channel === "whatsapp" && l.simulateError
              ? { ...l, ...result, status: "failed", errorCode: l.simulateError, delivery: undefined }
              : { ...l, ...result, status: "sent", errorCode: undefined, delivery: channel === "whatsapp" ? "sent" : undefined };
          }),
        );
        done(refused);
      }, SEND_MS),
    );
  };

  const actions: LeadActions = {
    open: (l) => setOpenId(l.id),
    preview: (l) => {
      const template = templateById(l.templateId);
      if (template) setPreview({ template, vars: l.vars });
    },
    update,
    send: (l) =>
      deliver([l], "whatsapp", ([refused]) => {
        if (refused?.simulateError) toast.error(`WhatsApp to ${l.name} failed`, [`${refused.simulateError}: ${META_ERROR[refused.simulateError].short}`]);
        else toast.success(`WhatsApp sent to ${l.name}`);
      }),
    sms: (l) => deliver([l], "sms", () => toast.success(`SMS sent to ${l.name}`)),
    approve: (l) => {
      update(l.id, { status: "pending", reviewReason: undefined });
      toast.success(`${l.name} approved`, ["Now in Leads. Nothing was sent."]);
    },
    optOut: async (l) => {
      if (!(await confirm({ title: `Mark ${l.name} as opted out?`, body: "Nothing more can be sent to this number.", confirmText: "Mark opt-out", tone: "danger" }))) return;
      update(l.id, { status: "opted_out", optedOut: { how: `Marked by ${ADMIN}`, at: Date.now() } });
      toast.success(`${l.name} marked as opted out`);
    },
    remove: async (l) => {
      if (!(await confirm({ title: `Delete ${l.name}?`, body: "You can restore the lead from the Deleted tab.", confirmText: "Delete", tone: "danger" }))) return;
      update(l.id, { deleted: { by: ADMIN, at: Date.now() } });
      setOpenId(null);
      toast.success(`${l.name} deleted`);
    },
    restore: (l) => {
      update(l.id, { deleted: undefined });
      toast.success(`${l.name} restored`);
    },
  };

  const schedule = (l: Lead, at: number) => {
    update(l.id, { status: "scheduled", scheduledFor: at });
    toast.success(`WhatsApp to ${l.name} scheduled`, [new Date(at).toLocaleString("en-IN", { dateStyle: "medium", timeStyle: "short" })]);
  };

  const removeOptOut = async (l: Lead) => {
    if (!(await confirm({ title: `Remove ${l.name} from opt-outs?`, body: "Only do this if the customer asked to get messages again. The lead goes back to Needs review.", confirmText: "Remove" }))) return;
    update(l.id, { status: "needs_review", optedOut: undefined, reviewReason: "Was on the opt-out list. Check that the customer wants messages again." });
    toast.success(`${l.name} removed from opt-outs`);
  };

  const bulkSend = () => {
    const ready = picked.filter(canSend);
    const skipped = picked.length - ready.length;
    const skippedLine = skipped ? [`${plural(skipped, "lead")} skipped: already sent, or not ready to send`] : [];
    setSelected(new Set());
    if (!ready.length) return toast.error("Nothing was sent", skippedLine);
    deliver(ready, "whatsapp", (refused) => {
      const sent = ready.length - refused.length;
      const lines = [...refused.map((l) => `${l.name}: ${l.simulateError} ${META_ERROR[l.simulateError!].short}`), ...skippedLine];
      if (sent) toast.success(`WhatsApp sent to ${plural(sent, "lead")}`, refused.length ? [`${refused.length} failed`, ...lines] : lines);
      else toast.error(`WhatsApp failed for ${plural(refused.length, "lead")}`, lines);
    });
  };
  const bulkTag = () => {
    setLeads((all) => all.map((l) => (selected.has(l.id) ? { ...l, tagged: true } : l)));
    toast.success(`${plural(picked.length, "lead")} tagged in WhatsApp Contacts`);
    setSelected(new Set());
  };
  const bulkDelete = async () => {
    const ids = new Set(selected);
    if (!(await confirm({ title: `Delete ${plural(ids.size, "lead")}?`, body: "You can restore them from the Deleted tab.", confirmText: "Delete", tone: "danger" }))) return;
    setLeads((all) => all.map((l) => (ids.has(l.id) ? { ...l, deleted: { by: ADMIN, at: Date.now() } } : l)));
    setSelected(new Set());
    toast.success(`${plural(ids.size, "lead")} deleted`);
  };

  /* ---------------------------------------------------------------- page */

  const list = { leads: rows, actions, selected, onSelect: (ids: string[], on: boolean) => setSelected((s) => new Set(on ? [...s, ...ids] : [...s].filter((id) => !ids.includes(id)))) };

  return (
    <div className="fu">
      <header className="relative mb-5 flex flex-wrap items-start justify-between gap-x-6 gap-y-4">
        <div>
          <h1 className="text-[26px] font-bold leading-tight tracking-[-0.02em] text-ink">WhatsApp Follow-ups</h1>
          <p className="mt-1 text-sm text-slate-550">Customers who showed interest on an AI call.</p>
        </div>
        <div className="flex items-center gap-2 max-sm:w-full">
          <button
            type="button"
            role="switch"
            aria-checked={shadow}
            className={`flex h-10 shrink-0 items-center gap-2.5 rounded-lg border px-3 text-sm font-medium ${shadow ? "border-warn-bright/50 bg-warn-soft text-warn" : "border-line-strong bg-surface text-slate-600"}`}
            onClick={() => {
              setShadow(!shadow);
              setBanner(true);
              toast.show({ title: shadow ? "Shadow mode is off" : "Shadow mode is on", lines: [shadow ? "Rules stop logging decisions. A person still sends every message." : "Rules log what they would send."] });
            }}
          >
            <span aria-hidden="true" className={`relative h-5 w-9 rounded-full transition-colors ${shadow ? "bg-warn-bright" : "bg-line-strong"}`}>
              <span className={`absolute left-0.5 top-0.5 h-4 w-4 rounded-full bg-white shadow-sm transition-transform ${shadow ? "translate-x-4" : ""}`} />
            </span>
            Shadow mode
          </button>
          <label className="relative max-sm:flex-1">
            <span className="sr-only">Language</span>
            <Languages size={16} className="pointer-events-none absolute left-3 top-3 text-slate-500" aria-hidden="true" />
            <select className="fu-field w-full !pl-9 font-medium sm:w-[168px]" value={lang} onChange={(e) => setLang(e.target.value)}>
              <option value="all">All languages</option>
              {LANGUAGES.map((l) => (
                <option key={l.code} value={l.code}>
                  {l.name}
                </option>
              ))}
            </select>
          </label>
          <button type="button" className="fu-btn !w-10 !px-0 max-sm:absolute max-sm:right-0 max-sm:top-0" aria-label={dark ? "Use light mode" : "Use dark mode"} title={dark ? "Light mode" : "Dark mode"} onClick={() => setDark(!dark)}>
            {dark ? <Sun size={17} aria-hidden="true" /> : <Moon size={17} aria-hidden="true" />}
          </button>
        </div>
      </header>

      {shadow && banner ? (
        <div role="note" className="mb-5 flex items-center gap-3 rounded-lg border border-warn-bright/40 bg-warn-soft py-1.5 pl-4 pr-2 text-[13px] leading-relaxed text-warn">
          <Info size={16} className="shrink-0" aria-hidden="true" />
          <p className="flex-1 py-1">
            <strong className="font-semibold">Shadow mode is ON.</strong> Rules only log what would be sent. Nothing is sent without a person's click.{" "}
            <button type="button" className="font-semibold underline underline-offset-2" onClick={() => setExplain(true)}>
              Learn more
            </button>
          </p>
          <button type="button" className="fu-icon-btn !text-warn" aria-label="Dismiss this note" onClick={() => setBanner(false)}>
            <X size={16} aria-hidden="true" />
          </button>
        </div>
      ) : null}

      <StatsRow leads={inLang} loading={loading} />
      <TabBar tab={tab} onChange={setTab} count={(t) => (t === "templates" ? templates.length : leadsInTab(inLang, t).length)} />

      <div id="fu-panel" role="tabpanel" aria-labelledby={`fu-tab-${tab}`}>
        {isList ? (
          selected.size && selectable ? (
            <div className="mb-4 flex min-h-10 flex-wrap items-center gap-2" role="group" aria-label="Actions for the selected leads" data-testid="fu-bulk">
              <span className="mr-2 text-sm font-semibold text-ink">{selected.size} selected</span>
              <button type="button" className="fu-btn fu-btn-primary" onClick={bulkSend}>
                <Send size={15} aria-hidden="true" /> Send template
              </button>
              <button type="button" className="fu-btn" onClick={bulkTag}>
                <Tag size={15} aria-hidden="true" /> Tag
              </button>
              <button type="button" className="fu-btn fu-btn-danger" onClick={() => void bulkDelete()}>
                <Trash2 size={15} aria-hidden="true" /> Delete
              </button>
              <button type="button" className="fu-btn !border-transparent !bg-transparent" onClick={() => setSelected(new Set())}>
                Clear selection
              </button>
            </div>
          ) : (
            <Toolbar filters={filters} onChange={setFilter} lang={lang} onLang={setLang} />
          )
        ) : null}

        {loading ? (
          <ListSkeleton desktop={desktop} />
        ) : tab === "templates" ? (
          <TemplatesGrid templates={templates} onPreview={(template) => setPreview({ template, vars: { "1": "raagul", "2": "Kagzso" } })} />
        ) : tab === "auto" ? (
          <AutoSentEmpty onShowShadow={() => setTab("shadow")} />
        ) : !inTab.length ? (
          <TabEmpty tab={tab} langName={langName} />
        ) : !found.length ? (
          <Empty
            kind="search"
            title="No matches"
            action={
              <button type="button" className="fu-btn" onClick={() => setFilter(NO_FILTERS)}>
                Clear filters
              </button>
            }
          >
            No {langName}lead here fits this search and these filters.
          </Empty>
        ) : (
          <>
            {tab === "shadow" ? (
              <ShadowList leads={rows} actions={actions} />
            ) : tab === "optouts" ? (
              <OptOutList leads={rows} actions={actions} onRemove={(l) => void removeOptOut(l)} />
            ) : desktop ? (
              <LeadsTable {...list} />
            ) : (
              <LeadCards {...list} />
            )}
            <Pagination page={current} pages={pages} pageSize={pageSize} total={found.length} onPage={setPage} onPageSize={(n) => { setPageSize(n); setPage(1); }} />
          </>
        )}
      </div>

      {openLead ? <LeadDrawer key={openLead.id} lead={openLead} actions={actions} onSchedule={schedule} onClose={() => setOpenId(null)} /> : null}
      {preview ? <PreviewModal {...preview} onClose={() => setPreview(null)} /> : null}
      {explain ? (
        <Overlay label="How Shadow mode works" onClose={() => setExplain(false)} className="w-full max-w-[460px] rounded-xl p-6">
          <h2 className="text-lg font-semibold text-ink">How Shadow mode works</h2>
          <div className="mt-3 space-y-3 text-sm leading-relaxed text-slate-600">
            <p>After each AI call, the rules check consent, confidence, opt-outs and the send window. They write down what they would do with the lead.</p>
            <p>They don't send anything. You can compare their decisions with what your team did before you trust them to send.</p>
          </div>
          <div className="mt-6 flex justify-end gap-2">
            <button type="button" className="fu-btn" onClick={() => setExplain(false)}>
              Close
            </button>
            <button
              type="button"
              className="fu-btn fu-btn-primary"
              data-autofocus
              onClick={() => {
                setExplain(false);
                setTab("shadow");
              }}
            >
              See shadow decisions
            </button>
          </div>
        </Overlay>
      ) : null}
    </div>
  );
}

/* ================================================================== sections */

function StatsRow({ leads, loading }: { leads: Lead[]; loading: boolean }) {
  const s = stats(leads);
  const cards: { label: string; stat: Stat; icon: LucideIcon; tone: string; upIsGood?: boolean; text?: string }[] = [
    { label: "Leads today", stat: s.leads, icon: UserPlus, tone: "bg-accent-soft text-accent-ink", upIsGood: true },
    { label: "Needs review", stat: s.review, icon: ShieldCheck, tone: "bg-warn-soft text-warn", text: s.review.change ? `${s.review.change} new today` : "None new today" },
    { label: "Sent today", stat: s.sent, icon: Send, tone: "bg-ok-soft text-ok", upIsGood: true },
    { label: "Failed / Undelivered", stat: s.failed, icon: CircleAlert, tone: "bg-crit-soft text-crit", upIsGood: false },
  ];
  return (
    <ul className="mb-6 grid grid-cols-2 gap-3 sm:gap-4 xl:grid-cols-4">
      {cards.map(({ label, stat, icon: Icon, tone, upIsGood, text }) => {
        const Trend = stat.change > 0 ? TrendingUp : TrendingDown;
        const good = stat.change > 0 === upIsGood;
        return (
          <li key={label} className="rounded-lg border border-line bg-surface p-4 shadow-card">
            <div className="flex items-center justify-between gap-2">
              <span className="text-[13px] text-slate-550">{label}</span>
              <span className={`grid h-8 w-8 shrink-0 place-items-center rounded-lg ${tone}`}>
                <Icon size={16} aria-hidden="true" />
              </span>
            </div>
            <div className="mt-1 text-[26px] font-semibold leading-8 tabular-nums text-ink">{loading ? <span className="skeleton block h-8 w-10" /> : stat.value}</div>
            <p className="mt-1 flex items-center gap-1 text-xs text-slate-550">
              {text ??
                (stat.change === 0 ? (
                  "Same as yesterday"
                ) : (
                  <>
                    <Trend size={14} className={good ? "text-ok" : "text-crit"} aria-hidden="true" />
                    <span>
                      {Math.abs(stat.change)} {stat.change > 0 ? "more" : "fewer"} than yesterday
                    </span>
                  </>
                ))}
            </p>
          </li>
        );
      })}
    </ul>
  );
}

const TAB_TONE: Partial<Record<Tab, string>> = { needs_review: "bg-warn-soft text-warn", optouts: "bg-crit-soft text-crit" };

function TabBar({ tab, onChange, count }: { tab: Tab; onChange: (t: Tab) => void; count: (t: Tab) => number }) {
  const bar = useRef<HTMLDivElement>(null);
  const select = (i: number) => {
    const t = TABS[(i + TABS.length) % TABS.length]!;
    onChange(t.value);
    bar.current?.querySelector<HTMLElement>(`#fu-tab-${t.value}`)?.focus();
  };
  // On a phone the bar scrolls sideways: keep the active tab in view.
  useEffect(() => {
    const el = bar.current?.querySelector<HTMLElement>(`#fu-tab-${tab}`);
    if (bar.current && el) bar.current.scrollLeft = el.offsetLeft - 24;
  }, [tab]);
  return (
    <div
      ref={bar}
      role="tablist"
      aria-label="Follow-ups"
      className="relative -mx-4 mb-4 flex overflow-x-auto border-b border-line px-4 [scrollbar-width:none] sm:mx-0 sm:px-0 [&::-webkit-scrollbar]:hidden"
      onKeyDown={(e) => {
        const at = TABS.findIndex((t) => t.value === tab);
        const next = { ArrowRight: at + 1, ArrowLeft: at - 1, Home: 0, End: TABS.length - 1 }[e.key];
        if (next === undefined) return;
        e.preventDefault();
        select(next);
      }}
    >
      {TABS.map((t) => {
        const active = t.value === tab;
        return (
          <button
            key={t.value}
            id={`fu-tab-${t.value}`}
            type="button"
            role="tab"
            aria-selected={active}
            aria-controls="fu-panel"
            tabIndex={active ? 0 : -1}
            className={`flex h-11 shrink-0 items-center gap-2 border-b-2 px-3 text-sm focus-visible:!ring-inset focus-visible:!ring-offset-0 ${active ? "border-accent font-semibold text-ink" : "border-transparent font-medium text-slate-550 hover:text-ink"}`}
            onClick={() => onChange(t.value)}
          >
            {t.label}
            <span className={`min-w-[22px] rounded-full px-1.5 text-center text-xs font-semibold leading-5 tabular-nums ${active ? "bg-accent-soft text-accent-ink" : (count(t.value) && TAB_TONE[t.value]) || "bg-surface-muted text-slate-550"}`}>
              {count(t.value)}
            </span>
          </button>
        );
      })}
    </div>
  );
}

function Toolbar({ filters: f, onChange, lang, onLang }: { filters: Filters; onChange: (patch: Partial<Filters>) => void; lang: LangFilter; onLang: (l: string) => void }) {
  const [open, setOpen] = useState(false); // phones: the filters fold away behind a button
  const used = activeFilterCount({ ...f, search: "" }) + (lang === "all" ? 0 : 1);
  return (
    <div className="mb-4 flex flex-wrap items-center gap-2" role="search" aria-label="Find leads">
      <label className="relative min-w-0 flex-1 sm:min-w-[220px]">
        <span className="sr-only">Search name or phone</span>
        <Search size={16} className="pointer-events-none absolute left-3 top-3 text-slate-500" aria-hidden="true" />
        <input type="search" className="fu-field w-full !pl-9" placeholder="Search name or phone" value={f.search} onChange={(e) => onChange({ search: e.target.value })} />
      </label>
      <button type="button" className="fu-btn sm:!hidden" aria-expanded={open} aria-controls="fu-filters" onClick={() => setOpen(!open)}>
        <ListFilter size={16} aria-hidden="true" /> Filters{used ? ` (${used})` : ""}
      </button>
      <div id="fu-filters" className={`${open ? "grid" : "hidden"} w-full grid-cols-2 gap-2 sm:flex sm:w-auto sm:flex-wrap`}>
        <select className="fu-field sm:w-[148px]" aria-label="Filter by language" value={lang} onChange={(e) => onLang(e.target.value)}>
          <option value="all">Any language</option>
          {LANGUAGES.map((l) => (
            <option key={l.code} value={l.code}>
              {l.name}
            </option>
          ))}
        </select>
        <select className="fu-field sm:w-[148px]" aria-label="Filter by business type" value={f.business} onChange={(e) => onChange({ business: e.target.value as Filters["business"] })}>
          <option value="all">Any business</option>
          {BUSINESSES.map((b) => (
            <option key={b}>{b}</option>
          ))}
        </select>
        <select className="fu-field sm:w-[124px]" aria-label="Filter by status" value={f.status} onChange={(e) => onChange({ status: e.target.value as Filters["status"] })}>
          {STATUS_FILTERS.map((s) => (
            <option key={s.value} value={s.value}>
              {s.label}
            </option>
          ))}
        </select>
        <select className="fu-field sm:w-[136px]" aria-label="Filter by call date" value={f.date} onChange={(e) => onChange({ date: e.target.value as Filters["date"] })}>
          {DATE_FILTERS.map((d) => (
            <option key={d.value} value={d.value}>
              {d.label}
            </option>
          ))}
        </select>
        {f.date === "custom" ? (
          <>
            <input type="date" className="fu-field" aria-label="From date" max={f.to || undefined} value={f.from} onChange={(e) => onChange({ from: e.target.value })} />
            <input type="date" className="fu-field" aria-label="To date" min={f.from || undefined} value={f.to} onChange={(e) => onChange({ to: e.target.value })} />
          </>
        ) : null}
      </div>
    </div>
  );
}

function TabEmpty({ tab, langName }: { tab: Tab; langName: string }) {
  if (tab === "needs_review")
    return (
      <Empty kind="done" title="Nothing needs review">
        Leads without clear consent or interest wait here for a person to check.
      </Empty>
    );
  if (tab === "optouts")
    return (
      <Empty kind="done" title={`No ${langName}opt-outs`}>
        Customers who ask to stop getting messages are listed here.
      </Empty>
    );
  if (tab === "deleted")
    return (
      <Empty kind="done" title="No deleted leads">
        Deleted leads stay here, and you can restore them.
      </Empty>
    );
  return (
    <Empty kind="leads" title={`No ${langName}leads yet`}>
      When a customer shows interest on {langName ? `a ${langName}AI call` : "an AI call"}, they appear here a few minutes after the call ends.
    </Empty>
  );
}

function Pagination({ page, pages, pageSize, total, onPage, onPageSize }: { page: number; pages: number; pageSize: number; total: number; onPage: (p: number) => void; onPageSize: (n: number) => void }) {
  return (
    <nav aria-label="Pages" className="mt-4 flex flex-wrap items-center justify-between gap-3 text-[13px] text-slate-550">
      <span role="status">{total} total</span>
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
        <label className="flex items-center gap-2">
          Rows per page
          <select className="fu-field fu-field-sm" value={pageSize} onChange={(e) => onPageSize(Number(e.target.value))}>
            {[10, 25, 50].map((n) => (
              <option key={n}>{n}</option>
            ))}
          </select>
        </label>
        <div className="flex items-center gap-1">
          <button type="button" className="fu-icon-btn disabled:pointer-events-none disabled:opacity-40" aria-label="Previous page" disabled={page <= 1} onClick={() => onPage(page - 1)}>
            <ChevronLeft size={18} aria-hidden="true" />
          </button>
          <span className="tabular-nums text-ink">
            Page {page} of {pages}
          </span>
          <button type="button" className="fu-icon-btn disabled:pointer-events-none disabled:opacity-40" aria-label="Next page" disabled={page >= pages} onClick={() => onPage(page + 1)}>
            <ChevronRight size={18} aria-hidden="true" />
          </button>
        </div>
      </div>
    </nav>
  );
}

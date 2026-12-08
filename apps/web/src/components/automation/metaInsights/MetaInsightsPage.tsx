import { useMemo, useState } from "react";
import { Link, Navigate } from "react-router-dom";
import { useQuery } from "@tanstack/react-query";
import { api } from "../../../lib/api";
import { useAuth } from "../../../lib/auth";
import { useAutomationState } from "../../../lib/automation";
import { META_ADS_PATH, useMetaAdsPage } from "../../../lib/metaAdsPage";
import {
  customRangeProblem,
  isTokenProblem,
  META_INSIGHTS_API,
  money,
  pct,
  rangeParams,
  useMetaInsights,
  type Breakdown,
  type BreakdownKey,
  type Entity,
  type EntityLevel,
  type EntityList,
  type Freshness,
  type MetaInsightsConfig,
  type Metrics,
  type Overview,
  type Range,
  type RangeKey,
  type WhatsAppLeads,
} from "../../../lib/metaInsights";
import { fullNumber } from "../../../lib/numberFormat";
import { AreaChart, ChartCard, Funnel, Legend, RangeTabs, SERIES } from "../../charts";
import { ChartEmpty, StatTile } from "../../dashboard/parts";
import { PageHeader } from "../../PageHeader";
import { EmptyState, ErrorNote, Skeleton, SkeletonCards } from "../../ui";
import { BarChart } from "./BarChart";
import { InsightsTable } from "./InsightsTable";

// Meta Ads → Insights (ENABLE_AUTOMATION + ENABLE_META_ADS_PAGE + ENABLE_META_INSIGHTS, admins). READ-ONLY: charts,
// breakdowns and every campaign / ad set / ad in the Meta ad account. Nothing here creates, changes, pauses, resumes
// or publishes anything — Pause / Resume / Create ad stay on the Meta Ads page. Any switch off, or not an admin:
// the address goes to the Dashboard.

/** The route element: waits for the switches, then the page — or the Dashboard. */
export function MetaInsightsGate() {
  const { user } = useAuth();
  const flag = useAutomationState();
  const admin = user?.role === "ADMIN";
  const page = useMetaAdsPage(!!flag.config && admin);
  const insights = useMetaInsights(!!flag.config && admin && !!page.config);
  if (flag.loading || page.loading || insights.loading) return <SkeletonCards count={4} />;
  if (!flag.config || !admin || !page.config || !insights.config) return <Navigate to="/" replace />;
  return <MetaInsightsPage config={insights.config} />;
}

const RANGES: { value: RangeKey; label: string }[] = [
  { value: "today", label: "Today" },
  { value: "7d", label: "7 days" },
  { value: "30d", label: "30 days" },
  { value: "custom", label: "Custom" },
];
const LEVELS: { value: EntityLevel; label: string }[] = [
  { value: "campaign", label: "Campaigns" },
  { value: "adset", label: "Ad sets" },
  { value: "ad", label: "Ads" },
];
type BarMetric = "impressions" | "clicks" | "spend" | "conversations";
const BAR_METRICS: { value: BarMetric; label: string }[] = [
  { value: "impressions", label: "Impressions" },
  { value: "clicks", label: "Clicks" },
  { value: "spend", label: "Spend" },
  { value: "conversations", label: "Conversations" },
];
const BREAKDOWN_CARDS: { by: BreakdownKey; title: string }[] = [
  { by: "age_gender", title: "By age and gender" },
  { by: "region", title: "By region" },
  { by: "placement", title: "By placement" },
  { by: "device", title: "By device" },
];
const VOLUME = [
  { key: "impressions", label: "Impressions", color: SERIES.sent },
  { key: "clicks", label: "Clicks", color: SERIES.opened },
];

const count = (v: number | null | undefined) => (v === null || v === undefined ? "—" : fullNumber.format(v));
const time = (iso: string) => new Date(iso).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });
const today = () => new Date().toISOString().slice(0, 10);

export function MetaInsightsPage({ config }: { config: MetaInsightsConfig }) {
  const [range, setRange] = useState<Range>({ key: "7d" });
  const [draft, setDraft] = useState<{ since: string; until: string }>({ since: "", until: "" });
  const [scope, setScope] = useState<{ id: string; label: string } | null>(null);
  const [level, setLevel] = useState<EntityLevel>("campaign");
  const [metric, setMetric] = useState<BarMetric>("impressions");
  const [volumeOn, setVolumeOn] = useState<Record<string, boolean>>({ impressions: true, clicks: true });
  // "Refresh": the next load of each query skips the server cache (the server allows that once a minute per query).
  const [nonce, setNonce] = useState(0);
  const resetNonce = () => setNonce(0);

  const qs = (extra: Record<string, string | undefined> = {}) => rangeParams(range, { ...extra, refresh: nonce ? "1" : undefined });
  const rangeKey = rangeParams(range);
  const scopeId = scope?.id;

  const overview = useQuery({
    queryKey: ["automation", "meta-insights", "overview", rangeKey, scopeId ?? "", nonce],
    queryFn: () => api<Overview>(`${META_INSIGHTS_API}/overview?${qs({ id: scopeId })}`),
    staleTime: 5 * 60_000,
    retry: false,
  });
  const entities = useQuery({
    queryKey: ["automation", "meta-insights", "entities", level, rangeKey, nonce],
    queryFn: () => api<EntityList>(`${META_INSIGHTS_API}/entities?${qs({ level })}`),
    staleTime: 5 * 60_000,
    retry: false,
  });
  const leads = useQuery({
    queryKey: ["automation", "meta-insights", "whatsapp-leads", rangeKey, nonce],
    queryFn: () => api<WhatsAppLeads>(`${META_INSIGHTS_API}/whatsapp-leads?${qs()}`),
    staleTime: 5 * 60_000,
    retry: false,
  });

  const currency = overview.data?.account.currency ?? null;
  const tokenProblem = [overview.error, entities.error].find(isTokenProblem);
  const stale: Freshness | undefined = [overview.data, entities.data].find((d) => !!d?.stale);
  const leadMap = useMemo(() => (leads.data?.available ? new Map(leads.data.ads.map((a) => [a.adId, a.conversations])) : null), [leads.data]);
  const leadTotal = leads.data?.available ? leads.data.ads.reduce((s, a) => s + a.conversations, 0) : null;

  const pickRange = (key: RangeKey) => {
    resetNonce();
    if (key !== "custom") setRange({ key });
    else setRange((r) => (r.key === "custom" ? r : { key: "custom", since: draft.since || undefined, until: draft.until || undefined }));
  };
  const customProblem = customRangeProblem(draft.since, draft.until, config.maxRangeDays);

  return (
    <div>
      <PageHeader
        title="Meta Insights"
        subtitle="Read-only numbers from Meta for every campaign, ad set and ad in the ad account, including ads made in Ads Manager. Nothing on this page changes your ads."
        secondaryActions={[{ label: "Refresh", onClick: () => setNonce(Date.now()), title: `Read again from Meta (answers are kept for up to ${config.cacheMinutes} minutes)` }]}
      />
      <p className="-mt-2 mb-4 text-sm">
        <Link to={META_ADS_PATH} className="text-accent-ink hover:underline">
          ← Back to Meta Ads
        </Link>
      </p>

      <div className="card mb-4 flex flex-wrap items-end gap-4">
        <div>
          <div className="label mb-1">Date range</div>
          <RangeTabs options={RANGES} value={range.key} onChange={pickRange} />
        </div>
        {range.key === "custom" && (
          <form
            className="flex flex-wrap items-end gap-2"
            onSubmit={(e) => {
              e.preventDefault();
              if (!customProblem) {
                resetNonce();
                setRange({ key: "custom", since: draft.since, until: draft.until });
              }
            }}
          >
            <label className="text-xs text-slate-550">
              From
              <input className="input mt-1 h-9" type="date" max={today()} value={draft.since} onChange={(e) => setDraft((d) => ({ ...d, since: e.target.value }))} aria-label="From" />
            </label>
            <label className="text-xs text-slate-550">
              To
              <input className="input mt-1 h-9" type="date" max={today()} value={draft.until} onChange={(e) => setDraft((d) => ({ ...d, until: e.target.value }))} aria-label="To" />
            </label>
            <button className="btn-primary h-9 px-4 text-sm" disabled={!!customProblem}>
              Apply
            </button>
            {customProblem && (draft.since || draft.until) ? <span className="text-xs text-crit">{customProblem}</span> : null}
          </form>
        )}
        <div className="ml-auto text-right text-xs text-slate-550">
          {overview.data ? (
            <>
              <div>
                {[overview.data.account.name ?? overview.data.account.id, overview.data.account.currency, overview.data.range.label].filter(Boolean).join(" · ")}
              </div>
              <div>Read from Meta at {time(overview.data.cachedAt)}</div>
            </>
          ) : null}
        </div>
      </div>

      {scope && (
        <div className="mb-4 flex flex-wrap items-center gap-3 rounded-lg border border-line-strong bg-surface px-3 py-2 text-sm">
          <span>
            Charts show only <strong>{scope.label}</strong>.
          </span>
          <button type="button" className="btn-ghost h-8 px-3 text-xs" onClick={() => setScope(null)}>
            Show the whole ad account
          </button>
        </div>
      )}

      {tokenProblem ? (
        <div role="alert" className="mb-4 rounded-lg border border-crit-line bg-crit-soft px-4 py-3 text-sm text-crit">
          {(tokenProblem as Error).message}
        </div>
      ) : null}
      {stale ? (
        <div className="mb-4 rounded-lg border border-warn/40 bg-warn-soft px-3 py-2 text-sm text-ink">
          Meta is busy, so this shows data read at {time(stale.cachedAt)}. {stale.staleReason}
        </div>
      ) : null}

      <OverviewSection overview={overview} currency={currency} leadTotal={leadTotal} tokenProblem={!!tokenProblem} volumeOn={volumeOn} setVolumeOn={setVolumeOn} />

      <section className="mt-6" aria-labelledby="mi-breakdowns">
        <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
          <h2 id="mi-breakdowns" className="text-base font-semibold text-ink">
            Who saw it, and where
          </h2>
          <RangeTabs options={BAR_METRICS} value={metric} onChange={setMetric} />
        </div>
        <div className="grid gap-4 lg:grid-cols-2">
          {BREAKDOWN_CARDS.map((c) => (
            <BreakdownCard key={c.by} by={c.by} title={c.title} qs={qs({ id: scopeId })} queryKey={[rangeKey, scopeId ?? "", nonce]} metric={metric} currency={currency} />
          ))}
        </div>
      </section>

      <section className="mt-6" aria-labelledby="mi-table">
        <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
          <h2 id="mi-table" className="text-base font-semibold text-ink">
            Everything in the ad account <span className="text-sm font-normal text-slate-550">· numbers for {overview.data?.range.label.toLowerCase() ?? "the chosen range"}</span>
          </h2>
          <RangeTabs
            options={LEVELS}
            value={level}
            onChange={(l) => {
              resetNonce();
              setLevel(l);
            }}
          />
        </div>
        <WhatsAppNote leads={leads.data} error={leads.error} />
        {entities.isLoading ? (
          <SkeletonCards count={3} />
        ) : entities.error ? (
          tokenProblem ? null : <ErrorNote error={entities.error} />
        ) : !entities.data || entities.data.entities.length === 0 ? (
          <EmptyState icon="campaigns" title="Nothing here yet">
            This ad account has no {LEVELS.find((l) => l.value === level)!.label.toLowerCase()}.
          </EmptyState>
        ) : (
          <>
            {entities.data.metricsError ? (
              <div className="mb-3 rounded-lg border border-warn/40 bg-warn-soft px-3 py-2 text-sm text-ink">Numbers unavailable: {entities.data.metricsError}</div>
            ) : null}
            <InsightsTable
              level={level}
              entities={entities.data.entities}
              currency={currency}
              leads={leadMap}
              scopeId={scopeId ?? null}
              onScope={(e: Entity) => {
                resetNonce();
                setScope({ id: e.id, label: `${level === "adset" ? "ad set" : level} “${e.name}”` });
                window.scrollTo?.({ top: 0, behavior: "smooth" });
              }}
            />
            {entities.data.truncated ? <p className="mt-2 text-xs text-slate-550">Only the first rows are shown — the account has more.</p> : null}
          </>
        )}
      </section>
    </div>
  );
}

/* ------------------------------------------------------------------ KPIs, daily charts, funnel */

function OverviewSection({
  overview,
  currency,
  leadTotal,
  tokenProblem,
  volumeOn,
  setVolumeOn,
}: {
  overview: { isLoading: boolean; error: unknown; data?: Overview };
  currency: string | null;
  leadTotal: number | null;
  tokenProblem: boolean;
  volumeOn: Record<string, boolean>;
  setVolumeOn: (fn: (v: Record<string, boolean>) => Record<string, boolean>) => void;
}) {
  if (overview.isLoading)
    return (
      <div role="status" aria-label="Loading" className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
        {Array.from({ length: 8 }).map((_, i) => (
          <div key={i} className="card">
            <Skeleton className="h-3 w-24" />
            <Skeleton className="mt-3 h-7 w-16" />
          </div>
        ))}
      </div>
    );
  if (overview.error) return tokenProblem ? null : <ErrorNote error={overview.error} />;
  const data = overview.data!;
  const t: Metrics | null = data.totals;
  if (!t)
    return (
      <EmptyState icon="insights" title="No delivery in this period">
        Meta has no impressions or spend for {data.range.label.toLowerCase()}. Try a longer range.
      </EmptyState>
    );
  const points = data.daily.map((d) => ({ date: d.date, spend: d.metrics.spend, impressions: d.metrics.impressions, clicks: d.metrics.clicks }));
  const volume = VOLUME.filter((s) => volumeOn[s.key]);
  return (
    <>
      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
        <StatTile label="Spend" value={t.spend} display={money(t.spend, currency)} sub={`CPC ${money(t.cpc, currency)} · CPM ${money(t.cpm, currency)}`} />
        <StatTile label="Impressions" value={t.impressions} display={count(t.impressions)} />
        <StatTile label="Reach" value={t.reach ?? 0} display={count(t.reach)} sub={t.frequency !== null ? `Frequency ${t.frequency}` : undefined} />
        <StatTile label="Clicks" value={t.clicks} display={count(t.clicks)} sub={`Link clicks ${count(t.linkClicks)}`} />
        <StatTile label="CTR" value={t.ctr ?? 0} display={pct(t.ctr)} />
        <StatTile label="Conversations" value={t.conversations} display={count(t.conversations)} sub="Messaging conversations started (7-day)" />
        <StatTile label="Cost per conversation" value={t.costPerConversation ?? 0} display={money(t.costPerConversation, currency)} />
        <StatTile label="WhatsApp chats from ads" value={leadTotal ?? 0} display={count(leadTotal)} sub="From our WhatsApp Inbox (approximate dates)" />
      </div>
      <div className="mt-4 grid gap-4 lg:grid-cols-2">
        <ChartCard title="Daily spend" subtitle={currency ?? undefined}>
          {points.length ? <AreaChart data={points} series={[{ key: "spend", label: "Spend", color: SERIES.clicked }]} valueFormat={(n) => money(n, currency)} /> : <ChartEmpty>No daily numbers</ChartEmpty>}
        </ChartCard>
        <ChartCard
          title="Daily impressions and clicks"
          right={<Legend items={VOLUME} active={volumeOn} onToggle={(k) => setVolumeOn((v) => ({ ...v, [k]: !v[k] }))} />}
        >
          {points.length && volume.length ? <AreaChart data={points} series={volume} /> : <ChartEmpty>{points.length ? "Pick a line above" : "No daily numbers"}</ChartEmpty>}
        </ChartCard>
      </div>
      <div className="mt-4">
        <ChartCard title="Funnel" subtitle="Impressions → link clicks → messaging conversations started">
          <Funnel
            stages={[
              { label: "Impressions", value: t.impressions, color: SERIES.sent },
              { label: "Link clicks", value: t.linkClicks, color: SERIES.opened },
              { label: "Conversations started", value: t.conversations, color: SERIES.clicked },
            ]}
          />
        </ChartCard>
      </div>
    </>
  );
}

/* ------------------------------------------------------------------ one breakdown chart (fails on its own) */

function BreakdownCard({
  by,
  title,
  qs,
  queryKey,
  metric,
  currency,
}: {
  by: BreakdownKey;
  title: string;
  qs: string;
  queryKey: (string | number)[];
  metric: BarMetric;
  currency: string | null;
}) {
  const q = useQuery({
    queryKey: ["automation", "meta-insights", "breakdown", by, ...queryKey],
    queryFn: () => api<Breakdown>(`${META_INSIGHTS_API}/breakdowns?${qs}&by=${by}`),
    staleTime: 5 * 60_000,
    retry: false,
  });
  const format = metric === "spend" ? (n: number) => money(n, currency) : (n: number) => fullNumber.format(n);
  return (
    <ChartCard title={title} subtitle={q.data?.stale ? `Data read at ${time(q.data.cachedAt)} (Meta busy)` : undefined}>
      {q.isLoading ? (
        <Skeleton className="h-[200px] w-full rounded-lg" />
      ) : q.error ? (
        isTokenProblem(q.error) ? <ChartEmpty>Waiting for a working token</ChartEmpty> : <ErrorNote error={q.error} />
      ) : !q.data || q.data.rows.length === 0 ? (
        <ChartEmpty>No data for this period</ChartEmpty>
      ) : (
        <BarChart label={title} bars={q.data.rows.map((r) => ({ label: r.label, group: r.group, value: r.metrics[metric] }))} format={format} />
      )}
    </ChartCard>
  );
}

/* ------------------------------------------------------------------ WhatsApp note */

function WhatsAppNote({ leads, error }: { leads?: WhatsAppLeads; error: unknown }) {
  if (error) return null;
  if (!leads) return null;
  if (!leads.available) return <p className="mb-3 text-xs text-slate-550">{leads.note}</p>;
  return (
    <p className="mb-3 text-xs text-slate-550">
      The “WhatsApp” column (Ads) counts people who messaged us by tapping a Click-to-WhatsApp ad — Meta tags their first message. 0 is expected until someone does.
      Names and numbers stay in the WhatsApp Inbox.
    </p>
  );
}

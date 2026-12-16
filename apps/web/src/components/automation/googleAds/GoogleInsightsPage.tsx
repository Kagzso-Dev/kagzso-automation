import { useRef, useState } from "react";
import { Link, Navigate } from "react-router-dom";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "../../../lib/api";
import { useAuth } from "../../../lib/auth";
import { useAutomationState } from "../../../lib/automation";
import { GOOGLE_ADS_PATH, useGoogleAds } from "../../../lib/googleAds";
import {
  GOOGLE_INSIGHTS_API,
  money,
  useGoogleInsights,
  type Breakdown,
  type BreakdownKey,
  type EntityLevel,
  type EntityList,
  type GoogleInsightsConfig,
  type Metrics,
  type Overview,
  type Range,
  type RangeKey,
} from "../../../lib/googleAdsInsights";
import { rangeParams } from "../../../lib/insightsRange";
import { pct } from "../../../lib/metaInsights";
import { fullNumber } from "../../../lib/numberFormat";
import { ChartCard, RangeTabs } from "../../charts";
import { ChartEmpty, StatTile } from "../../dashboard/parts";
import { PageHeader } from "../../PageHeader";
import { EmptyState, Skeleton, SkeletonCards } from "../../ui";
import { DailyCharts, InsightsRangePicker, KpiSkeleton, VOLUME_ALL_ON, type CustomDates, type VolumeOn } from "../insights/InsightsParts";
import { BarChart } from "../metaInsights/BarChart";
import { RetryCard, TableSkeleton } from "./GoogleAdsHistory";
import { GoogleInsightsTable } from "./GoogleInsightsTable";

// Google Ads → Insights (ENABLE_AUTOMATION + ENABLE_GOOGLE_ADS + ENABLE_GOOGLE_ADS_INSIGHTS, admins). READ-ONLY: KPIs,
// daily charts, results by device / location / keyword and a sortable table for a chosen range, with GET requests only.
// Pause / Resume / Create campaign stay on the Google Ads page. Any switch off, or not an admin: the Dashboard.

/** The route element: waits for the switches, then the page — or the Dashboard. */
export function GoogleInsightsGate() {
  const { user } = useAuth();
  const flag = useAutomationState();
  const admin = user?.role === "ADMIN";
  const page = useGoogleAds(!!flag.config && admin);
  const insights = useGoogleInsights(!!flag.config && admin && !!page.config);
  if (flag.loading || page.loading || insights.loading) return <SkeletonCards count={4} />;
  if (!flag.config || !admin || !page.config || !insights.config) return <Navigate to="/" replace />;
  return <GoogleInsightsPage config={insights.config} />;
}

const RANGES: { value: RangeKey; label: string }[] = [
  { value: "7d", label: "7 days" },
  { value: "30d", label: "30 days" },
  { value: "90d", label: "90 days" },
  { value: "custom", label: "Custom" },
];
const LEVELS: { value: EntityLevel; label: string }[] = [
  { value: "campaign", label: "Campaigns" },
  { value: "adgroup", label: "Ad groups" },
  { value: "ad", label: "Ads" },
];
type BarMetric = "impressions" | "clicks" | "spend" | "conversions";
const BAR_METRICS: { value: BarMetric; label: string }[] = [
  { value: "impressions", label: "Impressions" },
  { value: "clicks", label: "Clicks" },
  { value: "spend", label: "Spend" },
  { value: "conversions", label: "Conversions" },
];
const BREAKDOWN_CARDS: { by: BreakdownKey; title: string }[] = [
  { by: "device", title: "By device" },
  { by: "location", title: "By location (state or region)" },
  { by: "keyword", title: "By keyword" },
];
const DATA_KEY = ["automation", "google-ads-insights", "data"];
const time = (iso: string) => new Date(iso).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });
const message = (e: unknown) => (e instanceof Error ? e.message : "Something went wrong.");

export function GoogleInsightsPage({ config }: { config: GoogleInsightsConfig }) {
  const qc = useQueryClient();
  const [range, setRange] = useState<Range>({ key: "30d" });
  // "Custom" only opens the date boxes; the numbers change when a usable range is applied.
  const [picking, setPicking] = useState(false);
  const [draft, setDraft] = useState<CustomDates>({ since: "", until: "" });
  const [campaign, setCampaign] = useState<{ id: string; name: string } | null>(null);
  const [level, setLevel] = useState<EntityLevel>("campaign");
  const [metric, setMetric] = useState<BarMetric>("impressions");
  const [volumeOn, setVolumeOn] = useState<VolumeOn>(VOLUME_ALL_ON);

  // While "Refresh" is loading, requests skip the server's cache (the server allows that once a minute per query).
  const skipCache = useRef(false);
  const url = (extra: Record<string, string | undefined>, path = "") => `${GOOGLE_INSIGHTS_API}${path}?${rangeParams(range, { ...extra, refresh: skipCache.current ? "1" : undefined })}`;
  const rangeKey = rangeParams(range);
  // The campaign list always shows every campaign, so another one can be picked.
  const tableCampaign = level === "campaign" ? undefined : campaign?.id;

  const overview = useQuery({
    queryKey: [...DATA_KEY, "account", rangeKey, campaign?.id ?? ""],
    queryFn: () => api<Overview>(url({ level: "account", campaignId: campaign?.id })),
    staleTime: 5 * 60_000,
    retry: false,
  });
  const entities = useQuery({
    queryKey: [...DATA_KEY, level, rangeKey, tableCampaign ?? ""],
    queryFn: () => api<EntityList>(url({ level, campaignId: tableCampaign })),
    staleTime: 5 * 60_000,
    retry: false,
  });

  const refresh = () => {
    skipCache.current = true;
    void qc.refetchQueries({ queryKey: DATA_KEY, type: "active" }).finally(() => {
      skipCache.current = false;
    });
  };

  const data = overview.data;
  const currency = data?.account.currency ?? null;
  const stale = [data, entities.data].find((d) => d?.stale);
  const noData = !!data && !data.totals;
  // Nothing at all in the account: one clear message, no table of zeros. The same problem isn't reported twice either.
  const showTable = !(noData && !campaign) && !(overview.error && entities.error && message(overview.error) === message(entities.error));

  return (
    <div>
      <PageHeader
        title="Google Insights"
        subtitle="Read-only numbers from Google for every campaign, ad group and ad in the ad account, including ones made in Google Ads. Nothing on this page changes your ads."
        secondaryActions={[{ label: "Refresh", onClick: refresh, title: `Read again from Google (answers are kept for up to ${config.cacheMinutes} minutes)` }]}
      />
      <p className="-mt-2 mb-4 text-sm">
        <Link to={GOOGLE_ADS_PATH} className="text-accent-ink hover:underline">
          ← Back to Google Ads
        </Link>
      </p>

      <div className="card mb-4 flex flex-wrap items-end gap-4">
        <InsightsRangePicker
          options={RANGES}
          value={picking ? "custom" : range.key}
          onPick={(key) => {
            setPicking(key === "custom");
            if (key !== "custom") setRange({ key });
          }}
          draft={draft}
          setDraft={setDraft}
          maxRangeDays={config.maxRangeDays}
          onApply={(d) => setRange({ key: "custom", ...d })}
        />
        {data ? (
          <div className="ml-auto text-right text-xs text-slate-550">
            <div>
              {[data.account.name ?? "Google Ads account", data.account.currency, data.account.testAccount && "test account (ads never serve)", data.range.label].filter(Boolean).join(" · ")}
            </div>
            <div>{overview.isFetching ? "Reading from Google…" : `Read from Google at ${time(data.cachedAt)}`}</div>
          </div>
        ) : null}
      </div>

      {campaign && (
        <div className="mb-4 flex flex-wrap items-center gap-3 rounded-lg border border-line-strong bg-surface px-3 py-2 text-sm">
          <span>
            Insights show only campaign <strong>“{campaign.name}”</strong>.
          </span>
          <button type="button" className="btn-ghost h-8 px-3 text-xs" onClick={() => setCampaign(null)}>
            Show the whole ad account
          </button>
        </div>
      )}
      {stale ? (
        <div className="mb-4 rounded-lg border border-warn/40 bg-warn-soft px-3 py-2 text-sm text-ink">
          Google is busy, so this shows data read at {time(stale.cachedAt)}. {stale.staleReason}
        </div>
      ) : null}

      {overview.isLoading ? (
        <KpiSkeleton />
      ) : overview.error ? (
        <RetryCard
          title="Insights couldn't be loaded"
          error={overview.error}
          onRetry={() => void qc.refetchQueries({ queryKey: DATA_KEY, type: "active" })}
          busy={overview.isFetching}
        />
      ) : !data?.totals ? (
        <EmptyState icon="insights" title="No data yet — create and publish an ad to see insights">
          {campaign ? "This campaign" : "This account"} had no impressions, clicks or spend in this period ({data?.range.label}). If ads ran earlier, pick a longer range.
        </EmptyState>
      ) : (
        <>
          <Kpis totals={data.totals} currency={currency} />
          <DailyCharts daily={data.daily} currency={currency} formatMoney={(n) => money(n, currency)} volumeOn={volumeOn} setVolumeOn={setVolumeOn} />
          <section className="mt-6" aria-labelledby="gi-breakdowns">
            <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
              <h2 id="gi-breakdowns" className="text-base font-semibold text-ink">
                Where the results come from
              </h2>
              <RangeTabs options={BAR_METRICS} value={metric} onChange={setMetric} />
            </div>
            <div className="grid gap-4 lg:grid-cols-2">
              {BREAKDOWN_CARDS.map((c) => (
                <BreakdownCard key={c.by} title={c.title} queryKey={[...DATA_KEY, "breakdown", c.by, rangeKey, campaign?.id ?? ""]} url={() => url({ by: c.by, campaignId: campaign?.id }, "/breakdowns")} metric={metric} currency={currency} />
              ))}
            </div>
          </section>
        </>
      )}

      {showTable && (
        <section className="mt-6" aria-labelledby="gi-table">
          <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
            <h2 id="gi-table" className="text-base font-semibold text-ink">
              Results by {level === "adgroup" ? "ad group" : level}
            </h2>
            <RangeTabs options={LEVELS} value={level} onChange={setLevel} />
          </div>
          {entities.isLoading ? (
            <TableSkeleton head={["Name", "Status", "Spend", "Impressions", "Clicks", "CTR", "CPC", "Conversions"]} />
          ) : entities.error ? (
            <RetryCard title="The table couldn't be loaded" error={entities.error} onRetry={() => void entities.refetch()} busy={entities.isFetching} />
          ) : !entities.data?.entities.length ? (
            <EmptyState icon="campaigns" title="Nothing here yet">
              There are no {LEVELS.find((l) => l.value === level)!.label.toLowerCase()} to show.
            </EmptyState>
          ) : (
            <>
              {entities.data.metricsError ? (
                <div className="mb-3 rounded-lg border border-warn/40 bg-warn-soft px-3 py-2 text-sm text-ink">Numbers unavailable: {entities.data.metricsError}</div>
              ) : null}
              <GoogleInsightsTable level={level} entities={entities.data.entities} currency={currency} scopeId={campaign?.id ?? null} onScope={(e) => setCampaign({ id: e.id, name: e.name })} />
              {entities.data.truncated ? <p className="mt-2 text-xs text-slate-550">Only the first rows are shown — the account has more.</p> : null}
            </>
          )}
        </section>
      )}
    </div>
  );
}

/** One bar chart; it loads, and can fail, on its own. */
function BreakdownCard({ title, queryKey, url, metric, currency }: { title: string; queryKey: string[]; url: () => string; metric: BarMetric; currency: string | null }) {
  const q = useQuery({ queryKey, queryFn: () => api<Breakdown>(url()), staleTime: 5 * 60_000, retry: false });
  const format = metric === "spend" ? (n: number) => money(n, currency) : (n: number) => fullNumber.format(n);
  return (
    <ChartCard title={title} subtitle={q.data?.stale ? `Data read at ${time(q.data.cachedAt)} (Google is busy)` : undefined}>
      {q.isLoading ? (
        <Skeleton className="h-[200px] w-full rounded-lg" />
      ) : q.error ? (
        <RetryCard title="This chart couldn't be loaded" error={q.error} onRetry={() => void q.refetch()} busy={q.isFetching} />
      ) : !q.data?.rows.length ? (
        <ChartEmpty>No data for this period</ChartEmpty>
      ) : (
        <BarChart label={title} bars={q.data.rows.map((r) => ({ label: r.label, group: r.group, value: r.metrics[metric] }))} format={format} />
      )}
    </ChartCard>
  );
}

function Kpis({ totals: t, currency }: { totals: Metrics; currency: string | null }) {
  const n = (v: number) => fullNumber.format(v);
  return (
    <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
      <StatTile label="Spend" value={t.spend} display={money(t.spend, currency)} />
      <StatTile label="Impressions" value={t.impressions} display={n(t.impressions)} />
      <StatTile label="Clicks" value={t.clicks} display={n(t.clicks)} />
      <StatTile label="CTR" value={t.ctr ?? 0} display={pct(t.ctr)} />
      <StatTile label="CPC" value={t.cpc ?? 0} display={money(t.cpc, currency)} sub="Average cost per click" />
      <StatTile label="Conversions" value={t.conversions} display={n(t.conversions)} />
      <StatTile label="Cost / conv." value={t.costPerConversion ?? 0} display={money(t.costPerConversion, currency)} />
      <StatTile label="Conv. rate" value={t.conversionRate ?? 0} display={pct(t.conversionRate)} />
    </div>
  );
}

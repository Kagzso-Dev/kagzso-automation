import { useEffect, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { api } from "../../../lib/api";
import {
  GOOGLE_INSIGHTS_API,
  money,
  useGoogleInsights,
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
import { RangeTabs } from "../../charts";
import { StatTile } from "../../dashboard/parts";
import { EmptyState, ErrorNote, SkeletonCards } from "../../ui";
import { DailyCharts, InsightsRangePicker, KpiSkeleton, VOLUME_ALL_ON, type CustomDates, type VolumeOn } from "../insights/InsightsParts";
import { GoogleInsightsTable } from "./GoogleInsightsTable";

// Google Ads → Insights, the section above Campaigns (ENABLE_GOOGLE_ADS_INSIGHTS, admins): KPIs, daily charts and a
// sortable table for a chosen range. READ-ONLY: only GET requests. Switch off: renders nothing — the page is as before.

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
const time = (iso: string) => new Date(iso).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });
const message = (e: unknown) => (e instanceof Error ? e.message : "Something went wrong.");

/** `refreshSignal` changes each time the page's "Refresh" is pressed. */
export function GoogleInsightsSection({ refreshSignal }: { refreshSignal: number }) {
  const config = useGoogleInsights();
  return config ? <Insights config={config} refreshSignal={refreshSignal} /> : null;
}

function Insights({ config, refreshSignal }: { config: GoogleInsightsConfig; refreshSignal: number }) {
  const [range, setRange] = useState<Range>({ key: "30d" });
  // "Custom" only opens the date boxes; the numbers change when a usable range is applied.
  const [picking, setPicking] = useState(false);
  const [draft, setDraft] = useState<CustomDates>({ since: "", until: "" });
  const [campaign, setCampaign] = useState<{ id: string; name: string } | null>(null);
  const [level, setLevel] = useState<EntityLevel>("campaign");
  const [volumeOn, setVolumeOn] = useState<VolumeOn>(VOLUME_ALL_ON);

  // While "Refresh" is loading, requests skip the server's cache (the server allows that once a minute per query).
  const skipCache = useRef(false);
  const url = (extra: Record<string, string | undefined>) => `${GOOGLE_INSIGHTS_API}?${rangeParams(range, { ...extra, refresh: skipCache.current ? "1" : undefined })}`;
  const rangeKey = rangeParams(range);
  // The campaign list always shows every campaign, so another one can be picked.
  const tableCampaign = level === "campaign" ? undefined : campaign?.id;

  const overview = useQuery({
    queryKey: ["automation", "google-ads-insights", "account", rangeKey, campaign?.id ?? ""],
    queryFn: () => api<Overview>(url({ level: "account", campaignId: campaign?.id })),
    staleTime: 5 * 60_000,
    retry: false,
  });
  const entities = useQuery({
    queryKey: ["automation", "google-ads-insights", level, rangeKey, tableCampaign ?? ""],
    queryFn: () => api<EntityList>(url({ level, campaignId: tableCampaign })),
    staleTime: 5 * 60_000,
    retry: false,
  });

  const refetchOverview = overview.refetch;
  const refetchEntities = entities.refetch;
  const handled = useRef(refreshSignal);
  useEffect(() => {
    if (handled.current === refreshSignal) return;
    handled.current = refreshSignal;
    skipCache.current = true;
    void Promise.all([refetchOverview(), refetchEntities()]).finally(() => {
      skipCache.current = false;
    });
  }, [refreshSignal, refetchOverview, refetchEntities]);

  const data = overview.data;
  const currency = data?.account.currency ?? null;
  const stale = [data, entities.data].find((d) => d?.stale);
  const noData = !!data && !data.totals;
  // Nothing at all in the account: one clear message, no table of zeros. The same problem isn't reported twice either.
  const showTable = !(noData && !campaign) && !(overview.error && entities.error && message(overview.error) === message(entities.error));

  return (
    <section className="mb-6" aria-labelledby="google-ads-insights">
      <h2 id="google-ads-insights" className="mb-3 text-base font-semibold text-ink">
        Insights <span className="text-sm font-normal text-slate-550">· read-only numbers from Google Ads</span>
      </h2>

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
              {[data.account.name ?? data.account.id, data.account.currency, data.account.testAccount && "test account (ads never serve)", data.range.label].filter(Boolean).join(" · ")}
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
        <div role="alert">
          <EmptyState icon="insights" title="Insights couldn't be loaded">
            {message(overview.error)}
          </EmptyState>
        </div>
      ) : !data?.totals ? (
        <EmptyState icon="insights" title="No data yet — create and publish an ad to see insights">
          {campaign ? "This campaign" : "This account"} had no impressions, clicks or spend in this period ({data?.range.label}). If ads ran earlier, pick a longer range.
        </EmptyState>
      ) : (
        <>
          <Kpis totals={data.totals} currency={currency} />
          <DailyCharts daily={data.daily} currency={currency} formatMoney={(n) => money(n, currency)} volumeOn={volumeOn} setVolumeOn={setVolumeOn} />
        </>
      )}

      {showTable && (
        <div className="mt-4">
          <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
            <h3 className="text-sm font-semibold text-ink">Results by {level === "adgroup" ? "ad group" : level}</h3>
            <RangeTabs options={LEVELS} value={level} onChange={setLevel} />
          </div>
          {entities.isLoading ? (
            <SkeletonCards count={3} />
          ) : entities.error ? (
            <ErrorNote error={entities.error} />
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
        </div>
      )}
    </section>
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

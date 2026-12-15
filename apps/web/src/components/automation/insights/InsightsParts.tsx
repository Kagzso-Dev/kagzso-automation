import { customRangeProblem } from "../../../lib/insightsRange";
import { AreaChart, ChartCard, Legend, RangeTabs, SERIES } from "../../charts";
import { ChartEmpty } from "../../dashboard/parts";
import { Skeleton } from "../../ui";

// Shared by the read-only Insights views: Meta Ads → Insights and Google Ads → Insights.

export interface CustomDates {
  since: string;
  until: string;
}

const today = () => new Date().toISOString().slice(0, 10);

/** "Date range" tabs, plus From / To / Apply while `value` is "custom". The caller holds all state. */
export function InsightsRangePicker<K extends string>({
  options,
  value,
  onPick,
  draft,
  setDraft,
  maxRangeDays,
  onApply,
}: {
  options: { value: K; label: string }[];
  value: K;
  onPick: (key: K) => void;
  draft: CustomDates;
  setDraft: (fn: (d: CustomDates) => CustomDates) => void;
  maxRangeDays: number;
  /** Only called with a usable range. */
  onApply: (d: CustomDates) => void;
}) {
  const problem = customRangeProblem(draft.since, draft.until, maxRangeDays);
  return (
    <>
      <div>
        <div className="label mb-1">Date range</div>
        <RangeTabs options={options} value={value} onChange={onPick} />
      </div>
      {value === "custom" && (
        <form
          className="flex flex-wrap items-end gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            if (!problem) onApply(draft);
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
          <button className="btn-primary h-9 px-4 text-sm" disabled={!!problem}>
            Apply
          </button>
          {problem && (draft.since || draft.until) ? <span className="text-xs text-crit">{problem}</span> : null}
        </form>
      )}
    </>
  );
}

/** Placeholder for the KPI tiles while they load. */
export function KpiSkeleton({ tiles = 8 }: { tiles?: number }) {
  return (
    <div role="status" aria-label="Loading" className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
      {Array.from({ length: tiles }).map((_, i) => (
        <div key={i} className="card">
          <Skeleton className="h-3 w-24" />
          <Skeleton className="mt-3 h-7 w-16" />
        </div>
      ))}
    </div>
  );
}

const VOLUME = [
  { key: "impressions", label: "Impressions", color: SERIES.sent },
  { key: "clicks", label: "Clicks", color: SERIES.opened },
];
export type VolumeOn = Record<string, boolean>;
export const VOLUME_ALL_ON: VolumeOn = { impressions: true, clicks: true };

/** Two charts: spend per day, and impressions + clicks per day (each line can be switched off). */
export function DailyCharts({
  daily,
  currency,
  formatMoney,
  volumeOn,
  setVolumeOn,
}: {
  daily: { date: string; metrics: { spend: number; impressions: number; clicks: number } }[];
  currency: string | null;
  formatMoney: (n: number) => string;
  volumeOn: VolumeOn;
  setVolumeOn: (fn: (v: VolumeOn) => VolumeOn) => void;
}) {
  const points = daily.map((d) => ({ date: d.date, spend: d.metrics.spend, impressions: d.metrics.impressions, clicks: d.metrics.clicks }));
  const volume = VOLUME.filter((s) => volumeOn[s.key]);
  return (
    <div className="mt-4 grid gap-4 lg:grid-cols-2">
      <ChartCard title="Daily spend" subtitle={currency ?? undefined}>
        {points.length ? <AreaChart data={points} series={[{ key: "spend", label: "Spend", color: SERIES.clicked }]} valueFormat={formatMoney} /> : <ChartEmpty>No daily numbers</ChartEmpty>}
      </ChartCard>
      <ChartCard
        title="Daily impressions and clicks"
        right={<Legend items={VOLUME} active={volumeOn} onToggle={(k) => setVolumeOn((v) => ({ ...v, [k]: !v[k] }))} />}
      >
        {points.length && volume.length ? <AreaChart data={points} series={volume} /> : <ChartEmpty>{points.length ? "Pick a line above" : "No daily numbers"}</ChartEmpty>}
      </ChartCard>
    </div>
  );
}

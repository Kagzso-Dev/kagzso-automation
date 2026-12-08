import { SERIES } from "../../charts";

// Horizontal bars for Meta Ads → Insights breakdowns (charts.tsx has no bar chart; this is a small additive one in
// the same palette). Each row is labelled and its value is printed, so colour is never the only carrier.
// With groups (age × gender), every label gets one bar per group plus a legend.

export interface Bar {
  label: string;
  group: string | null;
  value: number;
}

const GROUP_COLOR: Record<string, string> = { Men: SERIES.sent, Women: SERIES.opened, Unknown: "#8a94a6" };
const colorOf = (group: string | null, i: number) => (group ? (GROUP_COLOR[group] ?? [SERIES.sent, SERIES.opened, SERIES.clicked][i % 3]!) : SERIES.sent);

export function BarChart({ bars, format, max = 12, label }: { bars: Bar[]; format: (n: number) => string; max?: number; label: string }) {
  const labels: string[] = [];
  for (const b of bars) if (!labels.includes(b.label)) labels.push(b.label);
  const groups: string[] = [];
  for (const b of bars) if (b.group && !groups.includes(b.group)) groups.push(b.group);
  const shown = labels
    .map((l) => ({ label: l, total: bars.filter((b) => b.label === l).reduce((s, b) => s + b.value, 0) }))
    .sort((a, b) => (groups.length ? a.label.localeCompare(b.label) : b.total - a.total))
    .slice(0, max);
  const top = Math.max(1, ...bars.map((b) => b.value));
  const hidden = labels.length - shown.length;

  return (
    <div role="figure" aria-label={label}>
      {groups.length > 0 && (
        <div className="mb-3 flex flex-wrap gap-3 text-xs text-slate-550">
          {groups.map((g, i) => (
            <span key={g} className="inline-flex items-center gap-1.5">
              <span className="inline-block h-2.5 w-2.5 rounded-sm" style={{ background: colorOf(g, i) }} aria-hidden="true" />
              {g}
            </span>
          ))}
        </div>
      )}
      <ul className="space-y-2.5">
        {shown.map(({ label: l }) => {
          const rows = groups.length ? groups.map((g) => bars.find((b) => b.label === l && b.group === g) ?? { label: l, group: g, value: 0 }) : bars.filter((b) => b.label === l);
          return (
            <li key={l}>
              <div className="mb-1 text-xs font-medium text-slate-550">{l}</div>
              <div className="space-y-1">
                {rows.map((b, i) => (
                  <div key={`${l}-${b.group ?? ""}`} className="flex items-center gap-2">
                    <div className="h-4 flex-1 overflow-hidden rounded bg-surface-muted">
                      <div className="h-full rounded" style={{ width: `${b.value > 0 ? Math.max((b.value / top) * 100, 1.5) : 0}%`, background: colorOf(b.group, i) }} />
                    </div>
                    <span className="w-24 shrink-0 text-right text-xs tabular-nums text-ink">
                      {b.group ? <span className="sr-only">{b.group}: </span> : null}
                      {format(b.value)}
                    </span>
                  </div>
                ))}
              </div>
            </li>
          );
        })}
      </ul>
      {hidden > 0 && <p className="mt-2 text-xs text-slate-550">+{hidden} more not shown</p>}
    </div>
  );
}

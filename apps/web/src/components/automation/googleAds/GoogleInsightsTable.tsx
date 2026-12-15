import { useMemo, useState } from "react";
import { money, sortEntities, type Entity, type EntityLevel, type Sort, type SortKey } from "../../../lib/googleAdsInsights";
import type { GoogleReviewState } from "../../../lib/googleAds";
import { pct } from "../../../lib/metaInsights";
import { fullNumber } from "../../../lib/numberFormat";
import { ROW_ACTIONS_CELL, TABLE_ROW } from "../../PageHeader";
import { Badge, Table, type BadgeTone } from "../../ui";

// Google Ads → Insights: every campaign / ad group / ad with its numbers for the chosen range. Every column sorts.
// Read-only: the only button narrows the charts above to that campaign.

const STATUS_TONE: Record<string, BadgeTone> = { ENABLED: "ok", PAUSED: "warn" };
const REVIEW_NOTE: Partial<Record<GoogleReviewState, string>> = { rejected: "Disapproved", in_review: "In review", limited: "Eligible (limited)" };
const COLUMNS: { key: SortKey; label: string }[] = [
  { key: "name", label: "Name" },
  { key: "status", label: "Status" },
  { key: "spend", label: "Spend" },
  { key: "impressions", label: "Impressions" },
  { key: "clicks", label: "Clicks" },
  { key: "ctr", label: "CTR" },
  { key: "cpc", label: "CPC" },
  { key: "conversions", label: "Conversions" },
  { key: "costPerConversion", label: "Cost / conv." },
  { key: "conversionRate", label: "Conv. rate" },
];
const isText = (k: SortKey) => k === "name" || k === "status";

export function GoogleInsightsTable({
  level,
  entities,
  currency,
  scopeId,
  onScope,
}: {
  level: EntityLevel;
  entities: Entity[];
  currency: string | null;
  scopeId: string | null;
  onScope: (e: Entity) => void;
}) {
  const [sort, setSort] = useState<Sort>({ key: "spend", desc: true });
  const rows = useMemo(() => sortEntities(entities, sort), [entities, sort]);
  // First click: numbers biggest first, text A to Z. Again: the other way round.
  const pick = (key: SortKey) => setSort((s) => (s.key === key ? { key, desc: !s.desc } : { key, desc: !isText(key) }));
  const head = COLUMNS.map((c) => {
    const on = sort.key === c.key;
    return (
      <button
        key={c.key}
        type="button"
        className="inline-flex items-center gap-1 whitespace-nowrap uppercase tracking-[0.06em] hover:text-ink"
        aria-label={`Sort by ${c.label}${on ? ` (now ${sort.desc ? "descending" : "ascending"})` : ""}`}
        onClick={() => pick(c.key)}
      >
        {c.label}
        <span aria-hidden="true" className={on ? "text-ink" : "opacity-30"}>
          {on ? (sort.desc ? "↓" : "↑") : "↕"}
        </span>
      </button>
    );
  });
  const cell = "px-4 py-2.5 font-mono text-xs";
  return (
    <Table head={[...head, ...(level === "campaign" ? [""] : [])]}>
      {rows.map((e) => {
        const m = e.metrics;
        const review = level === "ad" ? REVIEW_NOTE[e.reviewState] : undefined;
        return (
          <tr key={`${e.adsetId ?? ""}~${e.id}`} className={TABLE_ROW}>
            <td className="min-w-[14rem] px-4 py-2.5">
              <div className="font-medium text-ink">{e.name}</div>
              <div className="font-mono text-xs text-slate-500">
                {[e.id, e.campaignName && `campaign: ${e.campaignName}`, e.adsetName && `ad group: ${e.adsetName}`].filter(Boolean).join(" · ")}
              </div>
            </td>
            <td className="px-4 py-2.5">
              <Badge tone={STATUS_TONE[e.status ?? ""] ?? "neutral"}>{e.status ?? "—"}</Badge>
              {review ? <div className={`mt-1 text-xs ${e.reviewState === "rejected" ? "text-crit" : "text-slate-550"}`}>{[review, ...e.feedback].join(" · ")}</div> : null}
            </td>
            <td className={cell}>{money(m?.spend, currency)}</td>
            <td className={cell}>{m ? fullNumber.format(m.impressions) : "—"}</td>
            <td className={cell}>{m ? fullNumber.format(m.clicks) : "—"}</td>
            <td className={cell}>{pct(m?.ctr)}</td>
            <td className={cell}>{money(m?.cpc, currency)}</td>
            <td className={cell}>{m ? fullNumber.format(m.conversions) : "—"}</td>
            <td className={cell}>{money(m?.costPerConversion, currency)}</td>
            <td className={cell}>{pct(m?.conversionRate)}</td>
            {level === "campaign" && (
              <td className={ROW_ACTIONS_CELL}>
                <button type="button" className="btn-ghost h-8 px-3 text-xs" disabled={scopeId === e.id} aria-label={`Show insights for campaign ${e.name}`} onClick={() => onScope(e)}>
                  {scopeId === e.id ? "Showing" : "Charts"}
                </button>
              </td>
            )}
          </tr>
        );
      })}
    </Table>
  );
}

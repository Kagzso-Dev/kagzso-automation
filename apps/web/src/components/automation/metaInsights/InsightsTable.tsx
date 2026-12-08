import { fullNumber } from "../../../lib/numberFormat";
import { formatDateTime } from "../../../lib/schedule";
import { money, pct, type Entity, type EntityLevel, type ReviewState } from "../../../lib/metaInsights";
import { ROW_ACTIONS_CELL, TABLE_ROW } from "../../PageHeader";
import { Badge, Table, type BadgeTone } from "../../ui";

// Meta Ads → Insights: every campaign / ad set / ad in the ad account (also those made in Ads Manager), with its
// status, Meta's review feedback, dates and the numbers for the chosen range. Read-only: the only button narrows the
// charts above to that row.

const REVIEW: Record<ReviewState, { tone: BadgeTone; label: string }> = {
  in_review: { tone: "accent", label: "In review" },
  active: { tone: "ok", label: "Active" },
  rejected: { tone: "crit", label: "Rejected" },
  paused: { tone: "warn", label: "Paused" },
  issues: { tone: "crit", label: "With issues" },
  archived: { tone: "neutral", label: "Archived" },
  unknown: { tone: "neutral", label: "Other" },
};
const count = (v: number | null | undefined) => (v === null || v === undefined ? "—" : fullNumber.format(v));
const date = (v: string | null) => {
  if (!v) return "—";
  const t = Date.parse(v.replace(/([+-]\d{2})(\d{2})$/, "$1:$2"));
  return Number.isNaN(t) ? v : formatDateTime(new Date(t).toISOString());
};
const NOUN: Record<EntityLevel, string> = { campaign: "campaign", adset: "ad set", ad: "ad" };

export function InsightsTable({
  level,
  entities,
  currency,
  leads,
  scopeId,
  onScope,
}: {
  level: EntityLevel;
  entities: Entity[];
  currency: string | null;
  /** Ad level: WhatsApp conversations per ad id (null = not available). */
  leads: Map<string, number> | null;
  scopeId: string | null;
  onScope: (e: Entity) => void;
}) {
  const head = ["Name", "Status", "Review / issues", "Created", "Ends", "Spend", "Impressions", "Clicks", "CTR", "Conversations", "Cost / conversation"];
  if (level === "ad") head.push("WhatsApp");
  head.push("");
  return (
    <Table head={head}>
      {entities.map((e) => {
        const review = REVIEW[e.reviewState] ?? REVIEW.unknown;
        const notes = [...e.feedback, ...e.issues];
        const m = e.metrics;
        return (
          <tr key={e.id} className={TABLE_ROW}>
            <td className="px-4 py-2.5">
              <div className="font-medium text-ink">{e.name}</div>
              <div className="font-mono text-xs text-slate-500">
                {[e.id, e.campaignName && `campaign: ${e.campaignName}`, e.adsetName && `ad set: ${e.adsetName}`].filter(Boolean).join(" · ")}
              </div>
            </td>
            <td className="px-4 py-2.5">
              <Badge tone={review.tone}>{e.effectiveStatus ?? review.label}</Badge>
            </td>
            <td className="px-4 py-2.5 text-xs">
              {notes.length ? (
                <ul className="max-w-[20rem] list-disc pl-4 text-crit">
                  {notes.map((n) => (
                    <li key={n}>{n}</li>
                  ))}
                </ul>
              ) : (
                "—"
              )}
            </td>
            <td className="px-4 py-2.5 text-xs text-slate-550">{date(e.createdTime)}</td>
            <td className="px-4 py-2.5 text-xs text-slate-550">{e.endTime ? date(e.endTime) : "no end date"}</td>
            <td className="px-4 py-2.5 font-mono text-xs">{m ? money(m.spend, currency) : "—"}</td>
            <td className="px-4 py-2.5 font-mono text-xs">{count(m?.impressions)}</td>
            <td className="px-4 py-2.5 font-mono text-xs">{count(m?.clicks)}</td>
            <td className="px-4 py-2.5 font-mono text-xs">{m ? pct(m.ctr) : "—"}</td>
            <td className="px-4 py-2.5 font-mono text-xs">{count(m?.conversations)}</td>
            <td className="px-4 py-2.5 font-mono text-xs">{m ? money(m.costPerConversation, currency) : "—"}</td>
            {level === "ad" && <td className="px-4 py-2.5 font-mono text-xs">{leads ? count(leads.get(e.id) ?? 0) : "—"}</td>}
            <td className={ROW_ACTIONS_CELL}>
              <button
                type="button"
                className="btn-ghost h-8 px-3 text-xs"
                disabled={scopeId === e.id}
                aria-label={`Show charts for ${NOUN[level]} ${e.name}`}
                onClick={() => onScope(e)}
              >
                {scopeId === e.id ? "Showing" : "Charts"}
              </button>
            </td>
          </tr>
        );
      })}
    </Table>
  );
}

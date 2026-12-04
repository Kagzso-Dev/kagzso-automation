import { useState } from "react";
import { keepPreviousData, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "../../../lib/api";
import { type AdLogStatus, type AdsList, type AdsListItem, type PublishResult, type ReviewState } from "../../../lib/instagramAds";
import { META_ADS_API as ADS_API } from "../../../lib/metaAdsPage";
import { formatDateTime } from "../../../lib/schedule";
import { useConfirm } from "../../confirm";
import { ROW_ACTIONS_CELL, TABLE_ROW } from "../../PageHeader";
import { useToast } from "../../toast";
import { Badge, EmptyState, ErrorNote, Spinner, Table, type BadgeTone } from "../../ui";

// The Ads section of the Meta Ads page (ENABLE_META_ADS_PAGE, admins; a copy of ads/AdsHistory.tsx, unchanged): every "Create ad" with what it made,
// its live state on Meta (in review / active / rejected / paused) and Meta's rejection reasons. A paused ad can be
// published here — after a confirm that says it will start spending.

const LOG: Record<AdLogStatus, { tone: BadgeTone; label: string }> = {
  in_progress: { tone: "neutral", label: "Incomplete (paused)" },
  created_paused: { tone: "warn", label: "Created (paused)" },
  orphaned_paused: { tone: "crit", label: "Orphaned (paused)" },
  failed: { tone: "crit", label: "Failed" },
  published: { tone: "ok", label: "Published" },
  publish_failed: { tone: "crit", label: "Publish failed" },
};

const REVIEW: Record<ReviewState, { tone: BadgeTone; label: string }> = {
  in_review: { tone: "accent", label: "In review" },
  active: { tone: "ok", label: "Active" },
  rejected: { tone: "crit", label: "Rejected" },
  paused: { tone: "warn", label: "Paused" },
  issues: { tone: "crit", label: "Has issues" },
  archived: { tone: "neutral", label: "Archived" },
  unknown: { tone: "neutral", label: "Unknown" },
};

export function MetaAdsHistory() {
  const qc = useQueryClient();
  const confirm = useConfirm();
  const toast = useToast();
  const [page, setPage] = useState(1);
  const list = useQuery({
    queryKey: ["automation", "meta-ads", "ads", "list", page],
    queryFn: () => api<AdsList>(`${ADS_API}?page=${page}`),
    placeholderData: keepPreviousData,
    staleTime: 30_000,
  });
  const publish = useMutation({
    mutationFn: (adId: string) => api<PublishResult>(`${ADS_API}/${adId}/publish`, { method: "POST", json: { confirmSpend: true }, notify: false }),
    onSuccess: (r) => (r.note ? toast.success("Ad published", [r.note]) : toast.success("Ad published", ["Meta reviews it before it delivers."])),
    onSettled: () => void qc.invalidateQueries({ queryKey: ["automation", "meta-ads"] }),
  });

  const run = async (a: AdsListItem) => {
    const ok = await confirm({
      title: `Publish “${a.adName}”?`,
      body: "I understand this will start spending: the ad and its ad set are turned on. The campaign itself isn't changed — if it's paused, Resume it in the Campaigns table to deliver.",
      confirmText: "Publish",
      tone: "danger",
    });
    if (ok && a.adId) publish.mutate(a.adId);
  };

  if (list.isLoading) return <Spinner />;
  if (list.error) return <ErrorNote error={list.error} />;
  const data = list.data!;
  if (data.items.length === 0)
    return (
      <EmptyState icon="campaigns" title="No ads created here yet">
        Use “Create ad”, or “Add ad” on a campaign. Ads are created paused.
      </EmptyState>
    );
  const pages = Math.max(1, Math.ceil(data.total / data.pageSize));

  return (
    <>
      {data.liveError && <div className="mb-3 rounded-lg border border-warn/40 bg-warn-soft px-3 py-2 text-sm text-ink">Live status unavailable: {data.liveError}</div>}
      {publish.error ? (
        <div className="mb-3">
          <ErrorNote error={publish.error} />
        </div>
      ) : null}
      <Table head={["Ad", "Campaign", "Here", "On Meta", "Review feedback", "Created", ""]}>
        {data.items.map((a) => {
          const log = LOG[a.status] ?? { tone: "neutral" as const, label: a.status };
          const review = a.live ? REVIEW[a.live.reviewState] : null;
          const reasons = [...(a.live?.feedback ?? []), ...(a.live?.issues ?? [])];
          const canPublish = !!a.adId && (a.status === "created_paused" || a.status === "publish_failed") && a.live?.reviewState !== "active";
          return (
            <tr key={a.buildId} className={TABLE_ROW}>
              <td className="px-4 py-2.5">
                <div className="font-medium text-ink">{a.adName}</div>
                <div className="font-mono text-xs text-slate-500">
                  {[a.adsetId && `ad set ${a.adsetId}`, a.creativeId && `creative ${a.creativeId}`, a.adId && `ad ${a.adId}`].filter(Boolean).join(" · ") || "—"}
                </div>
              </td>
              <td className="px-4 py-2.5 text-xs">{a.campaignName ?? a.campaignId ?? "—"}</td>
              <td className="px-4 py-2.5">
                <Badge tone={log.tone}>{log.label}</Badge>
                {a.errorMessage && (a.status !== "published" ? <div className="mt-1 max-w-[18rem] text-xs text-crit">{a.errorMessage}</div> : null)}
              </td>
              <td className="px-4 py-2.5">{review ? <Badge tone={review.tone}>{review.label}</Badge> : <span className="text-xs text-slate-500">—</span>}</td>
              <td className="px-4 py-2.5 text-xs">
                {reasons.length ? (
                  <ul className="max-w-[20rem] list-disc pl-4 text-crit">
                    {reasons.map((r) => (
                      <li key={r}>{r}</li>
                    ))}
                  </ul>
                ) : (
                  "—"
                )}
              </td>
              <td className="px-4 py-2.5 text-xs text-slate-550">
                {formatDateTime(a.createdAt)}
                <div>{a.createdByEmail}</div>
              </td>
              <td className={ROW_ACTIONS_CELL}>
                {canPublish && (
                  <button type="button" className="btn-ghost h-8 px-3 text-xs" aria-label={`Publish ${a.adName}`} disabled={publish.isPending} onClick={() => void run(a)}>
                    Publish
                  </button>
                )}
              </td>
            </tr>
          );
        })}
      </Table>
      {pages > 1 && (
        <div className="mt-3 flex items-center justify-end gap-2 text-sm">
          <button type="button" className="btn-ghost h-8 px-3" disabled={page <= 1} onClick={() => setPage(page - 1)}>
            Previous
          </button>
          <span className="text-slate-550">
            Page {page} of {pages}
          </span>
          <button type="button" className="btn-ghost h-8 px-3" disabled={page >= pages} onClick={() => setPage(page + 1)}>
            Next
          </button>
        </div>
      )}
    </>
  );
}

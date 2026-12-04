import { useState } from "react";
import { keepPreviousData, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "../../../lib/api";
import { GOOGLE_ADS_API, money, type GoogleAdLogStatus, type GoogleAdsList, type GoogleAdsListItem, type GoogleReviewState } from "../../../lib/googleAds";
import { formatDateTime } from "../../../lib/schedule";
import { useConfirm } from "../../confirm";
import { ROW_ACTIONS_CELL, TABLE_ROW } from "../../PageHeader";
import { useToast } from "../../toast";
import { Badge, EmptyState, ErrorNote, Spinner, Table, type BadgeTone } from "../../ui";

// The Ads section of the Google Ads page (ENABLE_GOOGLE_ADS, admins): every "Create ad" with what it made, its live
// state in Google Ads and Google's policy review. A paused ad can be published here — after a confirm that says it
// will start spending (ad + ad group + campaign are turned on together).

const LOG: Record<GoogleAdLogStatus, { tone: BadgeTone; label: string }> = {
  in_progress: { tone: "neutral", label: "Incomplete" },
  created_paused: { tone: "warn", label: "Created (paused)" },
  failed: { tone: "crit", label: "Failed (nothing made)" },
  published: { tone: "ok", label: "Published" },
  publish_failed: { tone: "crit", label: "Publish failed" },
};

const REVIEW: Record<GoogleReviewState, { tone: BadgeTone; label: string }> = {
  in_review: { tone: "accent", label: "In review" },
  active: { tone: "ok", label: "Eligible" },
  limited: { tone: "warn", label: "Eligible (limited)" },
  rejected: { tone: "crit", label: "Disapproved" },
  paused: { tone: "warn", label: "Paused" },
  archived: { tone: "neutral", label: "Removed" },
  unknown: { tone: "neutral", label: "Unknown" },
};

export function GoogleAdsHistory() {
  const qc = useQueryClient();
  const confirm = useConfirm();
  const toast = useToast();
  const [page, setPage] = useState(1);
  const list = useQuery({
    queryKey: ["automation", "google-ads", "ads", "list", page],
    queryFn: () => api<GoogleAdsList>(`${GOOGLE_ADS_API}?page=${page}`),
    placeholderData: keepPreviousData,
    staleTime: 30_000,
  });
  const publish = useMutation({
    mutationFn: (buildId: string) => api(`${GOOGLE_ADS_API}/builds/${buildId}/publish`, { method: "POST", json: { confirmSpend: true }, notify: false }),
    onSuccess: () => toast.success("Ad published", ["Google reviews it before it serves."]),
    onSettled: () => void qc.invalidateQueries({ queryKey: ["automation", "google-ads"] }),
  });
  const run = async (a: GoogleAdsListItem) => {
    const ok = await confirm({
      title: `Publish “${a.adName}”?`,
      body: "I understand this will start spending: the ad, its ad group and its campaign are turned on.",
      confirmText: "Publish",
      tone: "danger",
    });
    if (ok) publish.mutate(a.buildId);
  };

  if (list.isLoading) return <Spinner />;
  if (list.error) return <ErrorNote error={list.error} />;
  const data = list.data!;
  if (data.items.length === 0)
    return (
      <EmptyState icon="campaigns" title="No Google ads created here yet">
        Use “Create ad”. Everything is created paused.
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
      <Table head={["Ad", "Campaign", "Budget & dates", "Here", "In Google Ads", "Policy", "Created", ""]}>
        {data.items.map((a) => {
          const log = LOG[a.status] ?? { tone: "neutral" as const, label: a.status };
          const review = a.live ? REVIEW[a.live.reviewState] : null;
          const canPublish = (a.status === "created_paused" || a.status === "publish_failed") && !!a.adId;
          return (
            <tr key={a.buildId} className={TABLE_ROW}>
              <td className="px-4 py-2.5">
                <div className="font-medium text-ink">{a.adName}</div>
                <div className="font-mono text-xs text-slate-500">
                  {[a.campaignId && `campaign ${a.campaignId}`, a.adGroupId && `ad group ${a.adGroupId}`, a.adId && `ad ${a.adId}`, `${a.keywordCount} keywords`].filter(Boolean).join(" · ")}
                </div>
              </td>
              <td className="px-4 py-2.5 text-xs">{a.campaignName ?? "—"}</td>
              <td className="px-4 py-2.5 font-mono text-xs">
                {a.dailyBudget ? `${money(a.dailyBudget, a.currency)} / day` : "—"}
                <div>
                  {a.startDate ?? "?"} → {a.endDate ?? "?"}
                </div>
              </td>
              <td className="px-4 py-2.5">
                <Badge tone={log.tone}>{log.label}</Badge>
                {a.errorMessage && a.status !== "published" ? <div className="mt-1 max-w-[18rem] text-xs text-crit">{a.errorMessage}</div> : null}
              </td>
              <td className="px-4 py-2.5">{review ? <Badge tone={review.tone}>{review.label}</Badge> : <span className="text-xs text-slate-500">—</span>}</td>
              <td className="px-4 py-2.5 text-xs">
                {a.live?.feedback.length ? (
                  <ul className="max-w-[20rem] list-disc pl-4 text-crit">
                    {a.live.feedback.map((r) => (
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

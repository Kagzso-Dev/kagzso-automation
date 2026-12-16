import { useState, type ReactNode } from "react";
import { keepPreviousData, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "../../../lib/api";
import { GOOGLE_ADS_API, isCampaignRunning, money, type GoogleAdLogStatus, type GoogleAdsList, type GoogleAdsListItem, type GoogleReviewState } from "../../../lib/googleAds";
import { formatDateTime } from "../../../lib/schedule";
import { useConfirm, type ConfirmOptions } from "../../confirm";
import { ROW_ACTIONS_CELL, TABLE_ROW } from "../../PageHeader";
import { useToast } from "../../toast";
import { Badge, EmptyState, ErrorNote, Skeleton, Table, type BadgeTone } from "../../ui";

// The Ads section of the Google Ads page (ENABLE_GOOGLE_ADS, admins): every "Create campaign" / "Add ad group" with what
// it made, its live state in Google Ads and Google's policy review. A paused ad can be published here: that turns on the
// ad and its ad group, never the campaign. Also here, for this page, the wizard and Google Insights: the publish
// question, the skeleton rows and the error card with Retry.

/** Skeleton rows under the table's own header, while it loads. */
export function TableSkeleton({ head, rows = 4 }: { head: ReactNode[]; rows?: number }) {
  return (
    <div role="status" aria-label="Loading">
      <Table head={head}>
        {Array.from({ length: rows }).map((_, r) => (
          <tr key={r} className={TABLE_ROW}>
            {head.map((_h, c) => (
              <td key={c} className="px-4 py-2.5">
                <Skeleton className={c === 0 ? "h-4 w-40" : "h-4 w-16"} />
              </td>
            ))}
          </tr>
        ))}
      </Table>
    </div>
  );
}

/** Something couldn't be loaded: what happened, in plain words, and Retry. */
export function RetryCard({ title, error, onRetry, busy }: { title: string; error: unknown; onRetry: () => void; busy: boolean }) {
  return (
    <div role="alert">
      <EmptyState icon="campaigns" title={title}>
        <p>{error instanceof Error && error.message ? error.message : "Something went wrong."}</p>
        <button type="button" className="btn-ghost mt-4 h-9 px-4 text-sm" disabled={busy} onClick={onRetry}>
          {busy ? "Trying again…" : "Retry"}
        </button>
      </EmptyState>
    </div>
  );
}

export function publishQuestion(adName: string, campaignRunning: boolean): ConfirmOptions {
  return campaignRunning
    ? {
        title: `Publish “${adName}” in a running campaign?`,
        body: "This campaign is already running, so the new ad group can start spending immediately from its daily budget. To avoid that, cancel and pause the campaign first.",
        confirmText: "Publish and start spending",
        tone: "danger",
      }
    : { title: `Publish “${adName}”?`, body: "The ad and its ad group are turned on. The campaign stays paused, so nothing spends until you press Resume on the campaign.", confirmText: "Publish" };
}

type Published = { campaignRunning: boolean };
/**
 * Asks, then publishes. The server looks at the campaign again: if it turns out to be running and that wasn't the
 * question asked, it refuses, and the "can start spending immediately" question is asked before anything is turned on.
 * Null = cancelled or failed (see `error`).
 */
export function usePublishAd() {
  const qc = useQueryClient();
  const confirm = useConfirm();
  const m = useMutation({
    mutationFn: (v: { buildId: string; confirmSpend: boolean }) => api<Published>(`${GOOGLE_ADS_API}/builds/${v.buildId}/publish`, { method: "POST", json: { confirmSpend: v.confirmSpend }, notify: false }),
    onSettled: () => void qc.invalidateQueries({ queryKey: ["automation", "google-ads"] }),
  });
  const publish = async (ad: { buildId: string; adName: string; campaignRunning: boolean }): Promise<Published | null> => {
    if (!(await confirm(publishQuestion(ad.adName, ad.campaignRunning)))) return null;
    try {
      return await m.mutateAsync({ buildId: ad.buildId, confirmSpend: ad.campaignRunning });
    } catch (err) {
      if (ad.campaignRunning || !isCampaignRunning(err)) return null;
      return (await confirm(publishQuestion(ad.adName, true))) ? m.mutateAsync({ buildId: ad.buildId, confirmSpend: true }).catch(() => null) : null;
    }
  };
  return { publish, isPending: m.isPending, error: m.error };
}

const HEAD = ["Ad", "Campaign", "Budget & dates", "Here", "In Google Ads", "Policy", "Created", ""];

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
  const toast = useToast();
  const [page, setPage] = useState(1);
  const list = useQuery({
    queryKey: ["automation", "google-ads", "ads", "list", page],
    queryFn: () => api<GoogleAdsList>(`${GOOGLE_ADS_API}?page=${page}`),
    placeholderData: keepPreviousData,
    staleTime: 30_000,
  });
  const publish = usePublishAd();
  const run = async (a: GoogleAdsListItem) => {
    const done = await publish.publish({ buildId: a.buildId, adName: a.adName, campaignRunning: a.live?.campaignStatus === "ENABLED" });
    if (done) toast.success("Ad published", [done.campaignRunning ? "Google reviews it before it serves." : "The campaign is still paused: press Resume on it to start."]);
  };

  if (list.isLoading) return <TableSkeleton head={HEAD} rows={3} />;
  if (list.error) return <RetryCard title="The ads couldn't be loaded" error={list.error} onRetry={() => void list.refetch()} busy={list.isFetching} />;
  const data = list.data!;
  if (data.items.length === 0)
    return (
      <EmptyState icon="campaigns" title="No ads created here yet">
        Use “Create campaign” or “Add ad group”. Everything is created paused.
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
      <Table head={HEAD}>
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

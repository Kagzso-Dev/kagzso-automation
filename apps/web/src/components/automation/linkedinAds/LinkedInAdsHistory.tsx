import { useState } from "react";
import { keepPreviousData, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "../../../lib/api";
import { LI_ADS_API, money, type LiAdLogStatus, type LiAdsList, type LiAdsListItem, type LiPublishResult, type LiReviewState } from "../../../lib/linkedinAds";
import { formatDateTime } from "../../../lib/schedule";
import { useConfirm } from "../../confirm";
import { ROW_ACTIONS_CELL, TABLE_ROW } from "../../PageHeader";
import { useToast } from "../../toast";
import { Badge, EmptyState, ErrorNote, Spinner, Table, type BadgeTone } from "../../ui";

// The Ads section of the LinkedIn Automation page (ENABLE_LINKEDIN_AD_CREATION, admins): every "Create ad" with what it
// made, its live state on LinkedIn (draft / in review / active / rejected / paused) and LinkedIn's rejection reasons.
// A draft ad can be published here — after a confirm that says it will start spending.

const LOG: Record<LiAdLogStatus, { tone: BadgeTone; label: string }> = {
  in_progress: { tone: "neutral", label: "Incomplete (draft)" },
  created_draft: { tone: "warn", label: "Created (draft)" },
  orphaned_draft: { tone: "crit", label: "Orphaned (draft)" },
  failed: { tone: "crit", label: "Failed" },
  published: { tone: "ok", label: "Published" },
  publish_failed: { tone: "crit", label: "Publish failed" },
};

const REVIEW: Record<LiReviewState, { tone: BadgeTone; label: string }> = {
  draft: { tone: "neutral", label: "Draft" },
  in_review: { tone: "accent", label: "In review" },
  active: { tone: "ok", label: "Active" },
  rejected: { tone: "crit", label: "Rejected" },
  paused: { tone: "warn", label: "Paused" },
  issues: { tone: "crit", label: "Not serving" },
  archived: { tone: "neutral", label: "Archived" },
  unknown: { tone: "neutral", label: "Unknown" },
};

export function LinkedInAdsHistory() {
  const qc = useQueryClient();
  const confirm = useConfirm();
  const toast = useToast();
  const [page, setPage] = useState(1);
  const list = useQuery({
    queryKey: ["automation", "linkedin", "ads", "list", page],
    queryFn: () => api<LiAdsList>(`${LI_ADS_API}?page=${page}`),
    placeholderData: keepPreviousData,
    staleTime: 30_000,
  });
  const publish = useMutation({
    mutationFn: (creativeId: string) => api<LiPublishResult>(`${LI_ADS_API}/${creativeId}/publish`, { method: "POST", json: { confirmSpend: true }, notify: false }),
    onSuccess: (r) => (r.note ? toast.success("Ad published", [r.note]) : toast.success("Ad published", ["LinkedIn reviews it before it delivers."])),
    onSettled: () => void qc.invalidateQueries({ queryKey: ["automation", "linkedin"] }),
  });

  const run = async (a: LiAdsListItem) => {
    const ok = await confirm({
      title: `Publish “${a.adName}”?`,
      body: `I understand this will start spending: the ad and its campaign are turned on${a.groupCreatedHere ? ", and the campaign group made with it" : ""}. A campaign group picked from your account isn't changed — if it isn't active, activate it in Campaign Manager to deliver.`,
      confirmText: "Publish",
      tone: "danger",
    });
    if (ok && a.creativeId) publish.mutate(a.creativeId);
  };

  if (list.isLoading) return <Spinner />;
  if (list.error) return <ErrorNote error={list.error} />;
  const data = list.data!;
  if (data.items.length === 0)
    return (
      <EmptyState icon="campaigns" title="No LinkedIn ads created here yet">
        Use “Create ad”, or “Add ad” on a campaign. Ads are created as drafts.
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
      <Table head={["Ad", "Campaign", "Budget", "Here", "On LinkedIn", "Review feedback", "Created", ""]}>
        {data.items.map((a) => {
          const log = LOG[a.status] ?? { tone: "neutral" as const, label: a.status };
          const review = a.live ? REVIEW[a.live.reviewState] : null;
          const reasons = [...(a.live?.feedback ?? []), ...(a.live?.issues ?? [])];
          const canPublish = !!a.creativeId && (a.status === "created_draft" || a.status === "publish_failed") && a.live?.reviewState !== "active";
          return (
            <tr key={a.buildId} className={TABLE_ROW}>
              <td className="px-4 py-2.5">
                <div className="font-medium text-ink">{a.adName}</div>
                <div className="font-mono text-xs text-slate-500">
                  {[
                    a.campaignGroupId && `group ${a.campaignGroupId}${a.groupCreatedHere ? " (new)" : ""}`,
                    a.campaignId && `campaign ${a.campaignId}${a.campaignCreatedHere ? " (new)" : ""}`,
                    a.postUrn && `post ${a.postUrn}`,
                    a.creativeId && `creative ${a.creativeId}`,
                  ]
                    .filter(Boolean)
                    .join(" · ") || "—"}
                </div>
              </td>
              <td className="px-4 py-2.5 text-xs">{a.campaignName ?? a.campaignId ?? "—"}</td>
              <td className="px-4 py-2.5 font-mono text-xs">{a.dailyBudget ? `${money(a.dailyBudget, a.currency)} / day` : "—"}</td>
              <td className="px-4 py-2.5">
                <Badge tone={log.tone}>{log.label}</Badge>
                {a.errorMessage && a.status !== "published" ? <div className="mt-1 max-w-[18rem] text-xs text-crit">{a.errorMessage}</div> : null}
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

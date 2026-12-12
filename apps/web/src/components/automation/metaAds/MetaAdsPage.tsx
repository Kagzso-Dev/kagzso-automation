import { useState } from "react";
import { Navigate } from "react-router-dom";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "../../../lib/api";
import { useAuth } from "../../../lib/auth";
import { useAutomationState, type AutomationCampaign, type CampaignList, type CampaignState } from "../../../lib/automation";
import { OBJECTIVE_LABEL, unsupportedReason } from "../../../lib/instagramAds";
import { META_ADS_API, money, useMetaAdsPage, type MetaAdsConfig } from "../../../lib/metaAdsPage";
import { fullNumber } from "../../../lib/numberFormat";
import { useConfirm } from "../../confirm";
import { PageHeader, ROW_ACTIONS_CELL, TABLE_ROW } from "../../PageHeader";
import { Tooltip } from "../../Tooltip";
import { Badge, EmptyState, ErrorNote, SkeletonCards, Spinner, Table, type BadgeTone } from "../../ui";
import { BrandIcon } from "../BrandIcons";
import { MetaInsightsLink } from "../metaInsights/MetaInsightsLink";
import { MetaAdsHistory } from "./MetaAdsHistory";
import { MetaAdsWizard } from "./MetaAdsWizard";

// The "Meta Ads" page (ENABLE_AUTOMATION + ENABLE_META_ADS_PAGE, admins): every campaign in the Meta ad account
// (Facebook and Instagram), with spend and results; Create ad / Add ad (Facebook and / or Instagram placements, all
// paused, required end date); Pause / Resume; an Ads section. Its own page and endpoints (/api/automation/meta-ads) —
// the Instagram Automation page is unchanged. Flag off, or not an admin: the address goes to the Dashboard.

/** The route element: waits for both switches, then the page — or the Dashboard. */
export function MetaAdsGate() {
  const { user } = useAuth();
  const flag = useAutomationState();
  const admin = user?.role === "ADMIN";
  const meta = useMetaAdsPage(!!flag.config && admin);
  if (flag.loading || meta.loading) return <Spinner />;
  if (!flag.config || !admin || !meta.config) return <Navigate to="/" replace />;
  return <MetaAdsPage config={meta.config} />;
}

const STATE_TONE: Record<CampaignState, BadgeTone> = { active: "ok", paused: "warn", draft: "neutral", ended: "neutral", other: "accent" };
const count = (v: number | null) => (v === null ? "—" : fullNumber.format(v));
const PLACEMENT: Record<string, string> = { instagram: "Instagram", automatic: "Automatic (Advantage+)", other: "Facebook / other", none: "No ad sets yet" };

type MetaCampaignList = CampaignList & { account: { id: string; name: string | null; currency: string | null; status: string | null } | null };

export function MetaAdsPage({ config }: { config: MetaAdsConfig }) {
  const qc = useQueryClient();
  const confirm = useConfirm();
  const [wizard, setWizard] = useState<{ campaignId: string | null } | null>(null);
  const list = useQuery({
    queryKey: ["automation", "meta-ads", "campaigns"],
    queryFn: () => api<MetaCampaignList>(`${META_ADS_API}/campaigns`),
    staleTime: 60_000,
  });
  const act = useMutation({
    mutationFn: ({ c, action }: { c: AutomationCampaign; action: "pause" | "resume" }) =>
      api(`${META_ADS_API}/campaigns/${encodeURIComponent(c.id)}/${action}`, { method: "POST", json: { name: c.name }, notify: action === "pause" ? "Campaign paused" : "Campaign resumed" }),
    onSettled: () => void qc.invalidateQueries({ queryKey: ["automation", "meta-ads", "campaigns"] }),
  });
  const run = async (c: AutomationCampaign, action: "pause" | "resume") => {
    const ok = await confirm(
      action === "pause"
        ? { title: `Pause “${c.name}”?`, body: "Its ads stop showing until you resume it.", confirmText: "Pause" }
        : { title: `Resume “${c.name}”?`, body: "It can start showing ads and spending its budget right away.", confirmText: "Resume", tone: "danger" },
    );
    if (ok) act.mutate({ c, action });
  };

  const connected = !!list.data;
  const currency = list.data?.account?.currency ?? list.data?.currency ?? null;
  const campaigns = list.data?.campaigns ?? [];

  return (
    <div>
      <PageHeader
        title="Meta Ads"
        logo={<BrandIcon brand="meta" size={30} />}
        subtitle="Facebook and Instagram ads through Meta's Marketing API. Everything is created paused, with an end date; nothing spends until you publish and resume."
        primaryAction={{ label: "Create ad", onClick: () => setWizard({ campaignId: null }), disabled: !connected, title: connected ? "Create a Facebook / Instagram ad (it starts paused)" : "Connect Meta ads first" }}
        secondaryActions={[{ label: "Refresh", onClick: () => void qc.invalidateQueries({ queryKey: ["automation", "meta-ads"] }), title: "Load campaigns again" }]}
      />

      <MetaInsightsLink />
      <div className="card">
        <div className="font-semibold text-ink">Meta ad account</div>
        {list.isLoading ? (
          <span className="text-sm text-slate-550">Checking the connection…</span>
        ) : list.error ? (
          <ErrorNote error={list.error} />
        ) : (
          <div className="text-sm text-ink">{[list.data?.account?.name ?? list.data?.account?.id, currency, list.data?.account?.status].filter(Boolean).join(" · ") || "Connected"}</div>
        )}
      </div>

      <section className="mt-6" aria-labelledby="meta-ads-campaigns">
        <h2 id="meta-ads-campaigns" className="mb-3 text-base font-semibold text-ink">
          Campaigns <span className="text-sm font-normal text-slate-550">· spend and results for the last 30 days</span>
        </h2>
        {list.isLoading ? (
          <SkeletonCards count={4} />
        ) : list.error ? (
          <EmptyState icon="campaigns" title="Meta ads aren't reachable">
            {list.error instanceof Error ? list.error.message : "Check the connection."}
          </EmptyState>
        ) : campaigns.length === 0 ? (
          <EmptyState icon="campaigns" title="No campaigns yet">
            Use “Create ad” to start one. It is created paused, without spending anything.
          </EmptyState>
        ) : (
          <>
            {list.data?.metricsError ? (
              <div className="mb-3 rounded-lg border border-warn/40 bg-warn-soft px-3 py-2 text-sm text-ink">Spend and results unavailable: {list.data.metricsError}</div>
            ) : null}
            {act.error ? (
              <div className="mb-3">
                <ErrorNote error={act.error} />
              </div>
            ) : null}
            <Table head={["Campaign", "Status", "Objective", "Placement", "Daily budget", "Spend", "Impressions", "Clicks", "Results", ""]}>
              {campaigns.map((c) => {
                const reason = unsupportedReason(c.objective, config.supportedObjectives);
                const add = (
                  <button type="button" className="btn-ghost h-8 px-3 text-xs" disabled={!!reason} onClick={() => setWizard({ campaignId: c.id })} aria-label={`Add ad to ${c.name}`}>
                    Add ad
                  </button>
                );
                return (
                  <tr key={c.id} className={TABLE_ROW}>
                    <td className="px-4 py-2.5">
                      <div className="font-medium text-ink">{c.name}</div>
                      <div className="font-mono text-xs text-slate-500">{c.id}</div>
                    </td>
                    <td className="px-4 py-2.5">
                      <Badge tone={STATE_TONE[c.state]}>{c.status || c.state}</Badge>
                    </td>
                    <td className="px-4 py-2.5 text-xs">{OBJECTIVE_LABEL[c.objective ?? ""] ?? c.objective ?? "—"}</td>
                    <td className="px-4 py-2.5 text-xs">{PLACEMENT[c.placement ?? "none"] ?? "—"}</td>
                    <td className="px-4 py-2.5 font-mono text-xs">{c.dailyBudget === null ? "—" : money(c.dailyBudget, c.currency ?? currency)}</td>
                    <td className="px-4 py-2.5 font-mono text-xs">{c.spend === null ? "—" : money(c.spend, c.currency ?? currency)}</td>
                    <td className="px-4 py-2.5 font-mono text-xs">{count(c.impressions)}</td>
                    <td className="px-4 py-2.5 font-mono text-xs">{count(c.clicks)}</td>
                    <td className="px-4 py-2.5 font-mono text-xs">{count(c.conversions)}</td>
                    <td className={ROW_ACTIONS_CELL}>
                      {reason ? (
                        <Tooltip label={reason} describe>
                          {add}
                        </Tooltip>
                      ) : (
                        add
                      )}
                      {c.canPause ? (
                        <button type="button" className="btn-ghost h-8 px-3 text-xs" disabled={act.isPending} onClick={() => void run(c, "pause")}>
                          Pause
                        </button>
                      ) : c.canResume ? (
                        <button type="button" className="btn-ghost h-8 px-3 text-xs" disabled={act.isPending} onClick={() => void run(c, "resume")}>
                          Resume
                        </button>
                      ) : null}
                    </td>
                  </tr>
                );
              })}
            </Table>
          </>
        )}
      </section>

      {connected && (
        <section className="mt-6" aria-labelledby="meta-ads-ads">
          <h2 id="meta-ads-ads" className="mb-3 text-base font-semibold text-ink">
            Ads <span className="text-sm font-normal text-slate-550">· created on this page, with Meta's review status</span>
          </h2>
          <MetaAdsHistory />
        </section>
      )}

      {wizard && <MetaAdsWizard config={config} campaigns={campaigns} initialCampaignId={wizard.campaignId} currency={currency} onClose={() => setWizard(null)} />}
    </div>
  );
}

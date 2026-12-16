import { useState } from "react";
import { Navigate } from "react-router-dom";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "../../../lib/api";
import { useAuth } from "../../../lib/auth";
import { useAutomationState } from "../../../lib/automation";
import { GOOGLE_ADS_API, money, useGoogleAds, type GoogleAdsConfig, type GoogleCampaign, type GoogleCampaignList } from "../../../lib/googleAds";
import { fullNumber } from "../../../lib/numberFormat";
import { useConfirm } from "../../confirm";
import { PageHeader, ROW_ACTIONS_CELL, TABLE_ROW } from "../../PageHeader";
import { Tooltip } from "../../Tooltip";
import { Badge, EmptyState, ErrorNote, Spinner, Table, type BadgeTone } from "../../ui";
import { BrandIcon } from "../BrandIcons";
import { GoogleAdsHistory, RetryCard, TableSkeleton } from "./GoogleAdsHistory";
import { GoogleAdsWizard } from "./GoogleAdsWizard";
import { GoogleInsightsLink } from "./GoogleInsightsLink";

// The "Google Ads" page (ENABLE_AUTOMATION + ENABLE_GOOGLE_ADS, admins), laid out like the Meta Ads page: an Insights card
// (ENABLE_GOOGLE_ADS_INSIGHTS), the account, its campaigns with last-30-day spend and results, Pause / Resume, "Create
// campaign" (one Search campaign) and "Add ad group" (everything paused, with an end date), and an Ads section. Publish
// turns on an ad and its ad group; only Resume turns on a campaign. Flag off, or not an admin: the Dashboard.

/** The route element: waits for both switches, then the page — or the Dashboard. */
export function GoogleAdsGate() {
  const { user } = useAuth();
  const flag = useAutomationState();
  const admin = user?.role === "ADMIN";
  const g = useGoogleAds(!!flag.config && admin);
  if (flag.loading || g.loading) return <Spinner />;
  if (!flag.config || !admin || !g.config) return <Navigate to="/" replace />;
  return <GoogleAdsPage config={g.config} />;
}

const STATE_TONE: Record<GoogleCampaign["state"], BadgeTone> = { active: "ok", paused: "warn", ended: "neutral", other: "accent" };
const HEAD = ["Campaign", "Status", "Objective", "Network", "Daily budget", "Spend", "Impressions", "Clicks", "Conversions", ""];
const count = (v: number | null) => (v === null ? "—" : fullNumber.format(v));
const endText = (c: GoogleCampaign) => (c.endDate ? `${c.state === "ended" ? "ended" : "ends"} ${c.endDate}` : "no end date");

export function GoogleAdsPage({ config }: { config: GoogleAdsConfig }) {
  const qc = useQueryClient();
  const confirm = useConfirm();
  const [wizard, setWizard] = useState<{ campaign: GoogleCampaign | null } | null>(null);
  const list = useQuery({
    queryKey: ["automation", "google-ads", "campaigns"],
    queryFn: () => api<GoogleCampaignList>(`${GOOGLE_ADS_API}/campaigns`),
    staleTime: 60_000,
  });
  const act = useMutation({
    mutationFn: ({ c, action }: { c: GoogleCampaign; action: "pause" | "resume" }) =>
      api(`${GOOGLE_ADS_API}/campaigns/${encodeURIComponent(c.id)}/${action}`, { method: "POST", json: { name: c.name }, notify: action === "pause" ? "Campaign paused" : "Campaign resumed" }),
    onSettled: () => void qc.invalidateQueries({ queryKey: ["automation", "google-ads", "campaigns"] }),
  });
  const run = async (c: GoogleCampaign, action: "pause" | "resume") => {
    const ok = await confirm(
      action === "pause"
        ? { title: `Pause “${c.name}”?`, body: "Its ads stop showing until you resume it.", confirmText: "Pause" }
        : { title: `Resume “${c.name}”?`, body: "It can start showing ads and spending its budget right away.", confirmText: "Resume", tone: "danger" },
    );
    if (ok) act.mutate({ c, action });
  };

  const connected = !!list.data;
  const account = list.data?.account;
  const currency = account?.currency ?? list.data?.currency ?? null;
  const campaigns = list.data?.campaigns ?? [];

  return (
    <div>
      <PageHeader
        title="Google Ads"
        logo={<BrandIcon brand="google" size={30} />}
        subtitle="Google Search ads through the Google Ads API. Everything is created paused, with an end date; nothing spends until you publish and resume."
        primaryAction={{ label: "Create campaign", onClick: () => setWizard({ campaign: null }), disabled: !connected, title: connected ? "Create a Google Search campaign (it starts paused)" : "Connect Google Ads first" }}
        secondaryActions={[{ label: "Refresh", onClick: () => void qc.invalidateQueries({ queryKey: ["automation", "google-ads"] }), title: "Load campaigns again" }]}
      />

      <GoogleInsightsLink />
      <div className="card">
        <div className="font-semibold text-ink">Google Ads account</div>
        {list.isLoading ? (
          <span className="text-sm text-slate-550">Checking the connection…</span>
        ) : connected ? (
          <div className="text-sm text-ink">{[account?.name, currency, account?.status].filter(Boolean).join(" · ") || "Connected"}</div>
        ) : (
          <span className="text-sm text-slate-550">Not available right now</span>
        )}
      </div>

      <section className="mt-6" aria-labelledby="google-ads-campaigns">
        <h2 id="google-ads-campaigns" className="mb-3 text-base font-semibold text-ink">
          Campaigns <span className="text-sm font-normal text-slate-550">· spend and results for the last 30 days</span>
        </h2>
        {list.isLoading ? (
          <TableSkeleton head={HEAD} />
        ) : !connected ? (
          <RetryCard title="Google Ads isn't reachable" error={list.error} onRetry={() => void list.refetch()} busy={list.isFetching} />
        ) : campaigns.length === 0 ? (
          <EmptyState icon="campaigns" title="No campaigns yet">
            Use “Create campaign” to start one. It is created paused, without spending anything.
          </EmptyState>
        ) : (
          <>
            {list.data.metricsError ? (
              <div className="mb-3 rounded-lg border border-warn/40 bg-warn-soft px-3 py-2 text-sm text-ink">Spend and results unavailable: {list.data.metricsError}</div>
            ) : null}
            {act.error ? (
              <div className="mb-3">
                <ErrorNote error={act.error} />
              </div>
            ) : null}
            <Table head={HEAD}>
              {campaigns.map((c) => {
                const add = (
                  <button type="button" className="btn-ghost h-8 px-3 text-xs" disabled={!!c.addAdGroupBlocked} onClick={() => setWizard({ campaign: c })} aria-label={`Add ad group to ${c.name}`}>
                    Add ad group
                  </button>
                );
                return (
                  <tr key={c.id} className={TABLE_ROW}>
                    <td className="px-4 py-2.5">
                      <div className="font-medium text-ink">{c.name}</div>
                      <div className="font-mono text-xs text-slate-500">{c.id}</div>
                    </td>
                    <td className="px-4 py-2.5">
                      <Badge tone={STATE_TONE[c.state]}>{c.state === "ended" ? "ENDED" : c.status || "—"}</Badge>
                      <div className="mt-1 whitespace-nowrap text-xs text-slate-500">{endText(c)}</div>
                    </td>
                    <td className="px-4 py-2.5 text-xs">{c.objective}</td>
                    <td className="px-4 py-2.5 text-xs">{c.network ?? "—"}</td>
                    <td className="px-4 py-2.5 font-mono text-xs">{c.dailyBudget === null ? "—" : money(c.dailyBudget, c.currency ?? currency)}</td>
                    <td className="px-4 py-2.5 font-mono text-xs">{c.spend === null ? "—" : money(c.spend, c.currency ?? currency)}</td>
                    <td className="px-4 py-2.5 font-mono text-xs">{count(c.impressions)}</td>
                    <td className="px-4 py-2.5 font-mono text-xs">{count(c.clicks)}</td>
                    <td className="px-4 py-2.5 font-mono text-xs">{count(c.conversions)}</td>
                    {/* relative: keeps the tooltip's screen-reader text inside the scrolling table (it widened the page on phones). */}
                    <td className={`relative ${ROW_ACTIONS_CELL}`}>
                      {c.addAdGroupBlocked ? (
                        <Tooltip label={c.addAdGroupBlocked} describe>
                          {add}
                        </Tooltip>
                      ) : (
                        add
                      )}
                      {c.canPause ? (
                        <button type="button" className="ml-2 btn-ghost h-8 px-3 text-xs" disabled={act.isPending} onClick={() => void run(c, "pause")}>
                          Pause
                        </button>
                      ) : c.canResume ? (
                        <button type="button" className="ml-2 btn-ghost h-8 px-3 text-xs" disabled={act.isPending} onClick={() => void run(c, "resume")}>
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
        <section className="mt-6" aria-labelledby="google-ads-ads">
          <h2 id="google-ads-ads" className="mb-3 text-base font-semibold text-ink">
            Ads <span className="text-sm font-normal text-slate-550">· created on this page, with Google's review status</span>
          </h2>
          <GoogleAdsHistory />
        </section>
      )}

      {wizard && <GoogleAdsWizard config={config} campaign={wizard.campaign} currency={currency} onClose={() => setWizard(null)} />}
    </div>
  );
}

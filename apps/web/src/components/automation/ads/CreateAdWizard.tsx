import { useEffect, useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "../../../lib/api";
import type { AutomationCampaign } from "../../../lib/automation";
import {
  ADS_API,
  CTA_LABEL,
  OBJECTIVE_LABEL,
  unsupportedReason,
  type AdsConfig,
  type BuildResult,
  type CampaignCheck,
  type PublishResult,
  type Readiness,
} from "../../../lib/instagramAds";
import { ErrorNote, Modal, Spinner } from "../../ui";
import { MediaStep, mediaProblem, useMediaUploads, type AdFormat } from "./MediaStep";

// "Create ad" (Instagram Automation, ENABLE_AD_CREATION, admins). Five steps:
//   1 Campaign · 2 Audience, budget & placements · 3 Media · 4 Ad details · 5 Review & publish
// "Create paused" makes ad set + creative + ad, all PAUSED (nothing spends). "Create and publish" also turns the ad and
// ad set on — only with the "I understand this will start spending" box ticked. The campaign itself is never changed.
// When the wizard opens, the readiness check (token permission, Page ↔ Instagram ↔ ad account) runs; a failing check
// is shown and creating is blocked, instead of failing later.

const STEPS = ["Campaign", "Audience, budget & placements", "Media", "Ad details", "Review & publish"] as const;
const POSITIONS = [
  ["feed", "Feed"],
  ["stories", "Stories"],
  ["reels", "Reels"],
] as const;

const parseCountries = (s: string) =>
  [...new Set(s.split(/[\s,;]+/).map((c) => c.trim().toUpperCase()).filter(Boolean))];
const toIso = (local: string) => (local ? new Date(local).toISOString() : null);
const isHttps = (s: string) => {
  try {
    const u = new URL(s.trim());
    return u.protocol === "https:" && u.hostname.includes(".");
  } catch {
    return false;
  }
};

export function CreateAdWizard({
  config,
  campaigns,
  initialCampaignId,
  currency,
  onClose,
}: {
  config: AdsConfig;
  campaigns: AutomationCampaign[];
  initialCampaignId: string | null;
  currency: string | null;
  onClose: () => void;
}) {
  const qc = useQueryClient();
  const [step, setStep] = useState(initialCampaignId ? 1 : 0);

  // 1 campaign
  const eligible = campaigns.filter((c) => c.state !== "ended");
  const [campaignId, setCampaignId] = useState(initialCampaignId ?? "");
  // 2 audience, budget, placements
  const [adsetName, setAdsetName] = useState("");
  const [budget, setBudget] = useState("");
  const [start, setStart] = useState("");
  const [end, setEnd] = useState("");
  const [countries, setCountries] = useState("IN");
  const [ageMin, setAgeMin] = useState(18);
  const [ageMax, setAgeMax] = useState(65);
  const [goal, setGoal] = useState("");
  const [billing, setBilling] = useState("IMPRESSIONS");
  const [positions, setPositions] = useState<string[]>(["feed", "stories", "reels"]);
  // 3 media
  const [format, setFormat] = useState<AdFormat>("image");
  const media = useMediaUploads(config.limits);
  // 4 details
  const [adName, setAdName] = useState("");
  const [primaryText, setPrimaryText] = useState("");
  const [headline, setHeadline] = useState("");
  const [cta, setCta] = useState(config.callToActions[0] ?? "LEARN_MORE");
  const [link, setLink] = useState("https://");
  // 5 review
  const [confirmSpend, setConfirmSpend] = useState(false);

  const readiness = useQuery({
    queryKey: ["automation", "instagram", "ads", "readiness"],
    queryFn: () => api<Readiness>(`${ADS_API}/readiness`),
    staleTime: 60_000,
  });
  const campaign = useQuery({
    queryKey: ["automation", "instagram", "ads", "campaign", campaignId],
    queryFn: () => api<CampaignCheck>(`${ADS_API}/campaigns/${encodeURIComponent(campaignId)}`),
    enabled: /^\d+$/.test(campaignId),
    staleTime: 60_000,
  });
  const objective = campaign.data?.objective ?? campaigns.find((c) => c.id === campaignId)?.objective ?? null;
  const goals = useMemo(() => (objective ? (config.goals[objective] ?? []) : []), [config.goals, objective]);
  const goalRule = goals.find((g) => g.value === goal);

  // A goal that fits the campaign, and a billing event that fits the goal.
  useEffect(() => {
    if (goals.length && !goals.some((g) => g.value === goal)) setGoal(goals[0]!.value);
  }, [goals, goal]);
  useEffect(() => {
    if (goalRule && !goalRule.billing.includes(billing)) setBilling(goalRule.billing[0]!);
  }, [goalRule, billing]);
  useEffect(() => {
    if (goalRule?.videoOnly && format !== "video") setFormat("video");
  }, [goalRule, format]);
  useEffect(() => {
    const c = campaigns.find((x) => x.id === campaignId);
    if (c && !adsetName) setAdsetName(`${c.name} · Instagram`);
    if (c && !adName) setAdName(`${c.name} · ad`);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [campaignId]);

  /* ------------------------------------------------------------ step checks */

  const hasBudget = !!campaign.data?.hasBudget;
  const step1 = !campaignId
    ? "Pick a campaign."
    : campaign.isLoading
      ? "Checking the campaign…"
      : campaign.error
        ? (campaign.error as Error).message
        : !campaign.data?.supported
          ? (campaign.data?.unsupportedReason ?? unsupportedReason(objective, config.supportedObjectives))
          : null;
  const countryList = parseCountries(countries);
  const step2 = !adsetName.trim()
    ? "Name the ad set."
    : !hasBudget && !(Number(budget) > 0)
      ? "Set a daily budget (this campaign has none of its own)."
      : countryList.length === 0 || countryList.some((c) => !/^[A-Z]{2}$/.test(c))
        ? "Countries are 2-letter codes, like IN or US."
        : ageMin > ageMax
          ? "Minimum age is above maximum age."
          : positions.length === 0
            ? "Pick at least one placement."
            : end && Date.parse(end) - (start ? Date.parse(start) : Date.now()) < 24 * 3_600_000
              ? "End time must be at least 24 hours after the start."
              : !goalRule
                ? "Pick an optimization goal."
                : null;
  const step3 = mediaProblem(format, media.items) ?? (goalRule?.videoOnly && format !== "video" ? `${goalRule.label} needs a single video.` : null);
  const step4 = !adName.trim()
    ? "Name the ad."
    : !primaryText.trim()
      ? "Write the primary text."
      : primaryText.length > 2200
        ? "Primary text is at most 2,200 characters."
        : !headline.trim()
          ? "Write a headline."
          : !isHttps(link)
            ? "The destination link must be a full https:// address."
            : null;
  const problems = [step1, step2, step3, step4];
  const blockedByReadiness = readiness.data ? !readiness.data.ready : false;
  const allValid = problems.every((p) => p === null) && !blockedByReadiness && !readiness.isLoading;

  /* ------------------------------------------------------------ create + publish */

  const body = () => ({
    adName: adName.trim(),
    adset: {
      campaignId,
      name: adsetName.trim(),
      ...(hasBudget ? {} : { dailyBudget: Number(budget) }),
      startTime: toIso(start),
      endTime: toIso(end),
      countries: countryList,
      ageMin,
      ageMax,
      optimizationGoal: goal,
      billingEvent: billing,
      positions,
    },
    creative: {
      name: `${adName.trim()} · creative`,
      format,
      media: media.items.map((m) => (m.kind === "image" ? { kind: "image" as const, hash: m.hash! } : { kind: "video" as const, videoId: m.videoId! })),
      primaryText: primaryText.trim(),
      headline: headline.trim(),
      callToAction: cta,
      link: link.trim(),
    },
  });

  const [created, setCreated] = useState<BuildResult | null>(null);
  const [published, setPublished] = useState<PublishResult | null>(null);
  const refreshLists = () => void qc.invalidateQueries({ queryKey: ["automation", "instagram"] });

  const build = useMutation({
    mutationFn: () => api<BuildResult>(`${ADS_API}/build`, { method: "POST", json: body(), notify: "Ad created (paused)" }),
    onSuccess: (r) => {
      setCreated(r);
      refreshLists();
    },
    onError: refreshLists, // a partial build is in the Ads list
  });
  const publish = useMutation({
    mutationFn: (adId: string) => api<PublishResult>(`${ADS_API}/${adId}/publish`, { method: "POST", json: { confirmSpend: true }, notify: "Ad published" }),
    onSuccess: (r) => {
      setPublished(r);
      refreshLists();
    },
  });
  const createAndPublish = async () => {
    const r = created ?? (await build.mutateAsync().catch(() => null));
    if (r) publish.mutate(r.adId);
  };
  const busy = build.isPending || publish.isPending;

  /* ------------------------------------------------------------ render */

  const canNext = problems[step] === null;
  const selectedCampaign = campaigns.find((c) => c.id === campaignId);

  return (
    <Modal open onClose={onClose} title="Create Instagram ad" wide>
      <ol className="mb-4 flex flex-wrap gap-x-4 gap-y-1 text-xs" aria-label="Steps">
        {STEPS.map((s, i) => (
          <li key={s} aria-current={i === step ? "step" : undefined} className={i === step ? "font-semibold text-ink" : i < step ? "text-slate-550" : "text-slate-400"}>
            {i + 1}. {s}
          </li>
        ))}
      </ol>

      <Readout readiness={readiness.data} loading={readiness.isLoading} error={readiness.error} />

      <div className="text-sm">
        {step === 0 && (
          <div>
            <label className="label" htmlFor="ad-campaign">
              Campaign
            </label>
            <select id="ad-campaign" className="input mb-3" value={campaignId} onChange={(e) => setCampaignId(e.target.value)}>
              <option value="">Choose a campaign…</option>
              {eligible.map((c) => {
                const reason = unsupportedReason(c.objective, config.supportedObjectives);
                return (
                  <option key={c.id} value={c.id} disabled={!!reason}>
                    {c.name} · {OBJECTIVE_LABEL[c.objective ?? ""] ?? c.objective ?? "?"}
                    {reason ? " (not supported here)" : ""}
                  </option>
                );
              })}
            </select>
            {campaign.data && (
              <p className="text-slate-550">
                {OBJECTIVE_LABEL[campaign.data.objective ?? ""] ?? campaign.data.objective} campaign, currently {campaign.data.status?.toLowerCase() ?? "unknown"}.{" "}
                {campaign.data.hasBudget ? "It has its own budget, so the ad set won't need one." : "It has no budget of its own: you'll set the ad set's daily budget."}
              </p>
            )}
          </div>
        )}

        {step === 1 && (
          <div className="grid gap-x-4 sm:grid-cols-2">
            <div className="sm:col-span-2">
              <label className="label" htmlFor="ad-adset-name">
                Ad set name
              </label>
              <input id="ad-adset-name" className="input mb-3" value={adsetName} maxLength={200} onChange={(e) => setAdsetName(e.target.value)} />
            </div>
            {hasBudget ? (
              <p className="mb-3 rounded-lg border border-line bg-surface-muted px-3 py-2 text-[13px] text-slate-550 sm:col-span-2">
                Budget: set on the campaign (shared by its ad sets).
              </p>
            ) : (
              <div className="sm:col-span-2">
                <label className="label" htmlFor="ad-budget">
                  Daily budget{currency ? ` (${currency})` : ""}
                </label>
                <input id="ad-budget" className="input mb-3" type="number" min="0.01" step="0.01" inputMode="decimal" value={budget} onChange={(e) => setBudget(e.target.value)} />
              </div>
            )}
            <div>
              <label className="label" htmlFor="ad-start">
                Start (optional — default: when published)
              </label>
              <input id="ad-start" className="input mb-3" type="datetime-local" value={start} onChange={(e) => setStart(e.target.value)} />
            </div>
            <div>
              <label className="label" htmlFor="ad-end">
                End (optional)
              </label>
              <input id="ad-end" className="input mb-3" type="datetime-local" value={end} onChange={(e) => setEnd(e.target.value)} />
            </div>
            <div className="sm:col-span-2">
              <label className="label" htmlFor="ad-countries">
                Countries (2-letter codes, comma-separated)
              </label>
              <input id="ad-countries" className="input mb-3" value={countries} onChange={(e) => setCountries(e.target.value)} placeholder="IN, US" />
            </div>
            <div>
              <label className="label" htmlFor="ad-age-min">
                Minimum age
              </label>
              <input id="ad-age-min" className="input mb-3" type="number" min={18} max={65} value={ageMin} onChange={(e) => setAgeMin(Number(e.target.value))} />
            </div>
            <div>
              <label className="label" htmlFor="ad-age-max">
                Maximum age (65 = 65+)
              </label>
              <input id="ad-age-max" className="input mb-3" type="number" min={18} max={65} value={ageMax} onChange={(e) => setAgeMax(Number(e.target.value))} />
            </div>
            <div>
              <label className="label" htmlFor="ad-goal">
                Optimization goal
              </label>
              <select id="ad-goal" className="input mb-3" value={goal} onChange={(e) => setGoal(e.target.value)}>
                {goals.map((g) => (
                  <option key={g.value} value={g.value}>
                    {g.label}
                    {g.videoOnly ? " (video)" : ""}
                  </option>
                ))}
              </select>
            </div>
            <div>
              <label className="label" htmlFor="ad-billing">
                Billing event
              </label>
              <select id="ad-billing" className="input mb-3" value={billing} onChange={(e) => setBilling(e.target.value)}>
                {(goalRule?.billing ?? ["IMPRESSIONS"]).map((b) => (
                  <option key={b} value={b}>
                    {b === "IMPRESSIONS" ? "Impressions" : b === "LINK_CLICKS" ? "Link clicks" : b === "THRUPLAY" ? "ThruPlay" : b}
                  </option>
                ))}
              </select>
            </div>
            <fieldset className="sm:col-span-2">
              <legend className="label">Placements (Instagram only)</legend>
              <div className="flex flex-wrap gap-4">
                {POSITIONS.map(([v, label]) => (
                  <label key={v} className="flex items-center gap-2">
                    <input
                      type="checkbox"
                      checked={positions.includes(v)}
                      onChange={(e) => setPositions((p) => (e.target.checked ? [...p, v] : p.filter((x) => x !== v)))}
                    />
                    {label}
                  </label>
                ))}
              </div>
            </fieldset>
          </div>
        )}

        {step === 2 && <MediaStep format={format} onFormat={setFormat} media={media} positions={positions} limits={config.limits} />}

        {step === 3 && (
          <div>
            <label className="label" htmlFor="ad-name">
              Ad name
            </label>
            <input id="ad-name" className="input mb-3" value={adName} maxLength={200} onChange={(e) => setAdName(e.target.value)} />
            <label className="label" htmlFor="ad-text">
              Primary text <span className="font-normal text-slate-500">({primaryText.length} / 2,200)</span>
            </label>
            <textarea id="ad-text" className="input mb-3 min-h-[6rem]" value={primaryText} onChange={(e) => setPrimaryText(e.target.value)} />
            <label className="label" htmlFor="ad-headline">
              Headline
            </label>
            <input id="ad-headline" className="input mb-3" value={headline} maxLength={255} onChange={(e) => setHeadline(e.target.value)} />
            <div className="grid gap-x-4 sm:grid-cols-2">
              <div>
                <label className="label" htmlFor="ad-cta">
                  Call to action
                </label>
                <select id="ad-cta" className="input mb-3" value={cta} onChange={(e) => setCta(e.target.value)}>
                  {config.callToActions.map((c) => (
                    <option key={c} value={c}>
                      {CTA_LABEL[c] ?? c}
                    </option>
                  ))}
                </select>
              </div>
              <div>
                <label className="label" htmlFor="ad-link">
                  Destination link
                </label>
                <input id="ad-link" className="input mb-3" type="url" value={link} onChange={(e) => setLink(e.target.value)} placeholder="https://…" />
              </div>
            </div>
          </div>
        )}

        {step === 4 && (
          <div className="space-y-3">
            <dl className="grid grid-cols-[9rem_1fr] gap-x-3 gap-y-1.5 rounded-xl border border-line bg-surface-muted p-4">
              <dt className="text-slate-550">Campaign</dt>
              <dd className="text-ink">
                {selectedCampaign?.name ?? campaignId} ({OBJECTIVE_LABEL[objective ?? ""] ?? objective})
              </dd>
              <dt className="text-slate-550">Ad set</dt>
              <dd className="text-ink">{adsetName}</dd>
              <dt className="text-slate-550">Budget</dt>
              <dd className="text-ink">{hasBudget ? "Campaign budget" : `${budget} ${currency ?? ""} per day`}</dd>
              <dt className="text-slate-550">Audience</dt>
              <dd className="text-ink">
                {countryList.join(", ")} · ages {ageMin}–{ageMax === 65 ? "65+" : ageMax}
              </dd>
              <dt className="text-slate-550">Placements</dt>
              <dd className="text-ink">Instagram {positions.map((p) => POSITIONS.find(([v]) => v === p)?.[1]).join(", ")}</dd>
              <dt className="text-slate-550">Goal</dt>
              <dd className="text-ink">
                {goalRule?.label} · billed per {billing.toLowerCase().replace("_", " ")}
              </dd>
              <dt className="text-slate-550">Media</dt>
              <dd className="text-ink">
                {format === "carousel" ? `Carousel, ${media.items.length} cards` : format === "video" ? "Single video" : "Single image"}
              </dd>
              <dt className="text-slate-550">Ad</dt>
              <dd className="text-ink">
                {adName} · “{headline}” · {CTA_LABEL[cta] ?? cta} → {link}
              </dd>
            </dl>
            <blockquote className="whitespace-pre-wrap rounded-lg border-l-4 border-accent bg-surface px-3 py-2 text-ink">{primaryText}</blockquote>

            {problems.some(Boolean) && (
              <ul className="rounded-lg border border-warn bg-warn-soft px-3 py-2 text-ink" role="alert">
                {problems.filter(Boolean).map((p) => (
                  <li key={p}>{p}</li>
                ))}
              </ul>
            )}

            {created ? (
              <div className="rounded-lg border border-line px-3 py-2" role="status">
                <div className="font-semibold text-ink">{published ? "Published" : "Created — paused, nothing is spending"}</div>
                <div className="font-mono text-xs text-slate-550">
                  ad set {created.adsetId} · creative {created.creativeId} · ad {created.adId}
                </div>
                {published?.note && <div className="mt-1 text-warn">{published.note}</div>}
                {published && !published.note && <div className="mt-1 text-slate-550">Meta reviews the ad before it delivers; see the Ads section.</div>}
              </div>
            ) : (
              <p className="text-slate-550">“Create paused” makes the ad set, creative and ad, all paused: nothing spends. You can publish later from the Ads section.</p>
            )}

            {!published && (
              <label className="flex items-start gap-2 rounded-lg border border-line px-3 py-2">
                <input type="checkbox" className="mt-0.5" checked={confirmSpend} onChange={(e) => setConfirmSpend(e.target.checked)} />
                <span>
                  <strong>I understand this will start spending.</strong> Publishing turns on the ad and its ad set
                  {selectedCampaign?.state === "active" ? "; the campaign is active, so it can deliver once Meta approves it." : ". The campaign stays as it is — Resume it in the Campaigns table to deliver."}
                </span>
              </label>
            )}

            {build.error ? <ErrorNote error={build.error} /> : null}
            {publish.error ? <ErrorNote error={publish.error} /> : null}
          </div>
        )}
      </div>

      {step < 4 && problems[step] && !(step === 2 && media.items.length > 0) && <p className="mt-3 text-sm text-slate-550">{problems[step]}</p>}

      <div className="mt-5 flex flex-wrap justify-end gap-2">
        {published ? (
          <button type="button" className="btn-primary" onClick={onClose}>
            Done
          </button>
        ) : (
          <>
            <button type="button" className="btn-ghost" onClick={step === 0 ? onClose : () => setStep(step - 1)} disabled={busy}>
              {step === 0 ? "Cancel" : "Back"}
            </button>
            {step < 4 ? (
              <button type="button" className="btn-primary" onClick={() => setStep(step + 1)} disabled={!canNext}>
                Next
              </button>
            ) : (
              <>
                {!created && (
                  <button type="button" className="btn-ghost" onClick={() => build.mutate()} disabled={!allValid || busy}>
                    {build.isPending && !confirmSpend ? "Creating…" : "Create paused"}
                  </button>
                )}
                <button type="button" className="btn-primary" onClick={() => void createAndPublish()} disabled={!allValid || !confirmSpend || busy}>
                  {busy && confirmSpend ? "Publishing…" : created ? "Publish" : "Create and publish"}
                </button>
              </>
            )}
          </>
        )}
      </div>
    </Modal>
  );
}

function Readout({ readiness, loading, error }: { readiness: Readiness | undefined; loading: boolean; error: unknown }) {
  if (loading)
    return (
      <div className="mb-4 flex items-center gap-2 text-sm text-slate-550">
        <Spinner /> Checking the Meta connection…
      </div>
    );
  if (error) return <div className="mb-4"><ErrorNote error={error} /></div>;
  if (!readiness) return null;
  const notOk = readiness.checks.filter((c) => c.state !== "ok");
  if (notOk.length === 0) return null;
  return (
    <ul className={`mb-4 space-y-1 rounded-lg border px-3 py-2 text-sm ${readiness.ready ? "border-warn bg-warn-soft" : "border-crit-line bg-crit-soft"}`} role="alert" aria-label="Connection checks">
      {!readiness.ready && <li className="font-semibold text-crit">Ads can't be created until this is fixed:</li>}
      {notOk.map((c) => (
        <li key={c.id} className={c.state === "fail" ? "text-crit" : "text-ink"}>
          <strong>{c.label}:</strong> {c.message}
        </li>
      ))}
    </ul>
  );
}

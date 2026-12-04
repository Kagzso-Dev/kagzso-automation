import { useEffect, useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "../../../lib/api";
import type { AutomationCampaign } from "../../../lib/automation";
import { CTA_LABEL, OBJECTIVE_LABEL, unsupportedReason, type PublishResult } from "../../../lib/instagramAds";
import {
  FB_LABEL,
  highDailyWarning,
  IG_LABEL,
  META_ADS_API,
  money,
  totalPossibleSpend,
  type MetaAdsConfig,
  type MetaBuildResult,
  type MetaCampaignCheck,
  type MetaReadiness,
} from "../../../lib/metaAdsPage";
import { ErrorNote, Modal, Spinner } from "../../ui";
import { MetaAdsMediaStep, metaMediaProblem, useMetaMediaUploads, type AdFormat } from "./MetaAdsMediaStep";

// "Create ad" on the Meta Ads page (ENABLE_META_ADS_PAGE, admins). Five steps:
//   1 Campaign · 2 Audience, budget & placements · 3 Media · 4 Ad details · 5 Review & publish
// "Create paused" makes [campaign] → ad set → creative → ad, all PAUSED (nothing spends). "Create and publish" also turns
// the ad and ad set on — only with the "I understand this will start spending" box ticked. The campaign is never turned
// on here: Resume it in the Campaigns table. The ad set always has an end date; the Review step shows the total
// possible spend and warns above a high daily amount. Placements: Facebook and / or Instagram, chosen explicitly.

const STEPS = ["Campaign", "Audience, budget & placements", "Media", "Ad details", "Review & publish"] as const;
const DAY_MS = 24 * 3_600_000;

const parseCountries = (s: string) => [...new Set(s.split(/[\s,;]+/).map((c) => c.trim().toUpperCase()).filter(Boolean))];
const toIso = (local: string) => (local ? new Date(local).toISOString() : null);
const isHttps = (s: string) => {
  try {
    const u = new URL(s.trim());
    return u.protocol === "https:" && u.hostname.includes(".");
  } catch {
    return false;
  }
};
const dateText = (ms: number | null) => (ms ? new Date(ms).toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" }) : "—");

export function MetaAdsWizard({
  config,
  campaigns,
  initialCampaignId,
  currency,
  onClose,
}: {
  config: MetaAdsConfig;
  campaigns: AutomationCampaign[];
  initialCampaignId: string | null;
  currency: string | null;
  onClose: () => void;
}) {
  const qc = useQueryClient();
  const [step, setStep] = useState(initialCampaignId ? 1 : 0);

  // 1 campaign
  const [mode, setMode] = useState<"new" | "existing">(initialCampaignId ? "existing" : "new");
  const [campaignId, setCampaignId] = useState(initialCampaignId ?? "");
  const [campaignName, setCampaignName] = useState("");
  const [newObjective, setNewObjective] = useState(config.supportedObjectives[0] ?? "OUTCOME_TRAFFIC");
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
  const [fb, setFb] = useState<string[]>(["feed"]);
  const [ig, setIg] = useState<string[]>(["feed"]);
  // 3 media
  const [format, setFormat] = useState<AdFormat>("image");
  const media = useMetaMediaUploads(config.limits);
  // 4 details
  const [adName, setAdName] = useState("");
  const [primaryText, setPrimaryText] = useState("");
  const [headline, setHeadline] = useState("");
  const [cta, setCta] = useState(config.callToActions[0] ?? "LEARN_MORE");
  const [link, setLink] = useState("https://");
  // 5 review
  const [confirmSpend, setConfirmSpend] = useState(false);

  const readiness = useQuery({
    queryKey: ["automation", "meta-ads", "readiness"],
    queryFn: () => api<MetaReadiness>(`${META_ADS_API}/readiness`),
    staleTime: 60_000,
  });
  const campaign = useQuery({
    queryKey: ["automation", "meta-ads", "campaign", campaignId],
    queryFn: () => api<MetaCampaignCheck>(`${META_ADS_API}/campaigns/${encodeURIComponent(campaignId)}`),
    enabled: mode === "existing" && /^\d+$/.test(campaignId),
    staleTime: 60_000,
  });
  const listed = campaigns.find((c) => c.id === campaignId);
  const objective = mode === "new" ? newObjective : (campaign.data?.objective ?? listed?.objective ?? null);
  const goals = useMemo(() => (objective ? (config.goals[objective] ?? []) : []), [config.goals, objective]);
  const goalRule = goals.find((g) => g.value === goal);
  const igAvailable = readiness.data ? readiness.data.instagramAvailable : true;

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
    if (!igAvailable && ig.length) setIg([]);
  }, [igAvailable, ig.length]);
  useEffect(() => {
    const base = mode === "new" ? campaignName : (listed?.name ?? campaign.data?.name ?? "");
    if (base && !adsetName) setAdsetName(`${base} · ad set`);
    if (base && !adName) setAdName(`${base} · ad`);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [campaignName, listed, campaign.data]);

  /* ------------------------------------------------------------ checks */

  const hasBudget = mode === "existing" && !!campaign.data?.hasBudget;
  const startMs = start ? Date.parse(start) : Date.now();
  const endMs = end ? Date.parse(end) : null;
  const dailyNum = hasBudget ? (listed?.dailyBudget ?? 0) : Number(budget);
  const countryList = parseCountries(countries);

  const step1 =
    mode === "new"
      ? !campaignName.trim()
        ? "Name the campaign."
        : null
      : !campaignId
        ? "Pick a campaign."
        : campaign.isLoading
          ? "Checking the campaign…"
          : campaign.error
            ? (campaign.error as Error).message
            : !campaign.data?.supported
              ? (campaign.data?.unsupportedReason ?? unsupportedReason(objective, config.supportedObjectives))
              : null;
  const step2 = !adsetName.trim()
    ? "Name the ad set."
    : !hasBudget && !(Number(budget) > 0)
      ? "Set a daily budget."
      : !endMs
        ? "Pick an end date."
        : start && startMs < Date.now() - 5 * 60_000
          ? "The start is in the past."
          : endMs <= Date.now()
            ? "The end date is in the past."
            : endMs - startMs < DAY_MS
              ? "The end date must be at least 24 hours after the start."
              : countryList.length === 0 || countryList.some((c) => !/^[A-Z]{2}$/.test(c))
                ? "Countries are 2-letter codes, like IN or US."
                : ageMin > ageMax
                  ? "Minimum age is above maximum age."
                  : fb.length + ig.length === 0
                    ? "Pick at least one Facebook or Instagram placement."
                    : !goalRule
                      ? "Pick an optimization goal."
                      : null;
  const step3 =
    metaMediaProblem(format, media.items) ??
    (goalRule?.videoOnly && format !== "video" ? `${goalRule.label} needs a single video.` : null) ??
    (fb.includes("video_feeds") && format !== "video" ? "Facebook video feeds show videos only: use a video or remove that placement." : null);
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

  const total = totalPossibleSpend(dailyNum, startMs, endMs);
  const warning = highDailyWarning(dailyNum, currency, config.warnDaily);

  /* ------------------------------------------------------------ create + publish */

  const body = () => ({
    adName: adName.trim(),
    campaign: mode === "new" ? { mode: "new" as const, name: campaignName.trim(), objective: newObjective } : { mode: "existing" as const, id: campaignId },
    adset: {
      name: adsetName.trim(),
      ...(hasBudget ? {} : { dailyBudget: Number(budget) }),
      startTime: toIso(start),
      endTime: toIso(end),
      countries: countryList,
      ageMin,
      ageMax,
      optimizationGoal: goal,
      billingEvent: billing,
      facebookPositions: fb,
      instagramPositions: ig,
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

  const [created, setCreated] = useState<MetaBuildResult | null>(null);
  const [published, setPublished] = useState<PublishResult | null>(null);
  const refreshLists = () => void qc.invalidateQueries({ queryKey: ["automation", "meta-ads"] });
  const build = useMutation({
    mutationFn: () => api<MetaBuildResult>(`${META_ADS_API}/build`, { method: "POST", json: body(), notify: "Ad created (paused)" }),
    onSuccess: (r) => {
      setCreated(r);
      refreshLists();
    },
    onError: refreshLists,
  });
  const publish = useMutation({
    mutationFn: (adId: string) => api<PublishResult>(`${META_ADS_API}/${adId}/publish`, { method: "POST", json: { confirmSpend: true }, notify: "Ad published" }),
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
  const canNext = problems[step] === null;
  const placementsText = [fb.length ? `Facebook ${fb.map((p) => FB_LABEL[p] ?? p).join(", ")}` : null, ig.length ? `Instagram ${ig.map((p) => IG_LABEL[p] ?? p).join(", ")}` : null]
    .filter(Boolean)
    .join(" · ");
  const shapePositions = [...new Set([...fb, ...ig].filter((p) => p === "feed" || p === "stories" || p === "reels"))];
  const toggle = (list: string[], set: (l: string[]) => void, v: string, on: boolean) => set(on ? [...list, v] : list.filter((x) => x !== v));

  return (
    <Modal open onClose={onClose} title="Create Meta ad" wide>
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
            <fieldset className="mb-3">
              <legend className="label">Campaign</legend>
              <div className="flex flex-wrap gap-4">
                <label className="flex items-center gap-2">
                  <input type="radio" name="meta-campaign-mode" checked={mode === "new"} onChange={() => setMode("new")} />
                  New campaign (paused)
                </label>
                <label className="flex items-center gap-2">
                  <input type="radio" name="meta-campaign-mode" checked={mode === "existing"} onChange={() => setMode("existing")} />
                  Add to an existing campaign
                </label>
              </div>
            </fieldset>
            {mode === "new" ? (
              <div className="grid gap-x-4 sm:grid-cols-2">
                <div>
                  <label className="label" htmlFor="meta-campaign-name">
                    Campaign name
                  </label>
                  <input id="meta-campaign-name" className="input mb-3" value={campaignName} maxLength={200} onChange={(e) => setCampaignName(e.target.value)} />
                </div>
                <div>
                  <label className="label" htmlFor="meta-objective">
                    Objective
                  </label>
                  <select id="meta-objective" className="input mb-3" value={newObjective} onChange={(e) => setNewObjective(e.target.value)}>
                    {config.supportedObjectives.map((o) => (
                      <option key={o} value={o}>
                        {OBJECTIVE_LABEL[o] ?? o}
                      </option>
                    ))}
                  </select>
                </div>
                <p className="text-slate-550 sm:col-span-2">The campaign is created paused, without a budget of its own: the ad set carries the daily budget and the end date.</p>
              </div>
            ) : (
              <>
                <label className="label" htmlFor="meta-campaign">
                  Existing campaign
                </label>
                <select id="meta-campaign" className="input mb-3" value={campaignId} onChange={(e) => setCampaignId(e.target.value)}>
                  <option value="">Choose a campaign…</option>
                  {campaigns
                    .filter((c) => c.state !== "ended")
                    .map((c) => {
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
              </>
            )}
          </div>
        )}

        {step === 1 && (
          <div className="grid gap-x-4 sm:grid-cols-2">
            <div className="sm:col-span-2">
              <label className="label" htmlFor="meta-adset-name">
                Ad set name
              </label>
              <input id="meta-adset-name" className="input mb-3" value={adsetName} maxLength={200} onChange={(e) => setAdsetName(e.target.value)} />
            </div>
            {hasBudget ? (
              <p className="mb-3 rounded-lg border border-line bg-surface-muted px-3 py-2 text-[13px] text-slate-550 sm:col-span-2">
                Budget: set on the campaign ({listed?.dailyBudget ? `${money(listed.dailyBudget, currency)} a day` : "shared by its ad sets"}).
              </p>
            ) : (
              <div className="sm:col-span-2">
                <label className="label" htmlFor="meta-budget">
                  Daily budget{currency ? ` (${currency})` : ""}
                </label>
                <input id="meta-budget" className="input mb-3" type="number" min="0.01" step="0.01" inputMode="decimal" value={budget} onChange={(e) => setBudget(e.target.value)} />
              </div>
            )}
            {warning && (
              <p className="mb-3 rounded-lg border border-warn bg-warn-soft px-3 py-2 text-ink sm:col-span-2" role="alert">
                {warning}
              </p>
            )}
            <div>
              <label className="label" htmlFor="meta-start">
                Start (optional — default: when published)
              </label>
              <input id="meta-start" className="input mb-3" type="datetime-local" value={start} onChange={(e) => setStart(e.target.value)} />
            </div>
            <div>
              <label className="label" htmlFor="meta-end">
                End date (required)
              </label>
              <input id="meta-end" className="input mb-3" type="datetime-local" value={end} onChange={(e) => setEnd(e.target.value)} />
            </div>
            {total && (
              <p className="mb-3 text-slate-550 sm:col-span-2">
                Total possible spend: {money(total.total, currency)} ({money(dailyNum, currency)} × {total.days} {total.days === 1 ? "day" : "days"}).
              </p>
            )}
            <div className="sm:col-span-2">
              <label className="label" htmlFor="meta-countries">
                Countries (2-letter codes, comma-separated)
              </label>
              <input id="meta-countries" className="input mb-3" value={countries} onChange={(e) => setCountries(e.target.value)} placeholder="IN, US" />
            </div>
            <div>
              <label className="label" htmlFor="meta-age-min">
                Minimum age
              </label>
              <input id="meta-age-min" className="input mb-3" type="number" min={18} max={65} value={ageMin} onChange={(e) => setAgeMin(Number(e.target.value))} />
            </div>
            <div>
              <label className="label" htmlFor="meta-age-max">
                Maximum age (65 = 65+)
              </label>
              <input id="meta-age-max" className="input mb-3" type="number" min={18} max={65} value={ageMax} onChange={(e) => setAgeMax(Number(e.target.value))} />
            </div>
            <div>
              <label className="label" htmlFor="meta-goal">
                Optimization goal
              </label>
              <select id="meta-goal" className="input mb-3" value={goal} onChange={(e) => setGoal(e.target.value)}>
                {goals.map((g) => (
                  <option key={g.value} value={g.value}>
                    {g.label}
                    {g.videoOnly ? " (video)" : ""}
                  </option>
                ))}
              </select>
            </div>
            <div>
              <label className="label" htmlFor="meta-billing">
                Billing event
              </label>
              <select id="meta-billing" className="input mb-3" value={billing} onChange={(e) => setBilling(e.target.value)}>
                {(goalRule?.billing ?? ["IMPRESSIONS"]).map((b) => (
                  <option key={b} value={b}>
                    {b === "IMPRESSIONS" ? "Impressions" : b === "LINK_CLICKS" ? "Link clicks" : b === "THRUPLAY" ? "ThruPlay" : b}
                  </option>
                ))}
              </select>
            </div>
            <fieldset className="mb-3">
              <legend className="label">Facebook placements</legend>
              <div className="flex flex-col gap-1">
                {config.placements.facebook.map((p) => (
                  <label key={p} className="flex items-center gap-2">
                    <input type="checkbox" aria-label={`Facebook ${FB_LABEL[p] ?? p}`} checked={fb.includes(p)} onChange={(e) => toggle(fb, setFb, p, e.target.checked)} />
                    {FB_LABEL[p] ?? p}
                  </label>
                ))}
              </div>
            </fieldset>
            <fieldset className="mb-3">
              <legend className="label">Instagram placements</legend>
              <div className="flex flex-col gap-1">
                {config.placements.instagram.map((p) => (
                  <label key={p} className="flex items-center gap-2">
                    <input type="checkbox" aria-label={`Instagram ${IG_LABEL[p] ?? p}`} disabled={!igAvailable} checked={ig.includes(p)} onChange={(e) => toggle(ig, setIg, p, e.target.checked)} />
                    {IG_LABEL[p] ?? p}
                  </label>
                ))}
              </div>
              {!igAvailable && <p className="mt-1 text-[13px] text-slate-550">Instagram placements need INSTAGRAM_ACCOUNT_ID.</p>}
            </fieldset>
            <p className="text-[13px] text-slate-550 sm:col-span-2">Only the placements ticked here are used (no Advantage+ placements).</p>
          </div>
        )}

        {step === 2 && <MetaAdsMediaStep format={format} onFormat={setFormat} media={media} positions={shapePositions} limits={config.limits} />}

        {step === 3 && (
          <div>
            <label className="label" htmlFor="meta-ad-name">
              Ad name
            </label>
            <input id="meta-ad-name" className="input mb-3" value={adName} maxLength={200} onChange={(e) => setAdName(e.target.value)} />
            <label className="label" htmlFor="meta-text">
              Primary text <span className="font-normal text-slate-500">({primaryText.length} / 2,200)</span>
            </label>
            <textarea id="meta-text" className="input mb-3 min-h-[6rem]" value={primaryText} onChange={(e) => setPrimaryText(e.target.value)} />
            <label className="label" htmlFor="meta-headline">
              Headline
            </label>
            <input id="meta-headline" className="input mb-3" value={headline} maxLength={255} onChange={(e) => setHeadline(e.target.value)} />
            <div className="grid gap-x-4 sm:grid-cols-2">
              <div>
                <label className="label" htmlFor="meta-cta">
                  Call to action
                </label>
                <select id="meta-cta" className="input mb-3" value={cta} onChange={(e) => setCta(e.target.value)}>
                  {config.callToActions.map((c) => (
                    <option key={c} value={c}>
                      {CTA_LABEL[c] ?? c}
                    </option>
                  ))}
                </select>
              </div>
              <div>
                <label className="label" htmlFor="meta-link">
                  Destination link
                </label>
                <input id="meta-link" className="input mb-3" type="url" value={link} onChange={(e) => setLink(e.target.value)} placeholder="https://…" />
              </div>
            </div>
          </div>
        )}

        {step === 4 && (
          <div className="space-y-3">
            <dl className="grid grid-cols-[10rem_1fr] gap-x-3 gap-y-1.5 rounded-xl border border-line bg-surface-muted p-4">
              <dt className="text-slate-550">Campaign</dt>
              <dd className="text-ink">
                {mode === "new" ? `${campaignName} (new, paused, ${OBJECTIVE_LABEL[newObjective] ?? newObjective})` : `${listed?.name ?? campaignId} (${OBJECTIVE_LABEL[objective ?? ""] ?? objective})`}
              </dd>
              <dt className="text-slate-550">Ad set</dt>
              <dd className="text-ink">{adsetName}</dd>
              <dt className="text-slate-550">Daily budget</dt>
              <dd className="text-ink">{dailyNum > 0 ? `${money(dailyNum, currency)}${hasBudget ? " (campaign budget)" : ""}` : "—"}</dd>
              <dt className="text-slate-550">Schedule</dt>
              <dd className="text-ink">
                {start ? dateText(startMs) : "when published"} → {dateText(endMs)}
              </dd>
              <dt className="text-slate-550">Total possible spend</dt>
              <dd className="font-semibold text-ink">{total ? `${money(total.total, currency)} (${money(dailyNum, currency)} × ${total.days} ${total.days === 1 ? "day" : "days"})` : "—"}</dd>
              <dt className="text-slate-550">Audience</dt>
              <dd className="text-ink">
                {countryList.join(", ")} · ages {ageMin}–{ageMax === 65 ? "65+" : ageMax}
              </dd>
              <dt className="text-slate-550">Placements</dt>
              <dd className="text-ink">{placementsText}</dd>
              <dt className="text-slate-550">Goal</dt>
              <dd className="text-ink">
                {goalRule?.label} · billed per {billing.toLowerCase().replace("_", " ")}
              </dd>
              <dt className="text-slate-550">Media</dt>
              <dd className="text-ink">{format === "carousel" ? `Carousel, ${media.items.length} cards` : format === "video" ? "Single video" : "Single image"}</dd>
              <dt className="text-slate-550">Ad</dt>
              <dd className="text-ink">
                {adName} · “{headline}” · {CTA_LABEL[cta] ?? cta} → {link}
              </dd>
            </dl>
            <blockquote className="whitespace-pre-wrap rounded-lg border-l-4 border-accent bg-surface px-3 py-2 text-ink">{primaryText}</blockquote>

            {warning && (
              <p className="rounded-lg border border-warn bg-warn-soft px-3 py-2 text-ink" role="alert">
                {warning}
              </p>
            )}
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
                  campaign {created.campaignId} · ad set {created.adsetId} · creative {created.creativeId} · ad {created.adId}
                </div>
                {published?.note && <div className="mt-1 text-warn">{published.note}</div>}
                {published && !published.note && <div className="mt-1 text-slate-550">Meta reviews the ad before it delivers; see the Ads section.</div>}
              </div>
            ) : (
              <p className="text-slate-550">“Create paused” makes everything paused: nothing spends. You can publish later from the Ads section.</p>
            )}

            {!published && (
              <label className="flex items-start gap-2 rounded-lg border border-line px-3 py-2">
                <input type="checkbox" className="mt-0.5" checked={confirmSpend} onChange={(e) => setConfirmSpend(e.target.checked)} />
                <span>
                  <strong>I understand this will start spending.</strong> Publishing turns on the ad and its ad set. The campaign stays as it is
                  {mode === "new" ? " (paused): Resume it in the Campaigns table to deliver." : listed?.state === "active" ? " (active), so the ad can deliver once Meta approves it." : ": Resume it in the Campaigns table to deliver."}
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
                <button type="button" className="btn-primary" onClick={() => void createAndPublish()} disabled={(!created && !allValid) || !confirmSpend || busy}>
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

function Readout({ readiness, loading, error }: { readiness: MetaReadiness | undefined; loading: boolean; error: unknown }) {
  if (loading)
    return (
      <div className="mb-4 flex items-center gap-2 text-sm text-slate-550">
        <Spinner /> Checking the Meta connection…
      </div>
    );
  if (error)
    return (
      <div className="mb-4">
        <ErrorNote error={error} />
      </div>
    );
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

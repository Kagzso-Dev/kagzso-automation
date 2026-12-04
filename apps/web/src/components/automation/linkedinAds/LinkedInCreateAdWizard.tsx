import { useEffect, useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api, ApiError } from "../../../lib/api";
import type { CampaignList } from "../../../lib/automation";
import {
  highBudgetWarning,
  LI_ADS_API,
  LI_CTA_LABEL,
  LI_OBJECTIVE_LABEL,
  liUnsupportedReason,
  money,
  totalPossibleSpend,
  type LiAdsConfig,
  type LiBudgetHints,
  type LiBuildResult,
  type LiCampaignCheck,
  type LiPublishResult,
  type LiReadiness,
} from "../../../lib/linkedinAds";
import { ErrorNote, Modal, Spinner } from "../../ui";
import { LinkedInMediaStep, liMediaProblem, useLiMedia } from "./LinkedInMediaStep";

// "Create ad" (LinkedIn Automation, ENABLE_LINKEDIN_AD_CREATION, admins). Five steps:
//   1 Campaign · 2 Audience & budget · 3 Media · 4 Ad text & link · 5 Review & publish
// "Create as draft" makes [campaign group] → [campaign] → [post] → creative, all DRAFT (nothing spends). "Create and
// publish" also turns on the creative and the campaign (and the campaign group, only when this wizard made it) — only
// with the "I understand this will start spending" box ticked. A campaign group you picked is never changed.
// When the wizard opens, the readiness check (ad account, billing, your role, company page, post permission) runs; a
// failing check is shown and creating is blocked, instead of failing later.

const STEPS = ["Campaign", "Audience & budget", "Media", "Ad text & link", "Review & publish"] as const;
const DAY_MS = 24 * 3_600_000;
type Picked = { urn: string; name: string };
type Facet = "locations" | "titles" | "industries";

const toIso = (local: string) => (local ? new Date(local).toISOString() : null);
const isHttps = (s: string) => {
  try {
    const u = new URL(s.trim());
    return u.protocol === "https:" && u.hostname.includes(".");
  } catch {
    return false;
  }
};
/** Same rule as the API: share / ugcPost URNs, typed or inside a link; activity URNs aren't usable for ads. */
export function parsePostUrn(input: string): string | null {
  let text = input.trim();
  try {
    text = decodeURIComponent(text);
  } catch {
    /* keep as typed */
  }
  const m = /urn:li:(share|ugcPost):(\d{1,30})/.exec(text);
  return m ? `urn:li:${m[1]}:${m[2]}` : null;
}
const dateText = (ms: number | null) => (ms ? new Date(ms).toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" }) : "—");

export function LinkedInCreateAdWizard({
  config,
  initialCampaignId,
  currency,
  onClose,
}: {
  config: LiAdsConfig;
  initialCampaignId: string | null;
  /** The ad account's currency (from the connection check). */
  currency: string | null;
  onClose: () => void;
}) {
  const qc = useQueryClient();
  const [step, setStep] = useState(initialCampaignId ? 1 : 0);

  // 1 campaign
  const [mode, setMode] = useState<"new" | "existing">(initialCampaignId ? "existing" : "new");
  const [campaignId, setCampaignId] = useState(initialCampaignId ?? "");
  const [groupMode, setGroupMode] = useState<"new" | "existing">("new");
  const [groupName, setGroupName] = useState("");
  const [groupId, setGroupId] = useState("");
  const [campaignName, setCampaignName] = useState("");
  const [newObjective, setNewObjective] = useState(config.supportedObjectives.includes("WEBSITE_VISIT") ? "WEBSITE_VISIT" : (config.supportedObjectives[0] ?? ""));
  // 2 audience & budget
  const [locations, setLocations] = useState<Picked[]>([]);
  const [titles, setTitles] = useState<Picked[]>([]);
  const [industries, setIndustries] = useState<Picked[]>([]);
  const [language, setLanguage] = useState(config.languages[0]?.value ?? "en_US");
  const usd = !currency || currency === "USD";
  const [budget, setBudget] = useState(usd ? String(config.budget.minDailyUsd) : "");
  const [budgetTouched, setBudgetTouched] = useState(false);
  const [bid, setBid] = useState("");
  const [start, setStart] = useState("");
  const [end, setEnd] = useState("");
  // 3 media
  const [source, setSource] = useState<"upload" | "existing">("upload");
  const media = useLiMedia(config.limits);
  const [postText, setPostText] = useState("");
  // 4 ad text
  const [adName, setAdName] = useState("");
  const [commentary, setCommentary] = useState("");
  const [headline, setHeadline] = useState("");
  const [cta, setCta] = useState(config.callToActions[0] ?? "LEARN_MORE");
  const [link, setLink] = useState("https://");
  // 5 review
  const [confirmSpend, setConfirmSpend] = useState(false);

  const readiness = useQuery({
    queryKey: ["automation", "linkedin", "ads", "readiness"],
    queryFn: () => api<LiReadiness>(`${LI_ADS_API}/readiness`),
    staleTime: 60_000,
  });
  const campaigns = useQuery({
    queryKey: ["automation", "linkedin", "campaigns"],
    queryFn: () => api<CampaignList>("/api/automation/linkedin/campaigns"),
    staleTime: 60_000,
  });
  const groups = useQuery({
    queryKey: ["automation", "linkedin", "campaign-groups"],
    queryFn: () => api<{ groups: Array<{ id: string; name: string; status: string }> }>("/api/automation/linkedin/campaign-groups"),
    enabled: mode === "new" && groupMode === "existing",
    staleTime: 60_000,
  });
  const campaign = useQuery({
    queryKey: ["automation", "linkedin", "ads", "campaign", campaignId],
    queryFn: () => api<LiCampaignCheck>(`${LI_ADS_API}/campaigns/${encodeURIComponent(campaignId)}`),
    enabled: mode === "existing" && /^\d+$/.test(campaignId),
    staleTime: 60_000,
  });
  const locationKey = locations.map((l) => l.urn).join(",");
  const hints = useQuery({
    queryKey: ["automation", "linkedin", "ads", "budget", locationKey],
    queryFn: () => api<LiBudgetHints>(`${LI_ADS_API}/budget?locations=${encodeURIComponent(locationKey)}`),
    enabled: mode === "new" && locations.length > 0,
    staleTime: 10 * 60_000,
  });
  // Prefill LinkedIn's minimum daily budget (until the budget is typed in).
  useEffect(() => {
    if (!budgetTouched && hints.data?.minDaily) setBudget(String(hints.data.minDaily));
  }, [hints.data, budgetTouched]);

  const existingCampaigns = (campaigns.data?.campaigns ?? []).filter((c) => c.state !== "ended");
  const listed = existingCampaigns.find((c) => c.id === campaignId);
  const objective = mode === "new" ? newObjective : (campaign.data?.objective ?? listed?.objective ?? null);
  const videoOnly = objective === "VIDEO_VIEW";
  const canUpload = readiness.data ? readiness.data.canCreatePosts : true;
  useEffect(() => {
    if (!canUpload && source === "upload") setSource("existing");
  }, [canUpload, source]);
  useEffect(() => {
    const base = mode === "new" ? campaignName : (campaign.data?.name ?? listed?.name ?? "");
    if (base && !adName) setAdName(`${base} · ad`);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [campaignName, campaign.data, listed]);

  /* ------------------------------------------------------------ step checks */

  const startMs = start ? Date.parse(start) : Date.now();
  const endMs = end ? Date.parse(end) : null;
  const dailyNum = Number(budget);
  const step1 =
    mode === "existing"
      ? !campaignId
        ? "Pick a campaign."
        : campaign.isLoading
          ? "Checking the campaign…"
          : campaign.error
            ? (campaign.error as Error).message
            : !campaign.data?.supported
              ? (campaign.data?.unsupportedReason ?? liUnsupportedReason(objective, config.supportedObjectives))
              : null
      : groupMode === "new" && !groupName.trim()
        ? "Name the campaign group."
        : groupMode === "existing" && !groupId
          ? "Pick a campaign group."
          : !campaignName.trim()
            ? "Name the campaign."
            : !newObjective
              ? "Pick an objective."
              : null;
  const step2 =
    mode === "existing"
      ? null
      : locations.length === 0
        ? "Pick at least one location."
        : !(dailyNum > 0)
          ? "Set a daily budget."
          : bid && !(Number(bid) > 0)
            ? "The bid must be more than 0, or empty for LinkedIn's automated bid."
            : !endMs
              ? "Pick an end date."
              : start && startMs < Date.now() - 5 * 60_000
                ? "The start is in the past."
                : endMs <= Date.now()
                  ? "The end date is in the past."
                  : endMs - startMs < DAY_MS
                    ? "The end date must be at least 24 hours after the start."
                    : null;
  const parsedPost = parsePostUrn(postText);
  const step3 =
    source === "existing"
      ? !postText.trim()
        ? "Paste the post's URN or link."
        : !parsedPost
          ? "That isn't a usable post: paste urn:li:share:… or urn:li:ugcPost:… (activity links can't be used)."
          : null
      : liMediaProblem(media.item, videoOnly);
  const step4 = !adName.trim()
    ? "Name the ad."
    : source === "existing"
      ? null
      : !commentary.trim()
        ? "Write the ad text."
        : commentary.length > config.text.max
          ? `Ad text is at most ${config.text.max} characters.`
          : !headline.trim()
            ? "Write a headline."
            : headline.length > config.text.headlineMax
              ? `Headline is at most ${config.text.headlineMax} characters.`
              : !isHttps(link)
                ? "The destination link must be a full https:// address."
                : null;
  const problems = [step1, step2, step3, step4];
  const blockedByReadiness = readiness.data ? !readiness.data.ready : false;
  const allValid = problems.every((p) => p === null) && !blockedByReadiness && !readiness.isLoading;

  /* ------------------------------------------------------------ money */

  const accountCurrency = currency ?? readiness.data?.account?.currency ?? null;
  const effectiveDaily = mode === "new" ? dailyNum : (campaign.data?.dailyBudget ?? 0);
  const effectiveCurrency = mode === "new" ? accountCurrency : (campaign.data?.currency ?? accountCurrency);
  const total = mode === "new" ? totalPossibleSpend(dailyNum, startMs, endMs) : campaign.data ? totalPossibleSpend(campaign.data.dailyBudget ?? 0, campaign.data.start ?? Date.now(), campaign.data.end) : null;
  const highWarning = highBudgetWarning(effectiveDaily, effectiveCurrency, hints.data ?? null, config.budget.warnDailyUsd, config.budget.minDailyUsd);

  /* ------------------------------------------------------------ create + publish */

  const body = () => ({
    adName: adName.trim(),
    campaign:
      mode === "existing"
        ? { mode: "existing" as const, id: campaignId }
        : {
            mode: "new" as const,
            group: groupMode === "new" ? { mode: "new" as const, name: groupName.trim() } : { mode: "existing" as const, id: groupId },
            name: campaignName.trim(),
            objective: newObjective,
            dailyBudget: dailyNum,
            bidAmount: bid ? Number(bid) : null,
            startTime: toIso(start),
            endTime: toIso(end),
            targeting: { locations: locations.map((l) => l.urn), language, titles: titles.map((t) => t.urn), industries: industries.map((i) => i.urn) },
          },
    post:
      source === "existing"
        ? { mode: "existing" as const, urn: parsedPost ?? postText.trim() }
        : { mode: "new" as const, commentary: commentary.trim(), headline: headline.trim(), link: link.trim(), callToAction: cta, media: { kind: media.item!.kind, urn: media.item!.urn! } },
  });

  const [created, setCreated] = useState<LiBuildResult | null>(null);
  const [published, setPublished] = useState<LiPublishResult | null>(null);
  const [rescueUrn, setRescueUrn] = useState("");
  const refreshLists = () => void qc.invalidateQueries({ queryKey: ["automation", "linkedin"] });

  const build = useMutation({
    mutationFn: () => api<LiBuildResult>(`${LI_ADS_API}/build`, { method: "POST", json: body(), notify: "Ad created as a draft" }),
    onSuccess: (r) => {
      setCreated(r);
      refreshLists();
    },
    onError: refreshLists, // a partial build is in the Ads list
  });
  // After LinkedIn refused the post: finish the same build with an existing post (the campaign isn't made twice).
  const failure = build.error instanceof ApiError ? (build.error.details as { buildId?: string; reason?: string; resumable?: boolean } | undefined) : undefined;
  const rescuable = !created && !!failure?.resumable && !!failure.buildId;
  const rescue = useMutation({
    mutationFn: () =>
      api<LiBuildResult>(`${LI_ADS_API}/builds/${failure!.buildId}/creative`, {
        method: "POST",
        json: { post: { mode: "existing", urn: parsePostUrn(rescueUrn) ?? rescueUrn.trim() } },
        notify: "Ad created as a draft",
      }),
    onSuccess: (r) => {
      setCreated(r);
      refreshLists();
    },
  });
  const publish = useMutation({
    mutationFn: (creativeId: string) => api<LiPublishResult>(`${LI_ADS_API}/${creativeId}/publish`, { method: "POST", json: { confirmSpend: true }, notify: "Ad published" }),
    onSuccess: (r) => {
      setPublished(r);
      refreshLists();
    },
  });
  const createAndPublish = async () => {
    const r = created ?? (await build.mutateAsync().catch(() => null));
    if (r) publish.mutate(r.creativeId);
  };
  const busy = build.isPending || publish.isPending || rescue.isPending;

  /* ------------------------------------------------------------ render */

  const canNext = problems[step] === null;
  const groupWillBeNew = mode === "new" && groupMode === "new";
  const pickedGroup = groups.data?.groups.find((g) => g.id === groupId);
  const groupNotActive =
    mode === "existing" ? campaign.data?.group && campaign.data.group.status !== "ACTIVE" : groupMode === "existing" && pickedGroup && pickedGroup.status !== "ACTIVE";
  const groupLabel = mode === "existing" ? (campaign.data?.group?.name ?? campaign.data?.groupId ?? "its group") : (pickedGroup?.name ?? groupId);

  return (
    <Modal open onClose={onClose} title="Create LinkedIn ad" wide>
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
            {!initialCampaignId && (
              <fieldset className="mb-3">
                <legend className="label">Campaign</legend>
                <div className="flex flex-wrap gap-4">
                  <label className="flex items-center gap-2">
                    <input type="radio" name="li-campaign-mode" checked={mode === "new"} onChange={() => setMode("new")} />
                    New campaign
                  </label>
                  <label className="flex items-center gap-2">
                    <input type="radio" name="li-campaign-mode" checked={mode === "existing"} onChange={() => setMode("existing")} />
                    Add to an existing campaign
                  </label>
                </div>
              </fieldset>
            )}
            {mode === "existing" ? (
              <>
                <label className="label" htmlFor="li-campaign">
                  Existing campaign
                </label>
                <select id="li-campaign" className="input mb-3" value={campaignId} onChange={(e) => setCampaignId(e.target.value)}>
                  <option value="">Choose a campaign…</option>
                  {existingCampaigns.map((c) => {
                    const reason = liUnsupportedReason(c.objective, config.supportedObjectives);
                    return (
                      <option key={c.id} value={c.id} disabled={!!reason}>
                        {c.name} · {LI_OBJECTIVE_LABEL[c.objective ?? ""] ?? c.objective ?? "?"}
                        {reason ? " (not supported here)" : ""}
                      </option>
                    );
                  })}
                </select>
                {campaign.data && (
                  <p className="text-slate-550">
                    {LI_OBJECTIVE_LABEL[campaign.data.objective ?? ""] ?? campaign.data.objective} campaign, currently {campaign.data.status?.toLowerCase() ?? "unknown"}. Its targeting and budget stay as
                    they are.
                  </p>
                )}
              </>
            ) : (
              <div className="grid gap-x-4 sm:grid-cols-2">
                <fieldset className="sm:col-span-2 mb-3">
                  <legend className="label">Campaign group</legend>
                  <div className="flex flex-wrap gap-4">
                    <label className="flex items-center gap-2">
                      <input type="radio" name="li-group-mode" checked={groupMode === "new"} onChange={() => setGroupMode("new")} />
                      New group (created as a draft)
                    </label>
                    <label className="flex items-center gap-2">
                      <input type="radio" name="li-group-mode" checked={groupMode === "existing"} onChange={() => setGroupMode("existing")} />
                      Existing group
                    </label>
                  </div>
                </fieldset>
                {groupMode === "new" ? (
                  <div className="sm:col-span-2">
                    <label className="label" htmlFor="li-group-name">
                      Group name
                    </label>
                    <input id="li-group-name" className="input mb-3" value={groupName} maxLength={200} onChange={(e) => setGroupName(e.target.value)} />
                  </div>
                ) : (
                  <div className="sm:col-span-2">
                    <label className="label" htmlFor="li-group">
                      Group
                    </label>
                    <select id="li-group" className="input mb-3" value={groupId} onChange={(e) => setGroupId(e.target.value)}>
                      <option value="">{groups.isLoading ? "Loading…" : "Choose a group…"}</option>
                      {(groups.data?.groups ?? []).map((g) => (
                        <option key={g.id} value={g.id}>
                          {g.name} · {g.status.toLowerCase()}
                        </option>
                      ))}
                    </select>
                  </div>
                )}
                <div>
                  <label className="label" htmlFor="li-campaign-name">
                    Campaign name
                  </label>
                  <input id="li-campaign-name" className="input mb-3" value={campaignName} maxLength={200} onChange={(e) => setCampaignName(e.target.value)} />
                </div>
                <div>
                  <label className="label" htmlFor="li-objective">
                    Objective
                  </label>
                  <select id="li-objective" className="input mb-3" value={newObjective} onChange={(e) => setNewObjective(e.target.value)}>
                    {config.supportedObjectives.map((o) => (
                      <option key={o} value={o}>
                        {LI_OBJECTIVE_LABEL[o] ?? o}
                        {o === "VIDEO_VIEW" ? " (video only)" : ""}
                      </option>
                    ))}
                  </select>
                </div>
              </div>
            )}
          </div>
        )}

        {step === 1 &&
          (mode === "existing" ? (
            <div className="space-y-3">
              <dl className="grid grid-cols-[9rem_1fr] gap-x-3 gap-y-1.5 rounded-xl border border-line bg-surface-muted p-4" aria-label="Campaign settings (read-only)">
                <dt className="text-slate-550">Daily budget</dt>
                <dd className="text-ink">{campaign.data?.dailyBudget ? money(campaign.data.dailyBudget, campaign.data.currency ?? accountCurrency) : "—"}</dd>
                <dt className="text-slate-550">Schedule</dt>
                <dd className="text-ink">
                  {dateText(campaign.data?.start ?? null)} → {campaign.data?.end ? dateText(campaign.data.end) : "no end date"}
                </dd>
                <dt className="text-slate-550">Targeting</dt>
                <dd className="text-ink">
                  {Object.entries(campaign.data?.targeting.facets ?? {})
                    .map(([f, n]) => `${f} (${n})`)
                    .join(", ") || "none"}
                </dd>
              </dl>
              <p className="text-slate-550">This campaign's targeting and budget are kept exactly as they are. Change them in Campaign Manager.</p>
              {campaign.data && !campaign.data.targeting.hasTargeting && (
                <p className="rounded-lg border border-warn bg-warn-soft px-3 py-2 text-ink" role="alert">
                  This campaign has no targeting yet (campaigns made with “Create campaign” don't). Add an audience in Campaign Manager before publishing, or LinkedIn won't deliver it.
                </p>
              )}
            </div>
          ) : (
            <div className="grid gap-x-4 sm:grid-cols-2">
              <div className="sm:col-span-2">
                <TargetingPicker facet="locations" label="Locations (required)" values={locations} onChange={setLocations} />
              </div>
              <div className="sm:col-span-2">
                <label className="label" htmlFor="li-language">
                  Language
                </label>
                <select id="li-language" className="input mb-3" value={language} onChange={(e) => setLanguage(e.target.value)}>
                  {config.languages.map((l) => (
                    <option key={l.value} value={l.value}>
                      {l.label}
                    </option>
                  ))}
                </select>
              </div>
              <div>
                <TargetingPicker facet="titles" label="Job titles (optional)" values={titles} onChange={setTitles} />
              </div>
              <div>
                <TargetingPicker facet="industries" label="Industries (optional)" values={industries} onChange={setIndustries} />
              </div>
              {titles.length > 0 && industries.length > 0 && (
                <p className="mb-3 text-[13px] text-slate-550 sm:col-span-2">Both are required to match: people with one of these titles AND in one of these industries.</p>
              )}
              <div>
                <label className="label" htmlFor="li-budget">
                  Daily budget{accountCurrency ? ` (${accountCurrency})` : ""}
                </label>
                <input
                  id="li-budget"
                  className="input mb-1"
                  type="number"
                  min="0.01"
                  step="0.01"
                  inputMode="decimal"
                  value={budget}
                  onChange={(e) => {
                    setBudget(e.target.value);
                    setBudgetTouched(true);
                  }}
                />
                <p className="mb-3 text-[13px] text-slate-550">
                  {hints.data?.minDaily
                    ? `LinkedIn's minimum: ${money(hints.data.minDaily, hints.data.currency ?? accountCurrency)} a day.`
                    : usd
                      ? `LinkedIn's minimum: ${config.budget.minDailyUsd} USD a day.`
                      : `LinkedIn's minimum is ${config.budget.minDailyUsd} USD a day or the equivalent in ${accountCurrency}. Enter at least that.`}
                </p>
              </div>
              <div>
                <label className="label" htmlFor="li-bid">
                  Bid (optional)
                </label>
                <input id="li-bid" className="input mb-1" type="number" min="0.01" step="0.01" inputMode="decimal" value={bid} onChange={(e) => setBid(e.target.value)} />
                <p className="mb-3 text-[13px] text-slate-550">Empty = LinkedIn's automated bid. Enter an amount only if LinkedIn asks for one.</p>
              </div>
              {highWarning && (
                <p className="mb-3 rounded-lg border border-warn bg-warn-soft px-3 py-2 text-ink sm:col-span-2" role="alert">
                  {highWarning}
                </p>
              )}
              <div>
                <label className="label" htmlFor="li-start">
                  Start (optional — default: an hour from now)
                </label>
                <input id="li-start" className="input mb-3" type="datetime-local" value={start} onChange={(e) => setStart(e.target.value)} />
              </div>
              <div>
                <label className="label" htmlFor="li-end">
                  End date (required)
                </label>
                <input id="li-end" className="input mb-3" type="datetime-local" value={end} onChange={(e) => setEnd(e.target.value)} />
              </div>
              {total && (
                <p className="text-slate-550 sm:col-span-2">
                  Total possible spend: {money(total.total, accountCurrency)} ({money(dailyNum, accountCurrency)} × {total.days} {total.days === 1 ? "day" : "days"}).
                </p>
              )}
            </div>
          ))}

        {step === 2 && (
          <LinkedInMediaStep source={source} onSource={setSource} canUpload={canUpload} media={media} postUrn={postText} onPostUrn={setPostText} videoOnly={videoOnly} limits={config.limits} />
        )}

        {step === 3 && (
          <div>
            <label className="label" htmlFor="li-ad-name">
              Ad name
            </label>
            <input id="li-ad-name" className="input mb-3" value={adName} maxLength={200} onChange={(e) => setAdName(e.target.value)} />
            {source === "existing" ? (
              <p className="text-slate-550">The existing post's own text, image or video and link are used.</p>
            ) : (
              <>
                <label className="label" htmlFor="li-text">
                  Ad text <span className="font-normal text-slate-500">({commentary.length} / {config.text.max})</span>
                </label>
                <textarea id="li-text" className="input mb-3 min-h-[6rem]" value={commentary} onChange={(e) => setCommentary(e.target.value)} />
                <label className="label" htmlFor="li-headline">
                  Headline <span className="font-normal text-slate-500">({headline.length} / {config.text.headlineMax})</span>
                </label>
                <input id="li-headline" className="input mb-3" value={headline} onChange={(e) => setHeadline(e.target.value)} />
                <div className="grid gap-x-4 sm:grid-cols-2">
                  <div>
                    <label className="label" htmlFor="li-cta">
                      Call to action
                    </label>
                    <select id="li-cta" className="input mb-3" value={cta} onChange={(e) => setCta(e.target.value)}>
                      {config.callToActions.map((c) => (
                        <option key={c} value={c}>
                          {LI_CTA_LABEL[c] ?? c}
                        </option>
                      ))}
                    </select>
                  </div>
                  <div>
                    <label className="label" htmlFor="li-link">
                      Destination link
                    </label>
                    <input id="li-link" className="input mb-3" type="url" value={link} onChange={(e) => setLink(e.target.value)} placeholder="https://…" />
                  </div>
                </div>
              </>
            )}
          </div>
        )}

        {step === 4 && (
          <div className="space-y-3">
            <dl className="grid grid-cols-[10rem_1fr] gap-x-3 gap-y-1.5 rounded-xl border border-line bg-surface-muted p-4">
              <dt className="text-slate-550">Campaign</dt>
              <dd className="text-ink">
                {mode === "new"
                  ? `${campaignName} (new, ${LI_OBJECTIVE_LABEL[newObjective] ?? newObjective}) in ${groupMode === "new" ? `new group “${groupName}”` : `group “${groupLabel}”`}`
                  : `${campaign.data?.name ?? listed?.name ?? campaignId} (${LI_OBJECTIVE_LABEL[objective ?? ""] ?? objective})`}
              </dd>
              <dt className="text-slate-550">Audience</dt>
              <dd className="text-ink">
                {mode === "new"
                  ? [locations.map((l) => l.name).join(", "), config.languages.find((l) => l.value === language)?.label, titles.length ? `${titles.length} job titles` : null, industries.length ? `${industries.length} industries` : null]
                      .filter(Boolean)
                      .join(" · ")
                  : "The campaign's own targeting"}
              </dd>
              <dt className="text-slate-550">Daily budget</dt>
              <dd className="text-ink">{effectiveDaily > 0 ? money(effectiveDaily, effectiveCurrency) : "—"}{mode === "new" && bid ? ` · manual bid ${money(Number(bid), accountCurrency)}` : ""}</dd>
              <dt className="text-slate-550">Schedule</dt>
              <dd className="text-ink">{mode === "new" ? `${start ? dateText(startMs) : "an hour from now"} → ${dateText(endMs)}` : `${dateText(campaign.data?.start ?? null)} → ${campaign.data?.end ? dateText(campaign.data.end) : "no end date"}`}</dd>
              <dt className="text-slate-550">Total possible spend</dt>
              <dd className="font-semibold text-ink">
                {total
                  ? `${money(total.total, effectiveCurrency)} (${money(effectiveDaily, effectiveCurrency)} × ${total.days} ${total.days === 1 ? "day" : "days"})`
                  : effectiveDaily > 0
                    ? `No end date: up to ${money(effectiveDaily, effectiveCurrency)} a day until it's stopped`
                    : "—"}
              </dd>
              <dt className="text-slate-550">Post</dt>
              <dd className="text-ink">{source === "existing" ? `Existing post ${parsedPost}` : `New ${media.item?.kind ?? ""} post · “${headline}” · ${LI_CTA_LABEL[cta] ?? cta} → ${link}`}</dd>
              <dt className="text-slate-550">Ad</dt>
              <dd className="text-ink">{adName}</dd>
            </dl>
            {source === "upload" && commentary && <blockquote className="whitespace-pre-wrap rounded-lg border-l-4 border-accent bg-surface px-3 py-2 text-ink">{commentary}</blockquote>}

            {highWarning && (
              <p className="rounded-lg border border-warn bg-warn-soft px-3 py-2 text-ink" role="alert">
                {highWarning}
              </p>
            )}
            {mode === "existing" && campaign.data && !campaign.data.targeting.hasTargeting && (
              <p className="rounded-lg border border-warn bg-warn-soft px-3 py-2 text-ink">This campaign has no targeting yet: add an audience in Campaign Manager or it won't deliver.</p>
            )}
            {groupNotActive && (
              <p className="rounded-lg border border-warn bg-warn-soft px-3 py-2 text-ink">
                The campaign group “{groupLabel}” isn't active. Publishing doesn't change a group you picked, so the ad won't deliver until you activate the group in Campaign Manager.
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
                <div className="font-semibold text-ink">{published ? "Published" : "Created as a draft — nothing is spending"}</div>
                <div className="font-mono text-xs text-slate-550">
                  {[created.campaignGroupId && `group ${created.campaignGroupId}`, `campaign ${created.campaignId}`, `post ${created.postUrn}`, `creative ${created.creativeId}`].filter(Boolean).join(" · ")}
                </div>
                {published?.note && <div className="mt-1 text-warn">{published.note}</div>}
                {published && !published.note && <div className="mt-1 text-slate-550">LinkedIn reviews the ad before it delivers; see the Ads section.</div>}
              </div>
            ) : (
              <p className="text-slate-550">“Create as draft” makes everything as a draft: nothing spends. You can publish later from the Ads section.</p>
            )}

            {!published && (
              <label className="flex items-start gap-2 rounded-lg border border-line px-3 py-2">
                <input type="checkbox" className="mt-0.5" checked={confirmSpend} onChange={(e) => setConfirmSpend(e.target.checked)} />
                <span>
                  <strong>I understand this will start spending.</strong> Publishing turns on the ad and its campaign
                  {(created ? created.groupCreatedHere : groupWillBeNew) ? ", and the new campaign group" : ""}. A campaign group you picked isn't changed.
                </span>
              </label>
            )}

            {build.error ? <ErrorNote error={build.error} /> : null}
            {rescuable && (
              <div className="space-y-2 rounded-lg border border-line px-3 py-2" aria-label="Finish with an existing post">
                <div className="font-semibold text-ink">Finish this ad with an existing post</div>
                <p className="text-slate-550">The campaign is already made (as a draft). Paste an existing company-page post to finish the ad without making it again.</p>
                <input className="input" aria-label="Existing post URN or link" value={rescueUrn} onChange={(e) => setRescueUrn(e.target.value)} placeholder="urn:li:share:… or a post link" />
                <button type="button" className="btn-ghost" disabled={!parsePostUrn(rescueUrn) || busy} onClick={() => rescue.mutate()}>
                  {rescue.isPending ? "Finishing…" : "Finish with this post"}
                </button>
                {rescue.error ? <ErrorNote error={rescue.error} /> : null}
              </div>
            )}
            {publish.error ? <ErrorNote error={publish.error} /> : null}
          </div>
        )}
      </div>

      {step < 4 && problems[step] && !(step === 2 && media.item && source === "upload") && <p className="mt-3 text-sm text-slate-550">{problems[step]}</p>}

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
                    {build.isPending && !confirmSpend ? "Creating…" : "Create as draft"}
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

/** LinkedIn typeahead for one targeting facet: type 2+ letters, pick results; picked values show as removable chips. */
function TargetingPicker({ facet, label, values, onChange }: { facet: Facet; label: string; values: Picked[]; onChange: (v: Picked[]) => void }) {
  const [text, setText] = useState("");
  const [query, setQuery] = useState("");
  useEffect(() => {
    const t = window.setTimeout(() => setQuery(text.trim()), 300);
    return () => window.clearTimeout(t);
  }, [text]);
  const search = useQuery({
    queryKey: ["automation", "linkedin", "ads", "targeting", facet, query],
    queryFn: () => api<{ results: Picked[] }>(`${LI_ADS_API}/targeting?facet=${facet}&q=${encodeURIComponent(query)}`),
    enabled: query.length >= 2,
    staleTime: 10 * 60_000,
  });
  const chosen = useMemo(() => new Set(values.map((v) => v.urn)), [values]);
  const id = `li-target-${facet}`;
  return (
    <div className="mb-3">
      <label className="label" htmlFor={id}>
        {label}
      </label>
      {values.length > 0 && (
        <ul className="mb-2 flex flex-wrap gap-1.5" aria-label={`Chosen ${facet}`}>
          {values.map((v) => (
            <li key={v.urn} className="flex items-center gap-1 rounded-full border border-line bg-surface-muted px-2 py-0.5 text-xs text-ink">
              {v.name}
              <button type="button" className="text-slate-500 hover:text-crit" aria-label={`Remove ${v.name}`} onClick={() => onChange(values.filter((x) => x.urn !== v.urn))}>
                ×
              </button>
            </li>
          ))}
        </ul>
      )}
      <input id={id} className="input" value={text} onChange={(e) => setText(e.target.value)} placeholder="Type to search…" autoComplete="off" />
      {query.length >= 2 && (
        <div className="mt-1 rounded-lg border border-line">
          {search.isLoading ? (
            <div className="px-3 py-2 text-xs text-slate-550">Searching…</div>
          ) : search.error ? (
            <div className="px-3 py-2 text-xs text-crit">{(search.error as Error).message}</div>
          ) : (search.data?.results ?? []).filter((r) => !chosen.has(r.urn)).length === 0 ? (
            <div className="px-3 py-2 text-xs text-slate-550">No matches.</div>
          ) : (
            <ul>
              {(search.data?.results ?? [])
                .filter((r) => !chosen.has(r.urn))
                .map((r) => (
                  <li key={r.urn}>
                    <button
                      type="button"
                      className="w-full px-3 py-1.5 text-left text-sm hover:bg-surface-muted"
                      aria-label={`Add ${r.name}`}
                      onClick={() => {
                        onChange([...values, r]);
                        setText("");
                        setQuery("");
                      }}
                    >
                      {r.name}
                    </button>
                  </li>
                ))}
            </ul>
          )}
        </div>
      )}
    </div>
  );
}

function Readout({ readiness, loading, error }: { readiness: LiReadiness | undefined; loading: boolean; error: unknown }) {
  if (loading)
    return (
      <div className="mb-4 flex items-center gap-2 text-sm text-slate-550">
        <Spinner /> Checking the LinkedIn connection…
      </div>
    );
  if (error)
    return (
      <div className="mb-4">
        <ErrorNote error={error} />
      </div>
    );
  if (!readiness) return null;
  const problems = readiness.checks.filter((c) => c.state === "fail" || c.state === "warn");
  const untested = readiness.checks.filter((c) => c.state === "untested");
  return (
    <div className="mb-4 space-y-2" aria-label="Connection checks">
      {problems.length > 0 && (
        <ul className={`space-y-1 rounded-lg border px-3 py-2 text-sm ${readiness.ready ? "border-warn bg-warn-soft" : "border-crit-line bg-crit-soft"}`} role="alert">
          {!readiness.ready && <li className="font-semibold text-crit">Ads can't be created until this is fixed:</li>}
          {problems.map((c) => (
            <li key={c.id} className={c.state === "fail" ? "text-crit" : "text-ink"}>
              <strong>{c.label}:</strong> {c.message}
            </li>
          ))}
        </ul>
      )}
      {untested.map((c) => (
        <p key={c.id} className="rounded-lg border border-line bg-surface-muted px-3 py-2 text-[13px] text-slate-550">
          <strong>{c.label}:</strong> {c.message}
        </p>
      ))}
    </div>
  );
}

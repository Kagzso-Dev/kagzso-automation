import { useEffect, useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "../../../lib/api";
import {
  GOOGLE_ADS_API,
  highDailyWarning,
  lines,
  localToday,
  money,
  totalPossibleSpend,
  type GoogleAdsConfig,
  type GoogleBuildResult,
  type GoogleCampaign,
  type GoogleReadiness,
} from "../../../lib/googleAds";
import { ErrorNote, Modal, Spinner } from "../../ui";
import { usePublishAd } from "./GoogleAdsHistory";

// "Create campaign" and "Add ad group" on the Google Ads page (ENABLE_GOOGLE_ADS, admins).
//   Create campaign   1 Campaign & budget · 2 Locations & languages · 3 Keywords · 4 Ad · 5 Review & publish
//     Makes ONE Search campaign (Google Search only), Maximize clicks (optional max CPC), a required end date, one ad
//     group, one responsive search ad and its keywords.
//   Add ad group      1 Keywords · 2 Ad · 3 Review & publish
//     The same ad group in the campaign that was picked; budget, dates, locations and languages are the campaign's.
// ALL PAUSED, in one atomic Google request (nothing is half-made). Publishing asks first and turns on the ad and its ad
// group, never the campaign; in a running campaign the question says that it can spend immediately. The Review step
// shows the total possible spend and warns above a high daily amount.

const STEP_LABEL = { campaign: "Campaign & budget", targeting: "Locations & languages", keywords: "Keywords", ad: "Ad", review: "Review & publish" } as const;
type Step = keyof typeof STEP_LABEL;
const NEW_CAMPAIGN: Step[] = ["campaign", "targeting", "keywords", "ad", "review"];
const NEW_AD_GROUP: Step[] = ["keywords", "ad", "review"];
type Place = { resourceName: string; name: string; type: string | null };

const isHttps = (s: string) => {
  try {
    const u = new URL(s.trim());
    return u.protocol === "https:" && u.hostname.includes(".");
  } catch {
    return false;
  }
};
const BAD_KEYWORD = /[!@%^*()={};~`<>?\\|,]/;

export function GoogleAdsWizard({
  config,
  campaign,
  currency,
  onClose,
}: {
  config: GoogleAdsConfig;
  /** "Add ad group" to this campaign; null = "Create campaign". */
  campaign: GoogleCampaign | null;
  currency: string | null;
  onClose: () => void;
}) {
  const qc = useQueryClient();
  const steps = campaign ? NEW_AD_GROUP : NEW_CAMPAIGN;
  const [step, setStep] = useState(0);
  const at = steps[step]!;
  // 1 campaign & budget
  const [campaignName, setCampaignName] = useState("");
  const [budget, setBudget] = useState("");
  const [maxCpc, setMaxCpc] = useState("");
  const [startDate, setStartDate] = useState("");
  const [endDate, setEndDate] = useState("");
  // 2 locations & languages
  const [places, setPlaces] = useState<Place[]>([]);
  const [languages, setLanguages] = useState<string[]>([config.languages[0]?.value ?? "languageConstants/1000"]);
  // 3 keywords
  const [keywordText, setKeywordText] = useState("");
  const [matchType, setMatchType] = useState("PHRASE");
  const [negativeText, setNegativeText] = useState("");
  // 4 ad
  const [adGroupName, setAdGroupName] = useState("");
  const [adName, setAdName] = useState("");
  const [headlineText, setHeadlineText] = useState("");
  const [descriptionText, setDescriptionText] = useState("");
  const [finalUrl, setFinalUrl] = useState("https://");
  const [path1, setPath1] = useState("");
  const [path2, setPath2] = useState("");

  const readiness = useQuery({
    queryKey: ["automation", "google-ads", "readiness"],
    queryFn: () => api<GoogleReadiness>(`${GOOGLE_ADS_API}/readiness`),
    staleTime: 60_000,
  });
  useEffect(() => {
    if (campaignName && !adGroupName) setAdGroupName(`${campaignName} · ad group`);
    if (campaignName && !adName) setAdName(`${campaignName} · ad`);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [campaignName]);

  /* ------------------------------------------------------------ checks */

  const today = localToday();
  const start = startDate || today;
  const dailyNum = Number(budget);
  const keywords = useMemo(() => [...new Set(lines(keywordText).map((k) => k.toLowerCase()))], [keywordText]);
  const negatives = useMemo(() => [...new Set(lines(negativeText).map((k) => k.toLowerCase()))], [negativeText]);
  const headlines = lines(headlineText);
  const descriptions = lines(descriptionText);
  const r = config.rsa;
  const k = config.keywords;

  const step1 = !campaignName.trim()
    ? "Name the campaign."
    : !(dailyNum > 0)
      ? "Set a daily budget."
      : maxCpc && !(Number(maxCpc) > 0)
        ? "The max CPC must be more than 0, or empty for no limit."
        : !endDate
          ? "Pick an end date."
          : startDate && startDate < today
            ? "The start date is in the past."
            : endDate < start
              ? "The end date is before the start date."
              : null;
  const step2 = places.length === 0 ? "Pick at least one location." : languages.length === 0 ? "Pick at least one language." : null;
  const badKw = [...keywords, ...negatives].find((w) => BAD_KEYWORD.test(w) || w.length > k.chars || w.split(/\s+/).length > k.words);
  const step3 =
    keywords.length === 0
      ? "Add at least one keyword (one per line)."
      : keywords.length > k.max || negatives.length > k.max
        ? `At most ${k.max} keywords (and ${k.max} negative keywords).`
        : badKw
          ? `“${badKw}”: keywords are up to ${k.chars} characters and ${k.words} words, without ! @ % ^ * ( ) = { } ; ~ \` < > ? \\ | ,`
          : null;
  const longHeadline = headlines.find((h) => h.length > r.headlineChars);
  const longDescription = descriptions.find((d) => d.length > r.descriptionChars);
  const step4 = !adGroupName.trim()
    ? "Name the ad group."
    : !adName.trim()
      ? "Name the ad."
      : headlines.length < r.headlinesMin || headlines.length > r.headlinesMax
        ? `Write ${r.headlinesMin} to ${r.headlinesMax} headlines (one per line).`
        : longHeadline
          ? `“${longHeadline}” is longer than ${r.headlineChars} characters.`
          : new Set(headlines.map((h) => h.toLowerCase())).size !== headlines.length
            ? "A headline is listed twice."
            : descriptions.length < r.descriptionsMin || descriptions.length > r.descriptionsMax
              ? `Write ${r.descriptionsMin} to ${r.descriptionsMax} descriptions (one per line).`
              : longDescription
                ? `“${longDescription.slice(0, 40)}…” is longer than ${r.descriptionChars} characters.`
                : !isHttps(finalUrl)
                  ? "The final URL must be a full https:// address."
                  : [path1, path2].some((p) => p.length > r.pathChars || /[\s/]/.test(p))
                    ? `Display paths are up to ${r.pathChars} characters, without spaces or /.`
                    : path2 && !path1
                      ? "Fill display path 1 before path 2."
                      : null;
  const problem: Record<Step, string | null> = { campaign: step1, targeting: step2, keywords: step3, ad: step4, review: null };
  const problems = steps.map((s) => problem[s]);
  const blockedByReadiness = readiness.data ? !readiness.data.ready : false;
  const allValid = problems.every((p) => p === null) && !blockedByReadiness && !readiness.isLoading;
  const accountCurrency = currency ?? readiness.data?.account?.currency ?? null;
  const total = totalPossibleSpend(dailyNum, start, endDate);
  const warning = highDailyWarning(dailyNum, accountCurrency, config.warnDaily);

  /* ------------------------------------------------------------ create + publish */

  const adGroupBody = () => ({
    adName: adName.trim(),
    adGroupName: adGroupName.trim(),
    keywords: keywords.map((text) => ({ text, matchType })),
    negativeKeywords: negatives.map((text) => ({ text, matchType: "BROAD" })),
    ad: { headlines, descriptions, finalUrl: finalUrl.trim(), path1: path1 || null, path2: path2 || null },
  });
  const campaignBody = () => ({
    ...adGroupBody(),
    campaign: {
      name: campaignName.trim(),
      dailyBudget: dailyNum,
      maxCpc: maxCpc ? Number(maxCpc) : null,
      startDate: startDate || null,
      endDate,
      locations: places.map((p) => p.resourceName),
      languages,
    },
  });

  const [created, setCreated] = useState<GoogleBuildResult | null>(null);
  const [published, setPublished] = useState<{ campaignRunning: boolean } | null>(null);
  const refreshLists = () => void qc.invalidateQueries({ queryKey: ["automation", "google-ads"] });
  const build = useMutation({
    mutationFn: () =>
      campaign
        ? api<GoogleBuildResult>(`${GOOGLE_ADS_API}/campaigns/${encodeURIComponent(campaign.id)}/ad-groups`, { method: "POST", json: adGroupBody(), notify: "Ad group created (paused)" })
        : api<GoogleBuildResult>(`${GOOGLE_ADS_API}/build`, { method: "POST", json: campaignBody(), notify: "Campaign created (paused)" }),
    onSuccess: (res) => {
      setCreated(res);
      refreshLists();
    },
    onError: refreshLists,
  });
  const publish = usePublishAd();
  // A new campaign is always made paused; one that was picked may be running (the server checks again).
  const campaignRunning = campaign?.state === "active";
  const createAndPublish = async () => {
    const res = created ?? (await build.mutateAsync().catch(() => null));
    if (res) setPublished(await publish.publish({ buildId: res.buildId, adName: adName.trim(), campaignRunning }));
  };
  const busy = build.isPending || publish.isPending;
  const canNext = problems[step] === null;
  const langLabel = (v: string) => config.languages.find((l) => l.value === v)?.label ?? v;

  return (
    <Modal open onClose={onClose} title={campaign ? `Add ad group to “${campaign.name}”` : "Create Google Search campaign"} wide>
      <ol className="mb-4 flex flex-wrap gap-x-4 gap-y-1 text-xs" aria-label="Steps">
        {steps.map((s, i) => (
          <li key={s} aria-current={i === step ? "step" : undefined} className={i === step ? "font-semibold text-ink" : i < step ? "text-slate-550" : "text-slate-400"}>
            {i + 1}. {STEP_LABEL[s]}
          </li>
        ))}
      </ol>

      <Readout readiness={readiness.data} loading={readiness.isLoading} error={readiness.error} />

      <div className="text-sm">
        {at === "campaign" && (
          <div className="grid gap-x-4 sm:grid-cols-2">
            <div className="sm:col-span-2">
              <label className="label" htmlFor="g-campaign-name">
                Campaign name
              </label>
              <input id="g-campaign-name" className="input mb-3" value={campaignName} maxLength={200} onChange={(e) => setCampaignName(e.target.value)} />
            </div>
            <div>
              <label className="label" htmlFor="g-budget">
                Daily budget{accountCurrency ? ` (${accountCurrency})` : ""}
              </label>
              <input id="g-budget" className="input mb-3" type="number" min="0.01" step="0.01" inputMode="decimal" value={budget} onChange={(e) => setBudget(e.target.value)} />
            </div>
            <div>
              <label className="label" htmlFor="g-max-cpc">
                Max CPC (optional)
              </label>
              <input id="g-max-cpc" className="input mb-1" type="number" min="0.01" step="0.01" inputMode="decimal" value={maxCpc} onChange={(e) => setMaxCpc(e.target.value)} />
              <p className="mb-3 text-[13px] text-slate-550">Bidding: Maximize clicks. A max CPC caps what one click can cost.</p>
            </div>
            {warning && (
              <p className="mb-3 rounded-lg border border-warn bg-warn-soft px-3 py-2 text-ink sm:col-span-2" role="alert">
                {warning}
              </p>
            )}
            <div>
              <label className="label" htmlFor="g-start">
                Start date (optional — default: today)
              </label>
              <input id="g-start" className="input mb-3" type="date" min={today} value={startDate} onChange={(e) => setStartDate(e.target.value)} />
            </div>
            <div>
              <label className="label" htmlFor="g-end">
                End date (required)
              </label>
              <input id="g-end" className="input mb-3" type="date" min={today} value={endDate} onChange={(e) => setEndDate(e.target.value)} />
            </div>
            {total && (
              <p className="text-slate-550 sm:col-span-2">
                Total possible spend: {money(total.total, accountCurrency)} ({money(dailyNum, accountCurrency)} × {total.days} {total.days === 1 ? "day" : "days"}). Dates are in the Google Ads account's time
                zone{readiness.data?.account?.timeZone ? ` (${readiness.data.account.timeZone})` : ""}.
              </p>
            )}
          </div>
        )}

        {at === "targeting" && (
          <div>
            <LocationPicker values={places} onChange={setPlaces} />
            <fieldset>
              <legend className="label">Languages</legend>
              <div className="grid grid-cols-2 gap-1 sm:grid-cols-3">
                {config.languages.map((l) => (
                  <label key={l.value} className="flex items-center gap-2">
                    <input type="checkbox" checked={languages.includes(l.value)} onChange={(e) => setLanguages((cur) => (e.target.checked ? [...cur, l.value] : cur.filter((x) => x !== l.value)))} />
                    {l.label}
                  </label>
                ))}
              </div>
            </fieldset>
            <p className="mt-3 text-[13px] text-slate-550">Google Search only (no Search partners, no Display).</p>
          </div>
        )}

        {at === "keywords" && (
          <div>
            <label className="label" htmlFor="g-keywords">
              Keywords <span className="font-normal text-slate-500">(one per line · {keywords.length} / {k.max})</span>
            </label>
            <textarea id="g-keywords" className="input mb-3 min-h-[7rem] font-mono text-xs" value={keywordText} onChange={(e) => setKeywordText(e.target.value)} placeholder={"email automation\nwhatsapp marketing tool"} />
            <label className="label" htmlFor="g-match">
              Match type
            </label>
            <select id="g-match" className="input mb-3" value={matchType} onChange={(e) => setMatchType(e.target.value)}>
              {config.matchTypes.map((m) => (
                <option key={m} value={m}>
                  {m === "BROAD" ? "Broad" : m === "PHRASE" ? "Phrase" : "Exact"}
                </option>
              ))}
            </select>
            <label className="label" htmlFor="g-negatives">
              Negative keywords (optional, one per line{campaign ? ", for this ad group" : ""})
            </label>
            <textarea id="g-negatives" className="input min-h-[4rem] font-mono text-xs" value={negativeText} onChange={(e) => setNegativeText(e.target.value)} placeholder={"free\njobs"} />
          </div>
        )}

        {at === "ad" && (
          <div>
            <div className="grid gap-x-4 sm:grid-cols-2">
              <div>
                <label className="label" htmlFor="g-adgroup">
                  Ad group name
                </label>
                <input id="g-adgroup" className="input mb-3" value={adGroupName} maxLength={200} onChange={(e) => setAdGroupName(e.target.value)} />
              </div>
              <div>
                <label className="label" htmlFor="g-ad-name">
                  Ad name (on this page)
                </label>
                <input id="g-ad-name" className="input mb-3" value={adName} maxLength={200} onChange={(e) => setAdName(e.target.value)} />
              </div>
            </div>
            <label className="label" htmlFor="g-headlines">
              Headlines{" "}
              <span className="font-normal text-slate-500">
                (one per line, {r.headlinesMin}–{r.headlinesMax}, up to {r.headlineChars} characters · {headlines.length})
              </span>
            </label>
            <textarea id="g-headlines" className="input mb-3 min-h-[6rem]" value={headlineText} onChange={(e) => setHeadlineText(e.target.value)} />
            <label className="label" htmlFor="g-descriptions">
              Descriptions{" "}
              <span className="font-normal text-slate-500">
                (one per line, {r.descriptionsMin}–{r.descriptionsMax}, up to {r.descriptionChars} characters · {descriptions.length})
              </span>
            </label>
            <textarea id="g-descriptions" className="input mb-3 min-h-[4rem]" value={descriptionText} onChange={(e) => setDescriptionText(e.target.value)} />
            <div className="grid gap-x-4 sm:grid-cols-3">
              <div className="sm:col-span-3">
                <label className="label" htmlFor="g-url">
                  Final URL
                </label>
                <input id="g-url" className="input mb-3" type="url" value={finalUrl} onChange={(e) => setFinalUrl(e.target.value)} />
              </div>
              <div>
                <label className="label" htmlFor="g-path1">
                  Display path 1 (optional)
                </label>
                <input id="g-path1" className="input mb-3" value={path1} maxLength={r.pathChars} onChange={(e) => setPath1(e.target.value)} />
              </div>
              <div>
                <label className="label" htmlFor="g-path2">
                  Display path 2 (optional)
                </label>
                <input id="g-path2" className="input mb-3" value={path2} maxLength={r.pathChars} onChange={(e) => setPath2(e.target.value)} />
              </div>
            </div>
          </div>
        )}

        {at === "review" && (
          <div className="space-y-3">
            <dl className="grid grid-cols-[10rem_1fr] gap-x-3 gap-y-1.5 rounded-xl border border-line bg-surface-muted p-4">
              <dt className="text-slate-550">Campaign</dt>
              {campaign ? (
                <>
                  <dd className="text-ink">
                    {campaign.name} ({campaignRunning ? "running" : "paused"}, ends {campaign.endDate})
                  </dd>
                  <dt className="text-slate-550">Daily budget</dt>
                  <dd className="text-ink">{campaign.dailyBudget === null ? "—" : money(campaign.dailyBudget, accountCurrency)} · the campaign's, shared by all its ad groups</dd>
                  <dt className="text-slate-550">Ad group</dt>
                  <dd className="text-ink">{adGroupName} (paused)</dd>
                </>
              ) : (
                <>
                  <dd className="text-ink">{campaignName} (Search, Google Search only, paused)</dd>
                  <dt className="text-slate-550">Daily budget</dt>
                  <dd className="text-ink">
                    {dailyNum > 0 ? money(dailyNum, accountCurrency) : "—"} · Maximize clicks{maxCpc ? `, max CPC ${money(Number(maxCpc), accountCurrency)}` : ""}
                  </dd>
                  <dt className="text-slate-550">Schedule</dt>
                  <dd className="text-ink">
                    {startDate || `${today} (today)`} → {endDate || "—"}
                  </dd>
                  <dt className="text-slate-550">Total possible spend</dt>
                  <dd className="font-semibold text-ink">{total ? `${money(total.total, accountCurrency)} (${money(dailyNum, accountCurrency)} × ${total.days} ${total.days === 1 ? "day" : "days"})` : "—"}</dd>
                  <dt className="text-slate-550">Locations</dt>
                  <dd className="text-ink">{places.map((p) => p.name).join(", ")}</dd>
                  <dt className="text-slate-550">Languages</dt>
                  <dd className="text-ink">{languages.map(langLabel).join(", ")}</dd>
                </>
              )}
              <dt className="text-slate-550">Keywords</dt>
              <dd className="text-ink">
                {keywords.length} ({matchType.toLowerCase()} match){negatives.length ? ` · ${negatives.length} negative` : ""}
              </dd>
              <dt className="text-slate-550">Ad</dt>
              <dd className="text-ink">
                {headlines.length} headlines, {descriptions.length} descriptions → {finalUrl}
              </dd>
            </dl>
            <p className="text-[13px] text-slate-550">Google may spend up to twice the daily budget on a single day, but not more than the daily budget × days over the month.</p>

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

            {campaignRunning && !published && (
              <p className="rounded-lg border border-warn bg-warn-soft px-3 py-2 text-ink" role="alert">
                <strong>This campaign is already running.</strong> Once published, the new ad group can start spending immediately. “Create paused” spends nothing.
              </p>
            )}

            {created ? (
              <div className="rounded-lg border border-line px-3 py-2" role="status">
                <div className="font-semibold text-ink">
                  {!published ? "Created — paused, nothing is spending" : published.campaignRunning ? "Published — the campaign is running" : "Published — the campaign is still paused"}
                </div>
                <div className="font-mono text-xs text-slate-550">
                  campaign {created.campaignId} · ad group {created.adGroupId} · ad {created.adId}
                </div>
                {published && (
                  <div className="mt-1 text-slate-550">
                    {published.campaignRunning ? "" : "Nothing spends until you press Resume on the campaign. "}Google reviews the ad before it serves; see the Ads section.
                  </div>
                )}
              </div>
            ) : (
              <p className="text-slate-550">
                “Create paused” makes the {campaign ? "" : "campaign, "}ad group, ad and keywords, all paused: nothing spends. You can publish later from the Ads section.
              </p>
            )}

            {!published && !campaignRunning && <p className="text-slate-550">Publishing turns on the ad and its ad group. The campaign stays paused: nothing spends until you press Resume on it.</p>}

            {build.error ? <ErrorNote error={build.error} /> : null}
            {publish.error ? <ErrorNote error={publish.error} /> : null}
          </div>
        )}
      </div>

      {problems[step] && <p className="mt-3 text-sm text-slate-550">{problems[step]}</p>}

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
            {at !== "review" ? (
              <button type="button" className="btn-primary" onClick={() => setStep(step + 1)} disabled={!canNext}>
                Next
              </button>
            ) : (
              <>
                {!created && (
                  <button type="button" className="btn-ghost" onClick={() => build.mutate()} disabled={!allValid || busy}>
                    {build.isPending ? "Creating…" : "Create paused"}
                  </button>
                )}
                <button type="button" className="btn-primary" onClick={() => void createAndPublish()} disabled={(!created && !allValid) || busy}>
                  {publish.isPending ? "Publishing…" : created ? "Publish" : "Create and publish"}
                </button>
              </>
            )}
          </>
        )}
      </div>
    </Modal>
  );
}

/** Google's location suggestions: type 2+ letters, pick results; picked places show as removable chips. */
function LocationPicker({ values, onChange }: { values: Place[]; onChange: (v: Place[]) => void }) {
  const [text, setText] = useState("");
  const [query, setQuery] = useState("");
  useEffect(() => {
    const t = window.setTimeout(() => setQuery(text.trim()), 300);
    return () => window.clearTimeout(t);
  }, [text]);
  const search = useQuery({
    queryKey: ["automation", "google-ads", "locations", query],
    queryFn: () => api<{ results: Place[] }>(`${GOOGLE_ADS_API}/locations?q=${encodeURIComponent(query)}`),
    enabled: query.length >= 2,
    staleTime: 10 * 60_000,
  });
  const chosen = new Set(values.map((v) => v.resourceName));
  const results = (search.data?.results ?? []).filter((r) => !chosen.has(r.resourceName));
  return (
    <div className="mb-3">
      <label className="label" htmlFor="g-locations">
        Locations (required)
      </label>
      {values.length > 0 && (
        <ul className="mb-2 flex flex-wrap gap-1.5" aria-label="Chosen locations">
          {values.map((v) => (
            <li key={v.resourceName} className="flex items-center gap-1 rounded-full border border-line bg-surface-muted px-2 py-0.5 text-xs text-ink">
              {v.name}
              <button type="button" className="text-slate-500 hover:text-crit" aria-label={`Remove ${v.name}`} onClick={() => onChange(values.filter((x) => x.resourceName !== v.resourceName))}>
                ×
              </button>
            </li>
          ))}
        </ul>
      )}
      <input id="g-locations" className="input" value={text} onChange={(e) => setText(e.target.value)} placeholder="Type a country, state or city…" autoComplete="off" />
      {query.length >= 2 && (
        <div className="mt-1 rounded-lg border border-line">
          {search.isLoading ? (
            <div className="px-3 py-2 text-xs text-slate-550">Searching…</div>
          ) : search.error ? (
            <div className="px-3 py-2 text-xs text-crit">{(search.error as Error).message}</div>
          ) : results.length === 0 ? (
            <div className="px-3 py-2 text-xs text-slate-550">No matches.</div>
          ) : (
            <ul>
              {results.map((r) => (
                <li key={r.resourceName}>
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
                    {r.type ? <span className="ml-2 text-xs text-slate-500">{r.type}</span> : null}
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

function Readout({ readiness, loading, error }: { readiness: GoogleReadiness | undefined; loading: boolean; error: unknown }) {
  if (loading)
    return (
      <div className="mb-4 flex items-center gap-2 text-sm text-slate-550">
        <Spinner /> Checking the Google Ads connection…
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

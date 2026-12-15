// Date ranges for the read-only Insights views (Meta Ads → Insights, Google Ads → Insights). Pure.

/** The query string for a range (+ extra params). */
export function rangeParams(r: { key: string; since?: string; until?: string }, extra: Record<string, string | undefined> = {}): string {
  const p = new URLSearchParams({ range: r.key });
  if (r.key === "custom") {
    if (r.since) p.set("since", r.since);
    if (r.until) p.set("until", r.until);
  }
  for (const [k, v] of Object.entries(extra)) if (v) p.set(k, v);
  return p.toString();
}

/** Days in a custom range, inclusive (NaN when a date is missing). */
export function rangeDays(since?: string, until?: string): number {
  if (!since || !until) return NaN;
  return Math.round((Date.parse(`${until}T00:00:00Z`) - Date.parse(`${since}T00:00:00Z`)) / 86_400_000) + 1;
}

/** Why a custom range can't be used yet (null = fine). */
export function customRangeProblem(since: string | undefined, until: string | undefined, maxDays: number): string | null {
  const days = rangeDays(since, until);
  if (Number.isNaN(days)) return "Pick a start and an end date.";
  if (days < 1) return "The end date is before the start date.";
  if (days > maxDays) return `Pick at most ${maxDays} days.`;
  return null;
}

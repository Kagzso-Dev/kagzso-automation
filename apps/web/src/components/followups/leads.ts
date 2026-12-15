// WhatsApp follow-ups: the pure rules the page uses (languages, tabs, filters, today's numbers, Meta's error codes, dates).

import { MODE_LABEL, STATUS_LABEL, type InterestedLeadsConfig, type Lead } from "../../lib/interestedLeads";

/** One colour per language: the chip's dot and the row's left border. Kept clear of the status colours. */
export const LANGUAGES: { code: string; name: string; color: string }[] = [
  { code: "en", name: "English", color: "#3B82F6" },
  { code: "ta", name: "Tamil", color: "#8B5CF6" },
  { code: "hi", name: "Hindi", color: "#F97316" },
  { code: "te", name: "Telugu", color: "#EC4899" },
  { code: "ml", name: "Malayalam", color: "#14B8A6" },
  { code: "kn", name: "Kannada", color: "#A8793A" },
];
export const language = (code: string) => LANGUAGES.find((l) => l.code === code) ?? { code, name: code, color: "#8A94A6" };

/** The page's language; "all" = every language (?lang=all). */
export const ALL = "all";

export const who = (l: Pick<Lead, "customerName" | "phone">) => l.customerName ?? l.phone;

/* ================================================================== tabs */

export type Tab = "leads" | "needs_review" | "templates" | "shadow" | "auto" | "optouts" | "deleted" | "all";
export type LeadListTab = Extract<Tab, "leads" | "needs_review" | "deleted" | "all">;
const TABS: { value: Tab; label: string; adminOnly?: boolean }[] = [
  { value: "leads", label: "Leads" },
  { value: "needs_review", label: "Needs review" },
  { value: "templates", label: "Templates" },
  { value: "shadow", label: "Shadow decisions" },
  { value: "auto", label: "Auto-sent" },
  { value: "optouts", label: "Opt-outs", adminOnly: true }, // the API answers 403 to editors
  { value: "deleted", label: "Deleted", adminOnly: true },
  { value: "all", label: "All" },
];
export const tabsFor = (canEdit: boolean) => TABS.filter((t) => canEdit || !t.adminOnly);

/* ================================================================== status */

/** The follow-up status shown in the list (New / Sent manually / Sent automatically / Needs review, else the lead's own). */
export function followUpStatus(l: Pick<Lead, "status" | "sentBy">): string {
  if (l.status === "new") return "New";
  if (l.status === "needs_review") return "Needs review";
  if (l.status === "sent") return l.sentBy === "Full auto" ? "Sent automatically" : "Sent manually";
  return STATUS_LABEL[l.status] ?? l.status;
}

const META_ERROR: Record<string, string> = {
  "131049": "Marketing message limit reached for this customer. Send by SMS or email, or retry after 24 hours",
  "131026": "Number not on WhatsApp or app outdated. Verify the number",
  "131042": "Payment/billing issue",
};
/** Meta's error code in a lead's reason ("Meta 131049: …"), with what it means when it is one of the known ones. */
export function metaError(reason: string | null): { code: string; text: string | null } | null {
  const known = reason?.match(/\b(131049|131026|131042)\b/)?.[1];
  const code = known ?? reason?.match(/\bMeta (\d{3,6})\b/)?.[1];
  return code ? { code, text: META_ERROR[code] ?? null } : null;
}

export const isTagged = (l: Lead) => l.contact.result === "created" || l.contact.result === "existing";

/* ================================================================== who may do what (the API checks the same rules) */

const consentAllows = (l: Lead) => l.whatsappConsent !== false || !!l.canOverrideConsent;
export const canSend = (l: Lead, c: InterestedLeadsConfig) =>
  c.canEdit && !l.deletedAt && ["new", "needs_review", "failed"].includes(l.status) && l.canRetry && c.mode !== "off" && consentAllows(l);
export const canApprove = (l: Lead, c: InterestedLeadsConfig) =>
  c.canEdit && !l.deletedAt && ["new", "needs_review"].includes(l.status) && !l.qualifiedAt && !l.wrongLead && !l.suppressed && c.mode !== "off" && consentAllows(l);
export const canDismiss = (l: Lead, c: InterestedLeadsConfig) => c.canEdit && ["new", "needs_review", "failed", "not_interested"].includes(l.status);
export const modeLabel = (c: InterestedLeadsConfig) => MODE_LABEL[c.effectiveMode];

/* ================================================================== filters (in the browser: the API has none for these) */

export type StatusFilter = "all" | "new" | "needs_review" | "sending" | "sent" | "delivered" | "read" | "replied" | "failed" | "tagged" | "not_interested" | "dismissed";
const STATUS_FILTERS: { value: StatusFilter; label: string; notInLeads?: boolean }[] = [
  { value: "all", label: "Any status" },
  { value: "new", label: "New" },
  { value: "needs_review", label: "Needs review", notInLeads: true },
  { value: "sending", label: "Sending" },
  { value: "sent", label: "Sent (all)" },
  { value: "delivered", label: "Delivered" },
  { value: "read", label: "Read" },
  { value: "replied", label: "Replied" },
  { value: "failed", label: "Failed" },
  { value: "tagged", label: "Tagged" },
  { value: "not_interested", label: "Not interested", notInLeads: true },
  { value: "dismissed", label: "Dismissed", notInLeads: true },
];
export const statusFiltersFor = (tab: LeadListTab) => STATUS_FILTERS.filter((s) => tab !== "leads" || !s.notInLeads);

export type DateFilter = "any" | "today" | "yesterday" | "7d" | "30d" | "custom";
export const DATE_FILTERS: { value: DateFilter; label: string }[] = [
  { value: "any", label: "Any date" },
  { value: "today", label: "Today" },
  { value: "yesterday", label: "Yesterday" },
  { value: "7d", label: "Last 7 days" },
  { value: "30d", label: "Last 30 days" },
  { value: "custom", label: "Custom range" },
];

export interface Filters {
  /** The lead's industry (Restaurant, Salon, …); "all" = any. */
  field: string;
  status: StatusFilter;
  date: DateFilter;
  /** yyyy-mm-dd, used by the custom range (both days included). */
  from: string;
  to: string;
}
export const NO_FILTERS: Filters = { field: "all", status: "all", date: "any", from: "", to: "" };
export const filterCount = (f: Filters) => [f.field !== "all", f.status !== "all", f.date === "custom" ? !!(f.from || f.to) : f.date !== "any"].filter(Boolean).length;

const DAY = 24 * 60 * 60_000;
const ms = (t: string | number) => new Date(t).getTime();
const startOfDay = (t: string | number) => new Date(t).setHours(0, 0, 0, 0);
/** Whole calendar days between `t` and `now` (0 = today, 1 = yesterday). */
export const daysAgo = (t: string | number, now = Date.now()) => Math.round((startOfDay(now) - startOfDay(t)) / DAY);

function inDateRange(t: string, f: Filters, now: number): boolean {
  if (f.date === "any") return true;
  if (f.date === "custom") return (!f.from || ms(t) >= ms(`${f.from}T00:00`)) && (!f.to || startOfDay(t) <= ms(`${f.to}T00:00`));
  const d = daysAgo(t, now);
  return f.date === "today" ? d === 0 : f.date === "yesterday" ? d === 1 : d < (f.date === "7d" ? 7 : 30);
}

function hasStatus(l: Lead, s: StatusFilter): boolean {
  if (s === "all") return true;
  if (s === "tagged") return isTagged(l);
  if (s === "delivered" || s === "read" || s === "replied") return l.status === "sent" && l.result === s;
  return l.status === s;
}

export const applyFilters = (leads: Lead[], f: Filters, now = Date.now()) =>
  leads.filter((l) => (f.field === "all" || l.field === f.field) && hasStatus(l, f.status) && inDateRange(l.callDate, f, now));

/* ================================================================== today's numbers */

/**
 * Counted over the newest leads of the language (the API has no daily totals). `yesterday` is null when the newest leads
 * don't reach back far enough to compare.
 */
export function dayStats(newest: Lead[], total: number, now = Date.now()) {
  const on = (day: number, at: (l: Lead) => string | null | undefined, list = newest) => list.filter((l) => at(l) && daysAgo(at(l)!, now) === day).length;
  const last = newest[newest.length - 1];
  const reachesBack = newest.length >= total || (!!last && daysAgo(last.createdAt, now) > 1);
  const perDay = (at: (l: Lead) => string | null | undefined, list?: Lead[]) => ({ today: on(0, at, list), yesterday: reachesBack ? on(1, at, list) : null });
  const failed = newest.filter((l) => l.status === "failed");
  return {
    leads: perDay((l) => l.createdAt),
    sent: perDay((l) => l.sentAt, newest.filter((l) => l.status === "sent")),
    reviewToday: on(0, (l) => l.createdAt, newest.filter((l) => l.status === "needs_review")),
    failed: { all: failed.length, today: on(0, (l) => l.sentByAt, failed) },
  };
}

/* ================================================================== small formatters */

export const initials = (name: string) =>
  name
    .split(/\s+/)
    .filter((w) => /\p{L}/u.test(w))
    .slice(0, 2)
    .map((w) => [...w][0]!.toUpperCase())
    .join("");
export const fmtTime = (t: string) => new Date(t).toLocaleTimeString("en-IN", { hour: "numeric", minute: "2-digit" });
export function fmtDay(t: string): string {
  const d = daysAgo(t);
  if (d === 0) return "Today";
  if (d === 1) return "Yesterday";
  const date = new Date(t);
  return date.toLocaleDateString("en-IN", { day: "numeric", month: "short", year: date.getFullYear() === new Date().getFullYear() ? undefined : "numeric" });
}
export const fmtWhen = (t: string) => `${fmtDay(t)}, ${fmtTime(t)}`;

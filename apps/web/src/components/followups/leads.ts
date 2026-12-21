// WhatsApp follow-ups: the pure rules the page uses (languages, tabs, filters, today's numbers, Meta's error codes, dates).

import { AI_CALL_STAGE_LABELS, type AiCallStage } from "@dispatch/shared";
import { labels, t as text } from "../../i18n";
import { formatShortDate, formatTime, joinDayTime, relativeDay } from "../../i18n/format";
import { MODE_LABEL, STATUS_LABEL, type AutoSkip, type HoldCode, type InterestedLeadsConfig, type Lead } from "../../lib/interestedLeads";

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
const TABS: { value: Tab; adminOnly?: boolean }[] = [
  { value: "leads" },
  { value: "needs_review" },
  { value: "templates" },
  { value: "shadow" },
  { value: "auto" },
  { value: "optouts", adminOnly: true }, // the API answers 403 to editors
  { value: "deleted", adminOnly: true },
  { value: "all" },
];
export const tabsFor = (canEdit: boolean) => TABS.filter((t) => canEdit || !t.adminOnly).map(({ value }) => ({ value, label: text(`leads.tab.${value}`) }));

/** The tab that lists a lead with this status. */
export const tabOfStatus = (status: Lead["status"]): LeadListTab =>
  status === "needs_review" ? "needs_review" : ["new", "scheduled", "sending", "sent", "failed"].includes(status) ? "leads" : "all";

/* ================================================================== status */

/** What the API puts in sentBy when no person sent it. */
const FULL_AUTO = "Full auto";
/** Who sent it, as shown: a person's email stays as it is. */
export const senderName = (sentBy: string) => (sentBy === FULL_AUTO ? MODE_LABEL.full_auto : sentBy);

/** The follow-up status shown in the list (New / Manual Check / Sent manually / Sent automatically / Needs review, else the lead's own). */
export function followUpStatus(l: Pick<Lead, "status" | "sentBy" | "manualCheck">): string {
  if (needsIndustry(l)) return text("followups.manualCheck");
  if (l.status === "new") return text("status.newLead");
  if (l.status === "sent") return l.sentBy === FULL_AUTO ? text("status.sentAutomatically") : text("status.sentManually");
  return STATUS_LABEL[l.status] ?? l.status;
}

/** "Restaurant auto-send is OFF": the switch that kept automatic sending from this call, in the reader's language. */
export function autoSkipText(channel: "whatsapp" | "email", s: AutoSkip): string {
  if (s.code === "held") return holdText(s.hold ?? "paused");
  if (s.code === "stage_off") return text("stages.autoOff", { stage: stageName(s.stage ?? "") });
  if (s.code === "industry_off") return text("followups.auto.skip.industry_off", { name: s.industry ?? text("followups.industry.label") });
  return text(`followups.auto.skip.${s.code}.${channel}`);
}

/** What holds automatic sending: "Auto sending is held: Meta quality rating is YELLOW". */
export const holdText = (code: HoldCode): string => text(`followups.hold.text.${code}`);

/* ------------------------------------------------------------------ call stages (0067) */

/** The Voicecall page's "Call completed" list. */
export const ARCHIVED = "ARCHIVED";
export type StageFilter = AiCallStage | typeof ARCHIVED;
const STAGE_NAME: Record<StageFilter, string> = labels("stages.name", [...(Object.keys(AI_CALL_STAGE_LABELS) as AiCallStage[]), ARCHIVED]);
/** Most used first. */
export const STAGE_FILTERS: StageFilter[] = ["INTERESTED", "FOLLOW_UP_NEEDED", "CALLBACK_REQUESTED", "NOT_INTERESTED", "NO_ANSWER", "FAILED", "DO_NOT_CALL", "NOT_CALLED", "QUEUED", "CALLING", "APPROVED", "REJECTED", ARCHIVED];
export const stageName = (stage: string): string => STAGE_NAME[stage as StageFilter] ?? stage;

/** The API's own English reasons, said in the reader's language. Anything else (a template's, Meta's) stays as it is. */
const REASONS: Record<string, "nobody_spoke" | "hung_up" | "wrong_person"> = {
  "No consent: nobody spoke on this call": "nobody_spoke",
  "Never sent: the customer hung up without speaking": "hung_up",
  "Never sent: someone else answered (wrong person)": "wrong_person",
};
const stageOfLabel = (label: string) => stageName(Object.entries(AI_CALL_STAGE_LABELS).find(([, name]) => name === label)?.[0] ?? label);
export function reasonText(reason: string): string {
  const known = REASONS[reason];
  if (known) return text(`stages.reason.${known}`);
  const set = reason.match(/^(Not sent: )?(.+) was set by (\S+)$/);
  if (set) return text(set[1] ? "stages.closedBy" : "stages.setBy", { stage: stageOfLabel(set[2]!), name: set[3]! });
  const cancelled = reason.match(/^Cancelled by (\S+)$/);
  if (cancelled) return text("stages.cancelledBy", { name: cancelled[1]! });
  const stopped = reason.match(/^Stopped with “Stop all now” by (\S+)$/);
  return stopped ? text("stages.stoppedBy", { name: stopped[1]! }) : reason;
}
/** "12:05" today, with the day otherwise. */
export const willSendText = (at: string) => text("stages.willSend", { when: daysAgo(at) === 0 ? fmtTime(at) : fmtWhen(at) });

const META_ERROR: Record<string, string> = labels("metaError", ["131049", "131026", "131042"]);
/** Meta's error code in a lead's reason ("Meta 131049: …"), with what it means when it is one of the known ones. */
export function metaError(reason: string | null): { code: string; text: string | null } | null {
  const known = reason?.match(/\b(131049|131026|131042)\b/)?.[1];
  const code = known ?? reason?.match(/\bMeta (\d{3,6})\b/)?.[1];
  return code ? { code, text: META_ERROR[code] ?? null } : null;
}

export const isTagged = (l: Lead) => l.contact.result === "created" || l.contact.result === "existing";

/* ================================================================== who may do what (the API checks the same rules) */

/** 0063: the AI could not tell the industry: a person listens and chooses it before anything can be sent. */
export const needsIndustry = (l: Pick<Lead, "status" | "manualCheck">) => !!l.manualCheck && ["new", "needs_review", "failed"].includes(l.status);
/** The industry can still be changed (the API refuses it while a message is scheduled). */
export const canSetIndustry = (l: Lead, c: InterestedLeadsConfig) => c.canEdit && !l.deletedAt && ["new", "needs_review", "failed"].includes(l.status);

// 0067: only an Interested lead can be confirmed by hand; one of another call stage needs the AI's own evidence. A request
// not to be contacted that the AI heard blocks everybody.
const consentAllows = (l: Lead) =>
  !l.stopHeard && (l.interestedLead === false ? l.whatsappConsent === true && l.consent.lines.length > 0 : l.whatsappConsent !== false || !!l.canOverrideConsent);
export const canSend = (l: Lead, c: InterestedLeadsConfig) =>
  c.canEdit && !l.deletedAt && ["new", "needs_review", "failed"].includes(l.status) && l.canRetry && c.mode !== "off" && consentAllows(l) && !l.manualCheck;
export const canApprove = (l: Lead, c: InterestedLeadsConfig) =>
  c.canEdit && l.interestedLead !== false && !l.deletedAt && ["new", "needs_review"].includes(l.status) && !l.qualifiedAt && !l.wrongLead && !l.suppressed && c.mode !== "off" && consentAllows(l);
export const canDismiss = (l: Lead, c: InterestedLeadsConfig) => c.canEdit && ["new", "needs_review", "failed", "not_interested"].includes(l.status);
export const modeLabel = (c: InterestedLeadsConfig) => MODE_LABEL[c.effectiveMode];

/* ================================================================== filters (in the browser: the API has none for these) */

export type StatusFilter = "all" | "new" | "needs_review" | "manual_check" | "scheduled" | "sending" | "sent" | "delivered" | "read" | "replied" | "failed" | "tagged" | "not_interested" | "dismissed";
const STATUS_FILTERS = [
  { value: "all", text: "filter.anyStatus" },
  { value: "new", text: "status.newLead" },
  { value: "needs_review", text: "status.needs_review", notInLeads: true },
  { value: "manual_check", text: "followups.manualCheck", notInLeads: true },
  { value: "scheduled", text: "status.scheduled" },
  { value: "sending", text: "status.sending" },
  { value: "sent", text: "filter.sentAll" },
  { value: "delivered", text: "result.delivered" },
  { value: "read", text: "result.read" },
  { value: "replied", text: "result.replied" },
  { value: "failed", text: "status.failed" },
  { value: "tagged", text: "status.tagged" },
  { value: "not_interested", text: "status.not_interested", notInLeads: true },
  { value: "dismissed", text: "status.dismissed", notInLeads: true },
] as const satisfies { value: StatusFilter; text: string; notInLeads?: boolean }[];
export const statusFiltersFor = (tab: LeadListTab) => STATUS_FILTERS.filter((s) => tab !== "leads" || !("notInLeads" in s)).map((s) => ({ value: s.value, label: text(s.text) }));

export type DateFilter = "any" | "today" | "yesterday" | "7d" | "30d" | "custom";
export const dateFilters = (): { value: DateFilter; label: string }[] => [
  { value: "any", label: text("filter.anyDate") },
  { value: "today", label: relativeDay(0) },
  { value: "yesterday", label: relativeDay(-1) },
  { value: "7d", label: text("filter.last7") },
  { value: "30d", label: text("filter.last30") },
  { value: "custom", label: text("filter.custom") },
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
  if (s === "manual_check") return needsIndustry(l);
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
  const reachesBack = newest.length >= total || (!!last && Math.min(daysAgo(last.createdAt, now), last.restoredAt ? daysAgo(last.restoredAt, now) : Infinity) > 1); // a restored lead is listed by that date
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
export const fmtTime = (t: string) => formatTime(t);
export function fmtDay(t: string): string {
  const d = daysAgo(t);
  return d === 0 || d === 1 ? relativeDay(-d) : formatShortDate(t);
}
export const fmtWhen = (t: string) => joinDayTime(fmtDay(t), fmtTime(t));

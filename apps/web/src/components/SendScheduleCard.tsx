import { useEffect, useState, type ReactNode } from "react";
import { Link } from "react-router-dom";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { CalendarClock, Pause, Play } from "lucide-react";
import {
  AI_CALL_LANGUAGE_NAMES,
  callLanguageOfChannel,
  callRunEstimate,
  dayKeyIn,
  emailWindowCapacity,
  explainRunNote,
  formatDateKey,
  formatDurationShort,
  formatHHMM12,
  formatMinutesRange,
  formatWindowLength,
  formatNextRun,
  hhmmToMinutes,
  nextRunPhrase,
  runNeverStarted,
  scheduleDateErrors,
  scheduleIsOver,
  scheduleNextRun,
  SEND_SCHEDULE_CALL_GAP_DEFAULT,
  SEND_SCHEDULE_CALL_GAP_MAX,
  SEND_SCHEDULE_CALL_GAP_MIN,
  SEND_SCHEDULE_DAILY_LIMIT_CHIPS,
  SEND_SCHEDULE_DAILY_LIMIT_MAX,
  SEND_SCHEDULE_DAILY_LIMIT_MIN,
  SEND_SCHEDULE_DEFAULT_END,
  SEND_SCHEDULE_DEFAULT_GAP_MAX,
  SEND_SCHEDULE_DEFAULT_GAP_MIN,
  SEND_SCHEDULE_DEFAULT_LIMIT,
  SEND_SCHEDULE_DEFAULT_START,
  SEND_SCHEDULE_DEFAULT_TIMEZONE,
  SEND_SCHEDULE_FALLBACK_CALL_SECONDS,
  SEND_SCHEDULE_GAP_CEILING,
  SEND_SCHEDULE_GAP_FLOOR,
  SEND_SCHEDULE_LIMIT_CHIPS,
  SEND_SCHEDULE_LIMIT_MAX,
  SEND_SCHEDULE_LIMIT_MIN,
  SEND_SCHEDULE_MAX_WEEKLY_DAYS,
  timezoneLabel,
  warmupStart,
  windowCrossesMidnight,
  windowFit,
  windowLengthMinutes,
  whenPhrase,
  WEEKDAYS,
  type EmailDailyState,
  type SendScheduleChannel,
  type SendScheduleConfig,
  type SendScheduleFlags,
  type SendScheduleFrequency,
  type SendScheduleInput,
  type SendScheduleRunView,
  type SendScheduleStats,
  removeAfterSendLabel,
} from "@dispatch/shared";
import { api } from "../lib/api";
import { refreshContactStats } from "../lib/contactStats";
import { callFlowsHidden, useAiCallsConfig } from "../lib/aiCalls";
import { useCallFlows } from "../lib/callFlows";
import { Badge, ErrorNote, Skeleton, Table, type BadgeTone } from "./ui";
import { TimePicker12 } from "./TimePicker12";

const CONFIG_QUERY = ["send-schedule", "config"];
const viewQuery = (channel: SendScheduleChannel) => ["send-schedule", channel];

export interface ScheduleView {
  schedule: SendScheduleConfig | null;
  nextRunAt: string | null;
  pendingNow: number | null;
  runs: SendScheduleRunView[];
  stats: SendScheduleStats | null;
  /** Calls: average length of this language's recent calls (s); null = no calls yet. */
  avgCallSeconds?: number | null;
  /** Calls: the lowest gap the call service accepts (10 s, or AI_CALLS_MIN_GAP_SEC if higher). */
  minGapSeconds?: number | null;
  /** Calls: the server's own per-run cap (AI_CALLS_MAX_PER_RUN). */
  maxItemsPerRun?: number | null;
  /** Email: the schedule's day (today's allowance, sent today). */
  daily?: EmailDailyState | null;
  /** Email: the random gap between emails (Settings → Bulk send pacing). */
  emailGap?: { minSeconds: number; maxSeconds: number } | null;
  /** Email: the saved list was deleted, so runs send to all active contacts. */
  listMissing?: boolean;
  defaultTimezone: string;
}

const RUN_STATUS: Record<string, { label: string; tone: BadgeTone }> = {
  running: { label: "Running", tone: "accent" },
  done: { label: "Done", tone: "ok" },
  stopped_limit: { label: "Stopped: limit reached", tone: "ok" },
  stopped_window: { label: "Stopped: window ended", tone: "warn" },
  stopped_disabled: { label: "Stopped: paused", tone: "warn" },
  stopped_daily_cap: { label: "Stopped: daily cap", tone: "warn" },
  stopped_daily_limit: { label: "Stopped: daily limit", tone: "ok" },
  cancelled: { label: "Cancelled", tone: "warn" },
  nothing_to_do: { label: "Nothing new", tone: "neutral" },
  not_started: { label: "Not started", tone: "warn" },
  skipped_overlap: { label: "Not started", tone: "neutral" },
  failed: { label: "Failed", tone: "crit" },
};

/** A run's stop reason in plain words ("Stopped: end time reached", "Completed: no pending contacts", …). */
function stopReasonText(r: Pick<SendScheduleRunView, "stopReason" | "status" | "stoppedByDeadline">, isCalls: boolean, isEmail = false): string | null {
  if (isEmail) {
    // The Email Contacts card's own words.
    switch (r.stopReason) {
      case "deadline":
        return "End time reached";
      case "daily_limit":
        return "Daily limit reached";
      case "limit":
        return "Per-run limit reached";
      case "completed":
      case "nothing_to_do":
        return "Completed: no pending contacts";
      case null:
      case undefined:
        if (r.status === "running") return null;
        return r.stoppedByDeadline ? "End time reached" : null;
      default:
        break; // paused, cancelled, … as below
    }
  }
  switch (r.stopReason) {
    case "deadline":
      return "Stopped: end time reached";
    case "limit":
      return isCalls ? "Stopped: call limit reached" : "Stopped: contact limit reached";
    case "completed":
      return isCalls ? "Completed: no pending contacts" : "Completed: all sent";
    case "paused":
      return "Stopped: paused";
    case "cancelled":
      return "Stopped: cancelled";
    case "daily_cap":
      return "Stopped: daily send cap reached";
    case "daily_limit":
      return "Stopped: daily limit reached";
    case "failed":
      return "Stopped: error";
    case "nothing_to_do":
      return isCalls ? "Nothing to do: no pending contacts" : "Nothing new to send";
    case "not_started":
      return "Not started";
    case "overlap":
      return "Not started: previous run still going";
    case null:
    case undefined:
      if (r.status === "running") return null;
      return r.stoppedByDeadline ? "Stopped: end time reached" : null;
    default:
      return r.stopReason;
  }
}

/** The flags (which channels have scheduling on). Shared by the card, the stats row and the pages. */
export function useSendScheduleFlags() {
  return useQuery({
    queryKey: CONFIG_QUERY,
    queryFn: () => api<SendScheduleFlags>("/api/send-schedule/config"),
    staleTime: 5 * 60_000,
    retry: false,
  });
}

function flagOf(channel: SendScheduleChannel): keyof SendScheduleFlags {
  return channel === "email" ? "email" : channel === "whatsapp" ? "whatsapp" : "calls";
}

/** True once the API says this channel's scheduling is on. */
export function useScheduleOn(channel: SendScheduleChannel): boolean {
  return useSendScheduleFlags().data?.[flagOf(channel)] === true;
}

function useScheduleView(channel: SendScheduleChannel, enabled: boolean) {
  return useQuery({
    queryKey: viewQuery(channel),
    queryFn: () => api<ScheduleView>(`/api/send-schedule/${channel}`),
    enabled,
    // Faster while a run is going, so the progress bar moves.
    refetchInterval: (q) => (q.state.data?.runs.some((r) => r.status === "running") ? 5_000 : 30_000),
  });
}

/** Ticks every `ms` (for countdowns). */
export function useNow(ms = 1000): Date {
  const [now, setNow] = useState(() => new Date());
  useEffect(() => {
    const t = setInterval(() => setNow(new Date()), ms);
    return () => clearInterval(t);
  }, [ms]);
  return now;
}

/** 3725 s → "1h 02m 05s"; "<1 min" pieces trimmed for long waits ("3d 4h"). */
export function countdown(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  const d = Math.floor(s / 86400);
  const h = Math.floor((s % 86400) / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  if (d > 0) return `${d}d ${h}h`;
  if (h > 0) return `${h}h ${String(m).padStart(2, "0")}m ${String(sec).padStart(2, "0")}s`;
  return `${m}m ${String(sec).padStart(2, "0")}s`;
}

function clock(iso: string, tz: string): string {
  try {
    return new Date(iso).toLocaleTimeString("en-US", { timeZone: tz, hour: "numeric", minute: "2-digit" });
  } catch {
    return new Date(iso).toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" });
  }
}

function when(iso: string | null): string {
  return iso ? new Date(iso).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short", hour12: true }) : "—";
}

function isWhatsApp(channel: SendScheduleChannel) {
  return channel === "whatsapp";
}

/** Today's "YYYY-MM-DD" in the time zone (the browser's day if the zone is unknown). */
function todayIn(tz: string, now = new Date()): string {
  try {
    return dayKeyIn(tz, now);
  } catch {
    return dayKeyIn(Intl.DateTimeFormat().resolvedOptions().timeZone, now);
  }
}

function emptyForm(channel: SendScheduleChannel): SendScheduleInput {
  const wa = isWhatsApp(channel);
  return {
    frequency: "daily",
    // Weekly takes 1 or 2 days; Monday until changed.
    daysOfWeek: [1],
    dayOfMonth: 1,
    windowStart: SEND_SCHEDULE_DEFAULT_START,
    windowEnd: SEND_SCHEDULE_DEFAULT_END,
    timezone: SEND_SCHEDULE_DEFAULT_TIMEZONE,
    templateId: "",
    listId: null,
    gapSeconds: channel.startsWith("calls-") ? SEND_SCHEDULE_CALL_GAP_DEFAULT : null,
    // WhatsApp "Contacts per run" 50. Calls: "Calls per run (optional)" starts EMPTY = no limit, call until the end
    // time (never saved as 0). Email: none.
    contactsPerRun: wa ? SEND_SCHEDULE_DEFAULT_LIMIT : null,
    gapMinSeconds: wa ? SEND_SCHEDULE_DEFAULT_GAP_MIN : null,
    gapMaxSeconds: wa ? SEND_SCHEDULE_DEFAULT_GAP_MAX : null,
    // Email: "Daily limit (optional)" empty = no limit; Auto increase off; a past-midnight window needs a tick.
    dailyLimit: null,
    autoIncrease: false,
    overnightConfirmed: false,
    // "Remove contact from list after send": OFF until turned on (migration 0048).
    removeAfterSend: false,
    // Start date today (the card's time zone); End date has to be picked.
    startDate: todayIn(SEND_SCHEDULE_DEFAULT_TIMEZONE),
    endDate: null,
  };
}

/**
 * The form for a saved schedule. A WhatsApp one saved before the limit existed gets the defaults; a call schedule
 * without "Calls per run" keeps NO limit (empty box), so its behaviour doesn't change.
 */
function formFromSaved(channel: SendScheduleChannel, saved: SendScheduleConfig, listMissing = false): SendScheduleInput {
  const base = emptyForm(channel);
  return {
    ...base,
    frequency: saved.frequency,
    daysOfWeek: saved.daysOfWeek.length ? saved.daysOfWeek : base.daysOfWeek,
    dayOfMonth: saved.dayOfMonth ?? 1,
    windowStart: saved.windowStart,
    windowEnd: saved.windowEnd,
    timezone: saved.timezone,
    templateId: saved.templateId,
    // A list deleted since: the form shows "All active contacts", which is what the runs now do.
    listId: listMissing ? null : saved.listId,
    gapSeconds: saved.gapSeconds ?? base.gapSeconds,
    contactsPerRun: channel.startsWith("calls-") ? (saved.contactsPerRun ?? null) : (saved.contactsPerRun ?? base.contactsPerRun),
    gapMinSeconds: saved.gapMinSeconds ?? base.gapMinSeconds,
    gapMaxSeconds: saved.gapMaxSeconds ?? base.gapMaxSeconds,
    dailyLimit: saved.dailyLimit ?? null,
    autoIncrease: saved.autoIncrease ?? false,
    overnightConfirmed: saved.overnightConfirmed ?? false,
    removeAfterSend: saved.removeAfterSend ?? false,
    // A start date already behind us shows as today (same runs from now on; past days can't be picked). A schedule
    // saved before dates existed has no end date: the box is empty and has to be filled to save again.
    startDate: saved.startDate && saved.startDate > todayIn(saved.timezone) ? saved.startDate : todayIn(saved.timezone),
    endDate: saved.endDate ?? null,
  };
}

/** The saved schedule as it really runs, for the summary (its own start date, not today's). */
function summaryOfSaved(channel: SendScheduleChannel, saved: SendScheduleConfig): SendScheduleInput {
  return { ...formFromSaved(channel, saved), startDate: saved.startDate ?? null, endDate: saved.endDate ?? null };
}

/** Per channel: what is sent and to whom, for the words on the card. */
function wording(channel: SendScheduleChannel) {
  const lang = callLanguageOfChannel(channel);
  if (channel === "email") {
    return { what: "template", field: "Email template", pick: "Pick an email template to start.", to: "the list's contacts", who: "contacts", unit: "email", page: "/send-queue" };
  }
  if (channel === "whatsapp") {
    return { what: "template", field: "WhatsApp template", pick: "Pick a WhatsApp template to start.", to: "active WhatsApp contacts", who: "contacts", unit: "message", page: "/send-queue" };
  }
  return {
    what: "call flow",
    field: "Call flow (AI agent)",
    pick: "Pick a call flow to start.",
    to: `the ${AI_CALL_LANGUAGE_NAMES[lang!]} customers still “Not called”`,
    who: `${AI_CALL_LANGUAGE_NAMES[lang!]} customers`,
    unit: "call",
    page: lang === "en" ? "/ai-call-customers" : `/${lang}/ai-call-customers`,
  };
}


/** "about 4–5 min" / "about 5 min" / "under 1 min". */
function aboutMinutes(min: number, max: number): string {
  const r = formatMinutesRange(min, max);
  return r.startsWith("about ") || r.startsWith("under ") ? r : `about ${r}`;
}

/** The calls a run will make with these settings: waiting customers, capped by the calls-per-run box and the server's cap. */
function callPlan(
  v: SendScheduleInput,
  waiting: number,
  avgCallSeconds: number | null | undefined,
  maxItemsPerRun: number | null | undefined,
) {
  const caps = [v.contactsPerRun, maxItemsPerRun, SEND_SCHEDULE_LIMIT_MAX].filter((n): n is number => typeof n === "number" && n > 0);
  const cap = Math.min(...caps);
  const gap = v.gapSeconds ?? SEND_SCHEDULE_CALL_GAP_DEFAULT;
  const est = callRunEstimate(waiting, cap, avgCallSeconds ?? SEND_SCHEDULE_FALLBACK_CALL_SECONDS, gap, windowLengthMinutes(v.windowStart, v.windowEnd));
  // Only the server's cap (not the user's own box) is worth a separate mention.
  const serverCapped = maxItemsPerRun != null && waiting > maxItemsPerRun && (v.contactsPerRun == null || v.contactsPerRun > maxItemsPerRun);
  return { ...est, gap, serverCapped };
}

/**
 * "Every day, 8:00 AM–9:00 AM IST. One call at a time, 30 s gap after each call, to pending Tamil customers until
 * 9:00 AM. 9 waiting (about 5 min). … Next run: Tomorrow 8:00 AM."
 */
function summarySentence(
  channel: SendScheduleChannel,
  v: SendScheduleInput,
  opts: {
    /** Calls: how many the schedule would pick now (null = not known yet). */
    waiting?: number | null;
    avgCallSeconds?: number | null;
    maxItemsPerRun?: number | null;
    /** The next-run words (from scheduleNextRun, the same rule as the NEXT RUN stats card); null = leave out. */
    next?: string | null;
    /** Prefix for `next` ("Next run" / "After Save & Start"). */
    nextLabel?: string;
    /** Email: the chosen list's name (null = all active contacts), the random gap, today's allowance + sent. */
    listName?: string | null;
    emailGap?: { minSeconds: number; maxSeconds: number } | null;
    today?: { limit: number; sent: number } | null;
  } = {},
): string {
  const words = wording(channel);
  const parts = [`${whenPhrase(v)}.`];
  if (isWhatsApp(channel)) {
    parts.push(`Up to ${v.contactsPerRun ?? SEND_SCHEDULE_DEFAULT_LIMIT} contacts, one every ${v.gapMinSeconds ?? "?"}–${v.gapMaxSeconds ?? "?"} s.`);
    parts.push("Contacts that already got this template are skipped.");
  } else if (channel === "email") {
    // "One email at a time to all active contacts (25 pending), random gap 20–60 s. Daily limit: 50. Today: 0 of 50 sent."
    const who = opts.listName ? `the active contacts in “${opts.listName}”` : "all active contacts";
    const pending = opts.waiting == null ? "" : ` (${opts.waiting.toLocaleString()} pending)`;
    const gap = opts.emailGap ? `, random gap ${opts.emailGap.minSeconds}–${opts.emailGap.maxSeconds} s` : ", with the usual random gap";
    parts.push(`One email at a time to ${who}${pending}${gap}.`);
    const perRun = v.contactsPerRun;
    if (perRun != null && Number.isFinite(perRun)) parts.push(`Up to ${perRun} ${perRun === 1 ? "email" : "emails"} per run.`);
    const daily = v.dailyLimit;
    if (daily != null && Number.isFinite(daily)) {
      const today = opts.today?.limit ?? daily;
      parts.push(today < daily ? `Daily limit: ${daily} (warming up: ${today} today).` : `Daily limit: ${daily}.`);
      if (opts.today) parts.push(`Today: ${opts.today.sent} of ${today} sent.`);
    }
    parts.push("Contacts that already got this template are skipped.");
  } else {
    const gap = v.gapSeconds ?? SEND_SCHEDULE_CALL_GAP_DEFAULT;
    const until = `${formatHHMM12(v.windowEnd)}${hhmmToMinutes(v.windowEnd) <= hhmmToMinutes(v.windowStart) ? " (next day)" : ""}`;
    const perRun = v.contactsPerRun != null ? `, up to ${v.contactsPerRun} ${v.contactsPerRun === 1 ? "call" : "calls"} per run` : "";
    parts.push(`One call at a time, ${gap} s gap after each call${perRun}, to pending ${words.who} until ${until}.`);
    if (opts.waiting === 0) parts.push("None waiting right now.");
    else if (opts.waiting != null && Number.isFinite(gap)) {
      const plan = callPlan(v, opts.waiting, opts.avgCallSeconds, opts.maxItemsPerRun);
      parts.push(
        plan.fits
          ? `${opts.waiting.toLocaleString()} waiting (${aboutMinutes(plan.minMinutes, plan.maxMinutes)}).`
          : `${opts.waiting.toLocaleString()} waiting.`,
      );
      if (!plan.fits) parts.push(`Window fits about ${plan.fitCount} ${plan.fitCount === 1 ? "call" : "calls"}. The rest continue in the next run.`);
      else if (plan.calls < opts.waiting) parts.push(`This run calls ${plan.calls}; the rest continue in the next run.`);
    }
    parts.push("Customers already called with this flow are skipped.");
  }
  if (opts.next) {
    parts.push(opts.next.startsWith("Running now") && !opts.nextLabel ? `${opts.next}.` : `${opts.nextLabel ?? "Next run"}: ${opts.next}.`);
  }
  return parts.join(" ");
}

type Option = { id: string | null; name: string };

function useWhatToSend(channel: SendScheduleChannel) {
  const lang = callLanguageOfChannel(channel);
  const emailTemplates = useQuery({
    queryKey: ["templates"],
    queryFn: () => api<{ items: { id: string; name: string }[] }>("/api/templates"),
    enabled: channel === "email",
  });
  const lists = useQuery({
    queryKey: ["lists"],
    queryFn: () => api<{ items: { id: string; name: string; _count: { members: number } }[] }>("/api/lists"),
    enabled: channel === "email",
  });
  const waTemplates = useQuery({
    queryKey: ["whatsapp-templates"],
    queryFn: () => api<{ items: { id: string; name: string; providerTemplateName: string | null; archived?: boolean }[] }>("/api/whatsapp/templates"),
    enabled: channel === "whatsapp",
  });
  const aiConfig = useAiCallsConfig();
  const flows = useCallFlows(!!lang && !!aiConfig.data?.flowEditor, lang ?? "en");

  let options: Option[] = [];
  if (channel === "email") options = emailTemplates.data?.items ?? [];
  else if (channel === "whatsapp") options = (waTemplates.data?.items ?? []).filter((t) => t.providerTemplateName && !t.archived);
  else {
    const agentOnly = callFlowsHidden(lang, aiConfig.data);
    options = (flows.data?.items ?? [])
      .filter((f) => f.published && (!agentOnly || f.managedBy?.autonomous))
      .map((f) => ({ id: f.id, name: f.name }));
    if (lang === "en" && !agentOnly) options = [{ id: null, name: "Default agent" }, ...options];
  }
  return { options, lists: lists.data?.items ?? [] };
}

/* ------------------------------------------------------------------ small pieces */

/** Active (green) / Paused (grey) / Running now (blue, pulsing). */
function StatusPill({ state }: { state: "active" | "paused" | "running" | "completed" }) {
  if (state === "completed") {
    return (
      <span className="inline-flex items-center gap-1.5 rounded-full bg-surface-muted px-2.5 py-0.5 text-xs font-semibold text-ink">
        <span className="h-2 w-2 rounded-full bg-ok" aria-hidden />
        Completed
      </span>
    );
  }
  if (state === "running") {
    return (
      <span className="inline-flex items-center gap-1.5 rounded-full bg-accent-soft px-2.5 py-0.5 text-xs font-semibold text-accent-ink">
        <span className="relative flex h-2 w-2" aria-hidden>
          <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-accent opacity-75" />
          <span className="relative inline-flex h-2 w-2 rounded-full bg-accent" />
        </span>
        Running now
      </span>
    );
  }
  return state === "active" ? (
    <span className="inline-flex items-center gap-1.5 rounded-full bg-ok-soft px-2.5 py-0.5 text-xs font-semibold text-ok">
      <span className="h-2 w-2 rounded-full bg-ok" aria-hidden />
      Active
    </span>
  ) : (
    <span className="inline-flex items-center gap-1.5 rounded-full bg-surface-muted px-2.5 py-0.5 text-xs font-semibold text-slate-550">
      <span className="h-2 w-2 rounded-full bg-slate-400" aria-hidden />
      Paused
    </span>
  );
}

function ProgressBar({ done, total, label }: { done: number; total: number; label: string }) {
  const pct = total > 0 ? Math.min(100, Math.round((done / total) * 100)) : 0;
  return (
    <div>
      <div className="mb-1 flex justify-between text-xs text-slate-550">
        <span>{label}</span>
        <span>{pct}%</span>
      </div>
      <div
        className="h-2 overflow-hidden rounded-full bg-surface-muted"
        role="progressbar"
        aria-valuemin={0}
        aria-valuemax={total}
        aria-valuenow={done}
        aria-label={label}
      >
        <div className="h-full rounded-full bg-accent transition-[width] duration-500" style={{ width: `${pct}%` }} />
      </div>
    </div>
  );
}

function Field({ label, htmlFor, children, error, hint }: { label: string; htmlFor?: string; children: ReactNode; error?: string | null; hint?: ReactNode }) {
  return (
    <div>
      {htmlFor ? (
        <label className="label" htmlFor={htmlFor}>
          {label}
        </label>
      ) : (
        <span className="label">{label}</span>
      )}
      {children}
      {error ? (
        <p className="mt-1 text-xs text-crit" role="alert">
          {error}
        </p>
      ) : hint ? (
        <p className="mt-1 text-xs text-slate-550">{hint}</p>
      ) : null}
    </div>
  );
}

function Chip({ on, onClick, children, title, disabled }: { on: boolean; onClick: () => void; children: ReactNode; title?: string; disabled?: boolean }) {
  return (
    <button
      type="button"
      aria-pressed={on}
      title={title}
      disabled={disabled}
      onClick={onClick}
      className={`min-w-[2.75rem] rounded-full border px-3 py-1 text-xs font-semibold transition-colors disabled:cursor-not-allowed disabled:opacity-50 ${
        on ? "border-accent bg-accent text-white" : "border-line bg-surface text-ink hover:bg-surface-muted"
      }`}
    >
      {children}
    </button>
  );
}

/** "Last run (8 Dec): 8:00–8:41 AM · 12 answered, 3 not reached · Stopped: end time reached". */
function lastRunLine(r: SendScheduleRunView, tz: string, isCalls: boolean, isEmail = false): string {
  const from = clock(r.startedAt, tz);
  const to = r.endedAt ? clock(r.endedAt, tz) : from;
  const span = to === from ? from : `${from}–${to}`;
  const day = new Date(r.startedAt).toLocaleDateString(undefined, { day: "numeric", month: "short" });
  if (runNeverStarted(r.status, r.note)) return `Last run (${day}): ${from} · 0 attempted, contacts stay pending`;
  const counts = isCalls ? `${r.sent} answered, ${r.failed} not reached` : `${r.sent} sent, ${r.failed} failed`;
  const skipped = r.skipped ? `, ${r.skipped} skipped` : "";
  const reason = stopReasonText(r, isCalls, isEmail);
  const by = reason ? ` · ${reason}` : "";
  return `Last run (${day}): ${span} · ${counts}${skipped}${by}`;
}

/** The last run's one line, plus the plain-language reason and how to fix it when it didn't go normally. */
function RunLine({ run, text }: { run: SendScheduleRunView; text: string }) {
  const why = explainRunNote(run.status, run.note);
  const problem = why && (run.status === "not_started" || run.status === "failed" || run.status === "skipped_overlap");
  return (
    <div className={problem ? "rounded-lg border border-warn/40 bg-warn/5 px-3 py-2 text-sm" : "text-sm"} title={run.note ?? undefined}>
      <p className="text-ink">{text}</p>
      {problem && why ? (
        <>
          <p className="mt-0.5 text-ink">{why.reason}</p>
          <p className="text-slate-550">
            <span className="font-semibold">How to fix:</span> {why.fix}
          </p>
        </>
      ) : null}
    </div>
  );
}

/* ------------------------------------------------------------------ the card */

/**
 * "Scheduled sending" card. One per channel, each completely separate: email (Contacts), WhatsApp (WhatsApp
 * Contacts) and AI calls (each language's Voicecall Contact page). Renders nothing while that channel's .env switch
 * (ENABLE_SEND_SCHEDULE / ENABLE_WHATSAPP_SCHEDULE / ENABLE_CALL_SCHEDULE) is off, so the page is exactly as before.
 * Sending happens in the worker; this card only saves and shows.
 */
export function SendScheduleCard({ channel }: { channel: SendScheduleChannel }) {
  if (!useScheduleOn(channel)) return null;
  return <SendScheduleBody channel={channel} />;
}

function SendScheduleBody({ channel }: { channel: SendScheduleChannel }) {
  const qc = useQueryClient();
  const isCalls = channel.startsWith("calls-");
  const wa = isWhatsApp(channel);
  const words = wording(channel);
  const view = useScheduleView(channel, true);
  const { options, lists } = useWhatToSend(channel);
  const now = useNow(30_000);

  const saved = view.data?.schedule ?? null;
  const [editing, setEditing] = useState(false);
  const [form, setForm] = useState<SendScheduleInput | null>(null);

  // Calls: how many the chosen call flow would pick right now, for the live summary ("9 waiting"). The saved
  // schedule's own count comes with the view (pendingNow).
  // Email: the same for the chosen template + list ("25 pending"; no list = all active contacts).
  const isEmail = channel === "email";
  const choice = form && (isCalls || isEmail) ? (form.templateId === null ? "__default" : form.templateId) : "";
  const choiceList = isEmail ? (form?.listId ?? "") : "";
  const pendingChoice = useQuery({
    queryKey: ["send-schedule", channel, "pending", choice, choiceList],
    queryFn: () =>
      api<{ pending: number | null }>(
        `/api/send-schedule/${channel}/pending?templateId=${encodeURIComponent(choice)}${choiceList ? `&listId=${encodeURIComponent(choiceList)}` : ""}`,
      ),
    enabled: (isCalls || isEmail) && choice !== "",
    staleTime: 30_000,
  });
  // Email "List (optional)": per-list counts of active contacts that haven't had the chosen template yet.
  const listCounts = useQuery({
    queryKey: ["send-schedule", "email", "list-pending", form?.templateId ?? ""],
    queryFn: () =>
      api<{ all: number; lists: Record<string, number> }>(`/api/send-schedule/email/list-pending?templateId=${encodeURIComponent(form?.templateId ?? "")}`),
    enabled: isEmail && !!form && (editing || !view.data?.schedule),
    staleTime: 30_000,
  });

  // Fill the form once the saved schedule is known.
  useEffect(() => {
    if (!view.data || form) return;
    setForm(saved ? formFromSaved(channel, saved, view.data.listMissing === true) : emptyForm(channel));
  }, [view.data, saved, form, channel]);

  const save = useMutation({
    mutationFn: (body: SendScheduleInput) =>
      api<{ schedule: SendScheduleConfig }>(`/api/send-schedule/${channel}`, { method: "PUT", json: body, notify: "Schedule saved and started" }),
    onSuccess: () => {
      setEditing(false);
      void qc.invalidateQueries({ queryKey: viewQuery(channel) });
      refreshContactStats(qc, channel);
    },
  });
  const toggle = useMutation({
    mutationFn: (on: boolean) =>
      api<{ schedule: SendScheduleConfig }>(`/api/send-schedule/${channel}/enabled`, {
        method: "PUT",
        json: { on },
        notify: on ? "Schedule resumed" : "Schedule paused",
      }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: viewQuery(channel) });
      refreshContactStats(qc, channel);
    },
  });

  if (view.isLoading || (!form && !view.error)) {
    return (
      <section className="card mb-4 space-y-3" aria-busy="true" aria-label="Loading schedule">
        <Skeleton className="h-5 w-48" />
        <Skeleton className="h-4 w-full max-w-xl" />
        <Skeleton className="h-4 w-2/3 max-w-md" />
      </section>
    );
  }
  if (view.error || !view.data || !form) {
    return (
      <section className="card mb-4">
        <ErrorNote error={view.error} />
      </section>
    );
  }

  const v = view.data;
  // "Next run": THE same rule as the NEXT RUN stats card (scheduleNextRun), from the SAVED schedule.
  const savedNext = saved ? nextRunPhrase(scheduleNextRun(saved, v.runs, now), saved.timezone, now) : null;
  // While editing: what it will be right after Save & Start (saved now, switched on), so a fixed schedule whose run
  // could not start earlier today shows that it runs again now.
  const formNextState = scheduleNextRun({ ...form, enabled: true, savedAt: now.toISOString() }, v.runs, now);
  const formNextRaw = nextRunPhrase(formNextState, form.timezone, now);
  const formNext = formNextState.state === "never" ? null : formNextRaw;
  const formNextLabel = !saved ? "Next run after you save" : formNextRaw !== savedNext || !saved.enabled ? "After Save & Start" : undefined;
  const set = (patch: Partial<SendScheduleInput>) => setForm({ ...form, ...patch });
  const showForm = editing || !saved;
  const tz = saved?.timezone ?? form.timezone;
  const tzOptions = [...new Set([SEND_SCHEDULE_DEFAULT_TIMEZONE, "UTC", v.defaultTimezone, form.timezone])];
  const optionName = (id: string | null) => options.find((o) => o.id === id)?.name;
  const listName = lists.find((l) => l.id === saved?.listId)?.name;
  const running = v.runs.find((r) => r.status === "running");
  const lastRun = v.runs.find((r) => r.status !== "running" && r.status !== "skipped_overlap");
  // The end date has passed (marked by the scheduler, or about to be): Completed, not Paused.
  const completed = saved != null && !running && scheduleIsOver(saved, now);
  const state: "active" | "paused" | "running" | "completed" = running ? "running" : completed ? "completed" : saved?.enabled ? "active" : "paused";
  // The form's select uses "" for "nothing picked" and "__default" for the English default agent (null).
  const selectValue = form.templateId === null ? "__default" : form.templateId;

  // Inline checks; Save & Start stays disabled until they pass.
  const templateError = form.templateId === "" ? words.pick : null;
  const daysError =
    form.frequency === "weekly" && form.daysOfWeek.length === 0
      ? "Pick at least one day."
      : form.frequency === "weekly" && form.daysOfWeek.length > SEND_SCHEDULE_MAX_WEEKLY_DAYS
        ? `Pick at most ${SEND_SCHEDULE_MAX_WEEKLY_DAYS} days.`
        : null;
  // Start / end date, in the form's time zone: start today or later, end required and not before the start.
  const formDay = todayIn(form.timezone, now);
  const dateErrors = scheduleDateErrors(form, formDay);
  const timeError = form.windowStart === form.windowEnd ? "The end time must differ from the start time." : null;
  const limit = form.contactsPerRun ?? 0;
  const outOfRange = (n: number) => !Number.isInteger(n) || n < SEND_SCHEDULE_LIMIT_MIN || n > SEND_SCHEDULE_LIMIT_MAX;
  // WhatsApp: required. Calls / email: empty = no limit, otherwise the same 1–500.
  const limitError =
    (wa && outOfRange(limit)) || ((isCalls || isEmail) && form.contactsPerRun != null && outOfRange(form.contactsPerRun))
      ? isCalls || isEmail
        ? `A whole number from ${SEND_SCHEDULE_LIMIT_MIN} to ${SEND_SCHEDULE_LIMIT_MAX}, or leave empty.`
        : `Between ${SEND_SCHEDULE_LIMIT_MIN} and ${SEND_SCHEDULE_LIMIT_MAX}.`
      : null;
  const overnight = hhmmToMinutes(form.windowEnd) < hhmmToMinutes(form.windowStart);
  // Calls: the gap is never empty and never below what the call service accepts (else every run "Not started").
  const minGap = v.minGapSeconds ?? SEND_SCHEDULE_CALL_GAP_MIN;
  const callGapValue = form.gapSeconds ?? Number.NaN;
  const callGapError = !isCalls
    ? null
    : !Number.isFinite(callGapValue)
      ? `Minimum ${minGap} seconds`
      : !Number.isInteger(callGapValue)
        ? "Whole seconds only."
        : callGapValue < minGap
          ? `Minimum ${minGap} seconds`
          : callGapValue > SEND_SCHEDULE_CALL_GAP_MAX
            ? `Maximum ${SEND_SCHEDULE_CALL_GAP_MAX} seconds`
            : null;
  // The saved schedule's gap (before the 10 s floor existed it could be lower: every run then fails to start).
  const savedGapTooLow = isCalls && saved != null && (saved.gapSeconds ?? SEND_SCHEDULE_CALL_GAP_DEFAULT) < minGap;
  const gMin = form.gapMinSeconds ?? 0;
  const gMax = form.gapMaxSeconds ?? 0;
  const gapError = !wa
    ? null
    : !Number.isInteger(gMin) || !Number.isInteger(gMax) || gMin < SEND_SCHEDULE_GAP_FLOOR || gMax > SEND_SCHEDULE_GAP_CEILING
      ? `Whole seconds, ${SEND_SCHEDULE_GAP_FLOOR}–${SEND_SCHEDULE_GAP_CEILING}.`
      : gMin > gMax
        ? "The maximum must be at least the minimum."
        : null;
  // Email: "Daily limit (optional)" 1–2,000 whole numbers or empty (never 0); a window past midnight needs a tick.
  const dailyError =
    isEmail &&
    form.dailyLimit != null &&
    (!Number.isInteger(form.dailyLimit) || form.dailyLimit < SEND_SCHEDULE_DAILY_LIMIT_MIN || form.dailyLimit > SEND_SCHEDULE_DAILY_LIMIT_MAX)
      ? `A whole number from ${SEND_SCHEDULE_DAILY_LIMIT_MIN} to ${SEND_SCHEDULE_DAILY_LIMIT_MAX.toLocaleString()}, or leave empty.`
      : null;
  const validDaily = isEmail && !dailyError && form.dailyLimit != null ? form.dailyLimit : null;
  const windowLen = formatWindowLength(windowLengthMinutes(form.windowStart, form.windowEnd));
  const needsOvernightConfirm = isEmail && windowCrossesMidnight(form.windowStart, form.windowEnd);
  const overnightError = needsOvernightConfirm && !form.overnightConfirmed;
  const blocked = !!(
    templateError ||
    daysError ||
    dateErrors.startDate ||
    dateErrors.endDate ||
    timeError ||
    limitError ||
    gapError ||
    callGapError ||
    dailyError ||
    overnightError
  );
  // Email: today's allowance with the form's settings (a fresh warm-up starts at 25), for "Today: 0 of 50 sent".
  const formToday =
    validDaily == null
      ? null
      : {
          limit: form.autoIncrease
            ? saved?.autoIncrease && v.daily?.limit != null
              ? Math.min(v.daily.limit, validDaily)
              : warmupStart(validDaily)
            : validDaily,
          sent: v.daily?.sentToday ?? 0,
        };
  const savedToday = v.daily?.limit != null ? { limit: v.daily.limit, sent: v.daily.sentToday } : null;
  // "Window fits about 90 emails at ~40 s each."
  const emailCap =
    isEmail && v.emailGap && !timeError
      ? emailWindowCapacity(v.emailGap.minSeconds, v.emailGap.maxSeconds, windowLengthMinutes(form.windowStart, form.windowEnd), validDaily)
      : null;
  const counts = listCounts.data ?? null;
  const formListName = isEmail ? (lists.find((l) => l.id === form.listId)?.name ?? null) : null;
  const fit = wa && !limitError && !gapError ? windowFit(limit, gMin, gMax, windowLengthMinutes(form.windowStart, form.windowEnd)) : null;
  const avgCall = v.avgCallSeconds ?? SEND_SCHEDULE_FALLBACK_CALL_SECONDS;
  const formWaiting = (isCalls || isEmail) && choice !== "" ? (pendingChoice.data?.pending ?? null) : null;
  // How it's counted: the calls this run makes × (average call + gap), against the window.
  const callEstimate =
    isCalls && formWaiting != null && formWaiting > 0 && !limitError && !timeError && !callGapError
      ? callPlan(form, formWaiting, v.avgCallSeconds, v.maxItemsPerRun)
      : null;

  return (
    <section className="card mb-4 space-y-4">
      {/* Header: title, status pill, Pause / Resume + Edit. */}
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 space-y-1">
          <h2 className="flex flex-wrap items-center gap-2 font-semibold text-ink">
            <CalendarClock size={18} aria-hidden /> Scheduled {isCalls ? "calls" : "sending"}
            {saved && <StatusPill state={state} />}
          </h2>
          {saved && !showForm ? (
            <p className="text-sm text-slate-550">
              “{optionName(saved.templateId) ?? words.what}” ·{" "}
              {summarySentence(channel, summaryOfSaved(channel, saved), {
                waiting: isCalls || isEmail ? v.pendingNow : null,
                listName: isEmail && !v.listMissing ? (listName ?? null) : null,
                emailGap: v.emailGap,
                today: savedToday,
                avgCallSeconds: v.avgCallSeconds,
                maxItemsPerRun: v.maxItemsPerRun,
                next: saved.enabled && !completed ? savedNext : null,
              })}
              {saved.removeAfterSend
                ? isCalls
                  ? " Customers leave the list after Interested / Not interested."
                  : " Contacts leave the list after a successful send."
                : ""}
              {completed
                ? ` Completed: the end date${saved.endDate ? ` (${formatDateKey(saved.endDate)})` : ""} has passed, so nothing more is sent. Click Edit schedule, pick new dates, then Save & Start to send again.`
                : !saved.enabled
                  ? " Paused: no run starts until you resume."
                  : ""}
            </p>
          ) : !saved ? (
            <p className="text-sm text-slate-550">
              Send automatically inside a time window. New {channel === "email" ? "contacts imported into the list" : isCalls ? "customers" : "contacts"} are
              picked up by the next run.
            </p>
          ) : null}
        </div>
        {saved && !showForm && (
          <div className="flex flex-wrap items-center gap-2">
            {!completed && <PauseResume saved={saved} pending={toggle.isPending} onToggle={(on) => toggle.mutate(on)} />}
            <button type="button" className="btn-ghost" onClick={() => setEditing(true)}>
              Edit schedule
            </button>
          </div>
        )}
      </div>
      {toggle.error && <ErrorNote error={toggle.error} />}
      {isEmail && v.listMissing && (
        <p className="rounded-lg border border-warn/40 bg-warn/10 px-3 py-2 text-sm text-ink" role="alert">
          The saved list was deleted, so this schedule now sends to <span className="font-semibold">all active contacts</span>. To send to a
          list again, click Edit schedule, pick one under “List (optional)”, then Save &amp; Start.
        </p>
      )}
      {savedGapTooLow && !showForm && (
        <p className="rounded-lg border border-crit/30 bg-crit/5 px-3 py-2 text-sm text-crit" role="alert">
          Gap between calls is {saved?.gapSeconds} s, below the {minGap} s minimum, so runs can't start. How to fix: click Edit
          schedule, set the gap to {minGap} seconds or more, then Save &amp; Start.
        </p>
      )}

      {/* Running now: progress, or the last run's one-line result. */}
      {running ? (
        <div className="space-y-2 rounded-lg border border-accent/30 bg-accent-soft/40 p-3">
          {running.progress ? (
            <ProgressBar
              done={running.progress.sent + running.progress.failed}
              total={running.progress.toSend}
              label={`${running.progress.sent} / ${running.progress.toSend} sent${running.progress.failed ? ` · ${running.progress.failed} failed` : ""}${
                running.runLimit ? ` (limit ${running.runLimit})` : ""
              }`}
            />
          ) : null}
          <p className="text-sm text-ink">
            Running since {clock(running.startedAt, tz)}, stops by {clock(running.windowEndAt, tz)} at the latest ·{" "}
            <Link className="font-medium text-accent-ink underline" to={words.page}>
              {isCalls ? "see the call run" : "see Send Queue"}
            </Link>
          </p>
        </div>
      ) : lastRun ? (
        <RunLine run={lastRun} text={lastRunLine(lastRun, tz, isCalls, isEmail)} />
      ) : null}

      {showForm && (
        <form
          className="space-y-4"
          onSubmit={(e) => {
            e.preventDefault();
            if (!blocked) save.mutate(form);
          }}
        >
          <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
            <Field
              label="Frequency"
              htmlFor={`sched-frequency-${channel}`}
              hint={form.frequency === "monthly" ? "Monthly is no longer offered. This schedule keeps running as saved; pick Daily or Weekly to change it." : undefined}
            >
              <select
                id={`sched-frequency-${channel}`}
                className="input"
                value={form.frequency}
                onChange={(e) => set({ frequency: e.target.value as SendScheduleFrequency })}
              >
                <option value="daily">Daily</option>
                <option value="weekly">Weekly</option>
                {/* Only a schedule already saved as Monthly shows it (read-only: it can't be picked again). */}
                {form.frequency === "monthly" && (
                  <option value="monthly" disabled>
                    Monthly (saved schedule)
                  </option>
                )}
              </select>
            </Field>

            <Field label="Start date" htmlFor={`sched-start-date-${channel}`} error={dateErrors.startDate}>
              <input
                id={`sched-start-date-${channel}`}
                className="input"
                type="date"
                required
                min={formDay}
                aria-invalid={dateErrors.startDate ? true : undefined}
                value={form.startDate ?? ""}
                onChange={(e) => set({ startDate: e.target.value || null })}
              />
            </Field>

            <Field
              label="End date"
              htmlFor={`sched-end-date-${channel}`}
              error={dateErrors.endDate}
              hint={`Both days included, ${timezoneLabel(form.timezone)}. The schedule stops by itself after this day.`}
            >
              <input
                id={`sched-end-date-${channel}`}
                className="input"
                type="date"
                required
                min={form.startDate && form.startDate > formDay ? form.startDate : formDay}
                aria-invalid={dateErrors.endDate ? true : undefined}
                value={form.endDate ?? ""}
                onChange={(e) => set({ endDate: e.target.value || null })}
              />
            </Field>

            {form.frequency === "monthly" && (
              <Field
                label="Day of the month"
                htmlFor={`sched-dom-${channel}`}
                hint={(form.dayOfMonth ?? 1) > 28 ? "Months without that day are skipped." : "Kept as saved."}
              >
                <input id={`sched-dom-${channel}`} className="input" readOnly value={form.dayOfMonth ?? 1} />
              </Field>
            )}

            {form.frequency === "weekly" && (
              <div className="sm:col-span-2 lg:col-span-4">
                <Field label={`Days of the week (1 or ${SEND_SCHEDULE_MAX_WEEKLY_DAYS})`} error={daysError}>
                  <div className="flex flex-wrap gap-2 pt-1" role="group" aria-label="Days of the week">
                    {WEEKDAYS.map((d) => {
                      const on = form.daysOfWeek.includes(d.value);
                      // At most 2: once two are picked, the others are off until one is unpicked.
                      const full = !on && form.daysOfWeek.length >= SEND_SCHEDULE_MAX_WEEKLY_DAYS;
                      return (
                        <Chip
                          key={d.value}
                          on={on}
                          disabled={full}
                          title={full ? `Up to ${SEND_SCHEDULE_MAX_WEEKLY_DAYS} days: unpick one first` : d.label}
                          onClick={() => set({ daysOfWeek: on ? form.daysOfWeek.filter((x) => x !== d.value) : [...form.daysOfWeek, d.value] })}
                        >
                          {d.short}
                        </Chip>
                      );
                    })}
                  </div>
                </Field>
              </div>
            )}
          </div>

          <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
            <Field label="Start time" htmlFor={`sched-start-${channel}`}>
              <TimePicker12
                id={`sched-start-${channel}`}
                label="Start time"
                value={form.windowStart}
                onChange={(t) => set({ windowStart: t, ...(isEmail ? { overnightConfirmed: false } : {}) })}
              />
            </Field>
            <Field label="End time (hard stop)" htmlFor={`sched-end-${channel}`} error={timeError}>
              <TimePicker12
                id={`sched-end-${channel}`}
                label="End time"
                value={form.windowEnd}
                onChange={(t) => set({ windowEnd: t, ...(isEmail ? { overnightConfirmed: false } : {}) })}
                suffix={overnight && (!isEmail || form.overnightConfirmed) ? "(next day)" : null}
                invalid={!!timeError}
              />
            </Field>
            <Field label="Time zone" htmlFor={`sched-tz-${channel}`}>
              <select id={`sched-tz-${channel}`} className="input" value={form.timezone} onChange={(e) => set({ timezone: e.target.value })}>
                {tzOptions.map((z) => (
                  <option key={z} value={z}>
                    {z === "Asia/Kolkata" ? "India (IST)" : `${z} (${timezoneLabel(z)})`}
                  </option>
                ))}
              </select>
            </Field>
            {isEmail && !timeError && (
              <div className="self-end pb-2 text-sm text-slate-550" data-testid="window-length">
                Window length: <span className="font-semibold text-ink">{windowLen}</span>
              </div>
            )}
          </div>
          {needsOvernightConfirm && (
            <div className="rounded-lg border border-warn/50 bg-warn/10 px-3 py-2 text-sm" role="alert">
              <p className="font-medium text-ink">This window crosses midnight and lasts {windowLen}. Is this correct?</p>
              <label className="mt-1 inline-flex items-center gap-2 text-ink">
                <input
                  type="checkbox"
                  checked={form.overnightConfirmed}
                  onChange={(e) => set({ overnightConfirmed: e.target.checked })}
                  aria-describedby={`sched-overnight-${channel}`}
                />
                Yes, it ends the next day
              </label>
              <p id={`sched-overnight-${channel}`} className="text-xs text-slate-550">
                Save &amp; Start stays off until you tick this or change the times.
              </p>
            </div>
          )}

          <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
            <div className="sm:col-span-1 lg:col-span-2">
              <Field label={words.field} htmlFor={`sched-what-${channel}`} error={templateError}>
                <select
                  id={`sched-what-${channel}`}
                  className="input"
                  required
                  aria-invalid={!!templateError}
                  value={selectValue}
                  onChange={(e) => set({ templateId: e.target.value === "__default" ? null : e.target.value })}
                >
                  <option value="">Select…</option>
                  {options.map((o) => (
                    <option key={o.id ?? "__default"} value={o.id ?? "__default"}>
                      {o.name}
                    </option>
                  ))}
                </select>
              </Field>
            </div>

            {wa && (
              <div className="sm:col-span-1 lg:col-span-2">
                <Field label="Contacts per run" htmlFor={`sched-limit-${channel}`} error={limitError}>
                  <div className="flex flex-wrap items-center gap-2">
                    <input
                      id={`sched-limit-${channel}`}
                      className="input w-24"
                      type="number"
                      inputMode="numeric"
                      min={SEND_SCHEDULE_LIMIT_MIN}
                      max={SEND_SCHEDULE_LIMIT_MAX}
                      value={Number.isNaN(limit) ? "" : limit}
                      onChange={(e) => set({ contactsPerRun: e.target.value === "" ? Number.NaN : Number(e.target.value) })}
                    />
                    {SEND_SCHEDULE_LIMIT_CHIPS.map((n) => (
                      <Chip key={n} on={limit === n} onClick={() => set({ contactsPerRun: n })}>
                        {n}
                      </Chip>
                    ))}
                  </div>
                </Field>
              </div>
            )}

            {isEmail && (
              <div className="sm:col-span-1 lg:col-span-2">
                <Field
                  label="List (optional)"
                  htmlFor={`sched-list-${channel}`}
                  hint={
                    form.templateId
                      ? "Counts: active contacts that haven't had this template yet."
                      : "Counts: active contacts. Pick a template to see who is still pending."
                  }
                >
                  <select id={`sched-list-${channel}`} className="input" value={form.listId ?? ""} onChange={(e) => set({ listId: e.target.value || null })}>
                    <option value="">All active contacts{counts ? ` (${counts.all.toLocaleString()})` : ""}</option>
                    {lists.map((l) => {
                      const n = counts ? (counts.lists[l.id] ?? 0) : null;
                      return (
                        // A list with nobody to send to is greyed out (kept selectable only if it is the current choice).
                        <option key={l.id} value={l.id} disabled={n === 0 && form.listId !== l.id}>
                          {l.name}
                          {n == null ? "" : ` (${n.toLocaleString()})`}
                        </option>
                      );
                    })}
                  </select>
                </Field>
              </div>
            )}

            {isCalls && (
              <Field label="Gap between calls (seconds)" htmlFor={`sched-gap-${channel}`} error={callGapError} hint={callGapError ? null : `${minGap}–${SEND_SCHEDULE_CALL_GAP_MAX} s, after each call ends`}>
                <input
                  id={`sched-gap-${channel}`}
                  className="input"
                  type="number"
                  inputMode="numeric"
                  min={minGap}
                  max={SEND_SCHEDULE_CALL_GAP_MAX}
                  required
                  aria-invalid={callGapError ? true : undefined}
                  value={Number.isFinite(callGapValue) ? callGapValue : ""}
                  onChange={(e) => set({ gapSeconds: e.target.value.trim() === "" ? Number.NaN : Number(e.target.value) })}
                />
              </Field>
            )}

            {isCalls && (
              <Field
                label="Calls per run (optional)"
                htmlFor={`sched-calls-${channel}`}
                error={limitError}
                hint="Leave empty to call until the end time."
              >
                <input
                  id={`sched-calls-${channel}`}
                  className="input"
                  type="number"
                  inputMode="numeric"
                  min={SEND_SCHEDULE_LIMIT_MIN}
                  max={SEND_SCHEDULE_LIMIT_MAX}
                  step={1}
                  aria-invalid={limitError ? true : undefined}
                  value={form.contactsPerRun == null || Number.isNaN(form.contactsPerRun) ? "" : form.contactsPerRun}
                  // A cleared box is null (no limit), never 0. Something the browser can't read (e.g. "1e") is NaN → error.
                  onChange={(e) =>
                    set({ contactsPerRun: e.target.value.trim() === "" ? (e.target.validity.badInput ? Number.NaN : null) : Number(e.target.value) })
                  }
                />
              </Field>
            )}
          </div>

          {isEmail && (
            <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
              <div className="sm:col-span-2">
                <Field
                  label="Daily limit (optional)"
                  htmlFor={`sched-daily-${channel}`}
                  error={dailyError}
                  hint={dailyError ? null : `Most emails this schedule sends per day (${timezoneLabel(form.timezone)} day, from 12:00 AM). Empty = no limit.`}
                >
                  <div className="flex flex-wrap items-center gap-2">
                    <input
                      id={`sched-daily-${channel}`}
                      className="input w-28"
                      type="number"
                      inputMode="numeric"
                      min={SEND_SCHEDULE_DAILY_LIMIT_MIN}
                      max={SEND_SCHEDULE_DAILY_LIMIT_MAX}
                      step={1}
                      placeholder="No limit"
                      aria-invalid={dailyError ? true : undefined}
                      value={form.dailyLimit == null || Number.isNaN(form.dailyLimit) ? "" : form.dailyLimit}
                      // A cleared box is null (no limit), never 0.
                      onChange={(e) => {
                        const raw = e.target.value.trim();
                        const next = raw === "" ? (e.target.validity.badInput ? Number.NaN : null) : Number(raw);
                        set({ dailyLimit: next, ...(next == null ? { autoIncrease: false } : {}) });
                      }}
                    />
                    {SEND_SCHEDULE_DAILY_LIMIT_CHIPS.map((n) => (
                      <Chip key={n} on={form.dailyLimit === n} onClick={() => set({ dailyLimit: n })}>
                        {n}
                      </Chip>
                    ))}
                    <Chip on={form.dailyLimit == null} onClick={() => set({ dailyLimit: null, autoIncrease: false })}>
                      No limit
                    </Chip>
                  </div>
                </Field>
                <div className="mt-2 space-y-1 rounded-lg bg-surface-muted/60 px-3 py-2 text-xs text-slate-550">
                  <p>New sender? Start with 25–50 per day and raise slowly.</p>
                  <label className="inline-flex items-center gap-2 text-sm text-ink">
                    <input
                      type="checkbox"
                      checked={form.autoIncrease && validDaily != null}
                      disabled={validDaily == null}
                      onChange={(e) => set({ autoIncrease: e.target.checked })}
                    />
                    Auto increase
                  </label>
                  <p>
                    {validDaily == null
                      ? "Set a daily limit first."
                      : `Starts at ${warmupStart(validDaily)} a day, +10% each day the schedule sends, up to ${validDaily}.`}
                    {form.autoIncrease && validDaily != null && formToday ? ` Today: ${formToday.limit}.` : ""}
                  </p>
                </div>
              </div>
              <div className="sm:col-span-2">
                <Field
                  label="Emails per run (optional)"
                  htmlFor={`sched-perrun-${channel}`}
                  error={limitError}
                  hint="Leave empty to send until the end time."
                >
                  <input
                    id={`sched-perrun-${channel}`}
                    className="input w-28"
                    type="number"
                    inputMode="numeric"
                    min={SEND_SCHEDULE_LIMIT_MIN}
                    max={SEND_SCHEDULE_LIMIT_MAX}
                    step={1}
                    aria-invalid={limitError ? true : undefined}
                    value={form.contactsPerRun == null || Number.isNaN(form.contactsPerRun) ? "" : form.contactsPerRun}
                    onChange={(e) =>
                      set({ contactsPerRun: e.target.value.trim() === "" ? (e.target.validity.badInput ? Number.NaN : null) : Number(e.target.value) })
                    }
                  />
                </Field>
              </div>
            </div>
          )}

          {wa && (
            <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
              <div className="sm:col-span-2">
                <Field label="Random gap between messages (seconds)" error={gapError}>
                  <div className="flex items-center gap-2">
                    <input
                      aria-label="Minimum gap in seconds"
                      className="input w-24"
                      type="number"
                      inputMode="numeric"
                      min={SEND_SCHEDULE_GAP_FLOOR}
                      max={SEND_SCHEDULE_GAP_CEILING}
                      value={Number.isNaN(gMin) ? "" : gMin}
                      onChange={(e) => set({ gapMinSeconds: e.target.value === "" ? Number.NaN : Number(e.target.value) })}
                    />
                    <span className="text-sm text-slate-550">to</span>
                    <input
                      aria-label="Maximum gap in seconds"
                      className="input w-24"
                      type="number"
                      inputMode="numeric"
                      min={SEND_SCHEDULE_GAP_FLOOR}
                      max={SEND_SCHEDULE_GAP_CEILING}
                      value={Number.isNaN(gMax) ? "" : gMax}
                      onChange={(e) => set({ gapMaxSeconds: e.target.value === "" ? Number.NaN : Number(e.target.value) })}
                    />
                    <span className="text-sm text-slate-550">s</span>
                  </div>
                </Field>
              </div>
            </div>
          )}

          {/* Live summary: what will happen with the settings as they are now. */}
          <div className="space-y-2 rounded-lg border border-accent/25 bg-accent-soft/40 p-3 text-sm" aria-live="polite">
            <p className="text-ink">
              {summarySentence(channel, form, {
                waiting: formWaiting,
                avgCallSeconds: v.avgCallSeconds,
                maxItemsPerRun: v.maxItemsPerRun,
                next: formNext,
                nextLabel: formNextLabel,
                listName: formListName,
                emailGap: v.emailGap,
                today: formToday,
              })}
            </p>
            {emailCap && (
              <p className={emailCap.windowIsTheLimit ? "font-medium text-warn" : "text-xs text-slate-550"}>
                Window fits about {emailCap.fits.toLocaleString()} emails at ~{emailCap.avgSeconds} s each.
                {emailCap.windowIsTheLimit
                  ? formToday && formToday.limit < (validDaily ?? 0) && formToday.limit <= emailCap.fits
                    ? ` Your daily limit (${validDaily}) is higher than that, so once the warm-up passes ${emailCap.fits} a day, the window is the real limit.`
                    : ` Your daily limit (${validDaily}) is higher than that, so the window is the real limit.`
                  : validDaily != null
                    ? ` The daily limit (${validDaily}) stops it first.`
                    : ""}
              </p>
            )}
            {fit && (
              <p className={fit.fits ? "text-ok" : "text-warn"}>
                {limit} contacts at ~{fit.avgSeconds} s each needs ~{fit.needMinutes} min,{" "}
                {fit.fits
                  ? `fits in your ${fit.windowMinutes} min window.`
                  : `more than your ${fit.windowMinutes} min window: about ${fit.fitCount} will be sent, the rest wait for the next run.`}
              </p>
            )}
            {callEstimate && (
              <p className={callEstimate.fits ? "text-xs text-slate-550" : "font-medium text-warn"} role={callEstimate.fits ? undefined : "alert"}>
                How it's counted: {callEstimate.calls} {callEstimate.calls === 1 ? "call" : "calls"} × (about {formatDurationShort(avgCall)} per call +{" "}
                {callGapValue} s gap) ≈ {formatMinutesRange(callEstimate.minMinutes, callEstimate.maxMinutes).replace(/^about /, "")}, against a{" "}
                {callEstimate.windowMinutes} min window{callEstimate.fits ? "." : ", so it won't all fit: widen the window or lower the gap."}
                {v.avgCallSeconds == null ? " No calls in this language yet, so 2 min per call is assumed." : " Call length = average of this language's recent calls."}
                {callEstimate.serverCapped ? ` This server takes at most ${v.maxItemsPerRun} calls per run (AI_CALLS_MAX_PER_RUN).` : ""}
              </p>
            )}
            {isCalls && (
              <p className="text-xs text-slate-550">
                Nobody is picked by hand: every run takes all {words.who} still “Not called” with this flow, oldest added first, and
                contacts imported later are picked up by the next run. The row checkboxes below are only for Edit / Delete / Call
                selected; they don't change the schedule.
              </p>
            )}
            <p className="text-xs text-slate-550">
              Before each {words.unit} the clock is checked: at the end time it stops{isCalls ? " (a call already connected finishes)" : ""}
              {wa ? ", and it also stops once the contacts-per-run limit is reached, whichever comes first" : ""}
              {isCalls && form.contactsPerRun != null ? ", and it also stops once the calls-per-run limit is reached, whichever comes first" : ""}
              {isEmail ? ", at the daily limit and at the emails-per-run limit, whichever comes first" : ""}. The rest
              wait for the next run.
            </p>
          </div>

          <div className="rounded-lg border border-line px-3 py-2">
            <label className="inline-flex items-center gap-2 text-sm font-medium text-ink">
              <input
                type="checkbox"
                role="switch"
                aria-checked={form.removeAfterSend}
                checked={form.removeAfterSend}
                onChange={(e) => set({ removeAfterSend: e.target.checked })}
              />
              {removeAfterSendLabel(isCalls)}
            </label>
            <p className="mt-1 text-xs text-slate-550">
              {isCalls
                ? "Off: nobody leaves the list. On: a customer whose call ends Interested or Not interested moves to “Call completed”. Not answered, busy, call back later and failed stay, so the next run retries them."
                : `Off: nobody leaves the list. On: a contact whose ${words.unit} was sent successfully moves to “Restore”. A failed or bounced send stays in the list.`}{" "}
              {words.who[0]!.toUpperCase() + words.who.slice(1)} in {isCalls ? "Call completed" : "Restore"} are never sent the same {isCalls ? "flow" : "template"} again, and you can restore them from the
              “{isCalls ? "Call completed" : "Restore"}” filter.
            </p>
          </div>

          {save.error && <ErrorNote error={save.error} />}
          <div className="flex flex-wrap items-center gap-2">
            <button type="submit" className="btn-primary" disabled={save.isPending || blocked} title={blocked ? "Fill in the fields marked in red first" : undefined}>
              {save.isPending ? "Saving…" : "Save & Start"}
            </button>
            {saved && !completed && <PauseResume saved={saved} pending={toggle.isPending} onToggle={(on) => toggle.mutate(on)} />}
            {saved && (
              <button
                type="button"
                className="btn-ghost"
                onClick={() => {
                  setEditing(false);
                  setForm(formFromSaved(channel, saved, v.listMissing === true));
                }}
              >
                Cancel
              </button>
            )}
          </div>
        </form>
      )}

      {v.runs.length > 0 && (
        <details className="group">
          <summary className="cursor-pointer select-none text-sm font-semibold text-ink">Run history ({v.runs.length})</summary>
          <div className="mt-2">
            <Table head={["Started", "Ended", "Status", isCalls ? "Answered" : "Sent", isCalls ? "Not reached" : "Failed", "Skipped", "Pending left", "Stop reason"]}>
              {v.runs.map((r) => {
                const s = RUN_STATUS[r.status] ?? { label: r.status, tone: "neutral" as BadgeTone };
                const why = explainRunNote(r.status, r.note);
                const never = runNeverStarted(r.status, r.note);
                return (
                  <tr key={r.id} title={r.note ?? undefined}>
                    <td className="px-4 py-3">{when(r.startedAt)}</td>
                    <td className="px-4 py-3">{when(r.endedAt)}</td>
                    <td className="px-4 py-3">
                      <Badge tone={s.tone}>{s.label}</Badge>
                      {r.status === "running" ? null : why ? (
                        <div className="mt-1 max-w-[22rem] space-y-0.5 text-xs">
                          <div className="text-ink">{why.reason}</div>
                          <div className="text-slate-550">
                            <span className="font-semibold">How to fix:</span> {why.fix}
                          </div>
                        </div>
                      ) : (
                        r.note && r.status !== "done" && r.status !== "stopped_limit" && <div className="mt-1 max-w-[18rem] text-xs text-slate-550">{r.note}</div>
                      )}
                    </td>
                    {never ? (
                      <td className="px-4 py-3 text-slate-550" colSpan={4}>
                        0 attempted · contacts stay pending
                      </td>
                    ) : (
                      <>
                        <td className="px-4 py-3">{r.status === "running" && r.progress ? r.progress.sent : r.sent}</td>
                        <td className="px-4 py-3">{r.status === "running" && r.progress ? r.progress.failed : r.failed}</td>
                        <td className="px-4 py-3">{r.skipped}</td>
                        <td className="px-4 py-3">{r.status === "running" ? "—" : r.pendingLeft}</td>
                      </>
                    )}
                    <td className="px-4 py-3">{stopReasonText(r, isCalls, isEmail) ?? "—"}</td>
                  </tr>
                );
              })}
            </Table>
          </div>
        </details>
      )}
    </section>
  );
}

function PauseResume({ saved, pending, onToggle }: { saved: SendScheduleConfig; pending: boolean; onToggle: (on: boolean) => void }) {
  return saved.enabled ? (
    <button
      type="button"
      className="btn-ghost inline-flex items-center gap-1.5"
      disabled={pending}
      title="No new run starts, and a run in progress stops before its next message"
      onClick={() => onToggle(false)}
    >
      <Pause size={16} aria-hidden /> Pause
    </button>
  ) : (
    <button type="button" className="btn-ghost inline-flex items-center gap-1.5" disabled={pending} title="Start running on schedule again" onClick={() => onToggle(true)}>
      <Play size={16} aria-hidden /> Resume
    </button>
  );
}

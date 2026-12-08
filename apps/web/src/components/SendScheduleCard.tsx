import { useEffect, useState, type ReactNode } from "react";
import { Link } from "react-router-dom";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { CalendarClock, Pause, Play } from "lucide-react";
import {
  AI_CALL_LANGUAGE_NAMES,
  callLanguageOfChannel,
  callWindowFit,
  formatDurationShort,
  formatNextRun,
  hhmmToMinutes,
  frequencyPhrase,
  upcomingScheduleWindow,
  SEND_SCHEDULE_DEFAULT_CALLS_PER_RUN,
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
  timezoneLabel,
  windowFit,
  windowLengthMinutes,
  windowPhrase,
  WEEKDAYS,
  type SendScheduleChannel,
  type SendScheduleConfig,
  type SendScheduleFlags,
  type SendScheduleFrequency,
  type SendScheduleInput,
  type SendScheduleRunView,
  type SendScheduleStats,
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
  defaultTimezone: string;
}

const RUN_STATUS: Record<string, { label: string; tone: BadgeTone }> = {
  running: { label: "Running", tone: "accent" },
  done: { label: "Done", tone: "ok" },
  stopped_limit: { label: "Stopped: limit reached", tone: "ok" },
  stopped_window: { label: "Stopped: window ended", tone: "warn" },
  stopped_disabled: { label: "Stopped: paused", tone: "warn" },
  stopped_daily_cap: { label: "Stopped: daily cap", tone: "warn" },
  cancelled: { label: "Cancelled", tone: "warn" },
  nothing_to_do: { label: "Nothing new", tone: "neutral" },
  not_started: { label: "Not started", tone: "warn" },
  skipped_overlap: { label: "Not started", tone: "neutral" },
  failed: { label: "Failed", tone: "crit" },
};

/** stopReason → "stopped by: …" words. */
const STOP_REASON: Record<string, string> = {
  limit: "limit",
  deadline: "end time",
  completed: "all sent",
  paused: "paused",
  cancelled: "cancelled",
  daily_cap: "daily cap",
  failed: "error",
  nothing_to_do: "nothing new",
  not_started: "not started",
  overlap: "previous run still going",
};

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

function emptyForm(channel: SendScheduleChannel): SendScheduleInput {
  const wa = isWhatsApp(channel);
  const calls = channel.startsWith("calls-");
  return {
    frequency: "daily",
    daysOfWeek: [1, 2, 3, 4, 5],
    dayOfMonth: 1,
    windowStart: SEND_SCHEDULE_DEFAULT_START,
    windowEnd: SEND_SCHEDULE_DEFAULT_END,
    timezone: SEND_SCHEDULE_DEFAULT_TIMEZONE,
    templateId: "",
    listId: null,
    gapSeconds: channel.startsWith("calls-") ? 30 : null,
    // WhatsApp "Contacts per run" 50; calls "Calls per run" 20 for a fresh schedule (empty = no limit); email: none.
    contactsPerRun: wa ? SEND_SCHEDULE_DEFAULT_LIMIT : calls ? SEND_SCHEDULE_DEFAULT_CALLS_PER_RUN : null,
    gapMinSeconds: wa ? SEND_SCHEDULE_DEFAULT_GAP_MIN : null,
    gapMaxSeconds: wa ? SEND_SCHEDULE_DEFAULT_GAP_MAX : null,
  };
}

/**
 * The form for a saved schedule. A WhatsApp one saved before the limit existed gets the defaults; a call schedule
 * without "Calls per run" keeps NO limit (empty box), so its behaviour doesn't change.
 */
function formFromSaved(channel: SendScheduleChannel, saved: SendScheduleConfig): SendScheduleInput {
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
    listId: saved.listId,
    gapSeconds: saved.gapSeconds ?? base.gapSeconds,
    contactsPerRun: channel.startsWith("calls-") ? (saved.contactsPerRun ?? null) : (saved.contactsPerRun ?? base.contactsPerRun),
    gapMinSeconds: saved.gapMinSeconds ?? base.gapMinSeconds,
    gapMaxSeconds: saved.gapMaxSeconds ?? base.gapMaxSeconds,
  };
}

/** Per channel: what is sent and to whom, for the words on the card. */
function wording(channel: SendScheduleChannel) {
  const lang = callLanguageOfChannel(channel);
  if (channel === "email") {
    return { what: "template", field: "Email template", pick: "Pick an email template to start.", to: "the list's contacts", unit: "email", page: "/send-queue" };
  }
  if (channel === "whatsapp") {
    return { what: "template", field: "WhatsApp template", pick: "Pick a WhatsApp template to start.", to: "active WhatsApp contacts", unit: "message", page: "/send-queue" };
  }
  return {
    what: "call flow",
    field: "Call flow (AI agent)",
    pick: "Pick a call flow to start.",
    to: `the ${AI_CALL_LANGUAGE_NAMES[lang!]} customers still “Not called”`,
    unit: "call",
    page: lang === "en" ? "/ai-call-customers" : `/${lang}/ai-call-customers`,
  };
}

/**
 * The window the next run happens in. An open window whose run has already happened (it finished, hit its limit, …)
 * doesn't run again, so the next one is the following window.
 */
function upcomingWindow(v: SendScheduleInput, runs: SendScheduleRunView[], now: Date) {
  return upcomingScheduleWindow(v, runs, now); // shared: the stats bar's API uses the same rule
}

/** "Every day, 8:00 AM–9:00 AM IST. Up to 50 contacts, one every 20–60 s. … Next run: Tomorrow 8:00 AM." */
function summarySentence(
  channel: SendScheduleChannel,
  v: SendScheduleInput,
  now: Date,
  opts: { runs?: SendScheduleRunView[]; paused?: boolean } = {},
): string {
  const words = wording(channel);
  const parts = [`${frequencyPhrase(v)}, ${windowPhrase(v)}.`];
  if (isWhatsApp(channel)) {
    parts.push(`Up to ${v.contactsPerRun ?? SEND_SCHEDULE_DEFAULT_LIMIT} contacts, one every ${v.gapMinSeconds ?? "?"}–${v.gapMaxSeconds ?? "?"} s.`);
    parts.push("Contacts that already got this template are skipped.");
  } else if (channel === "email") {
    parts.push("One email at a time to the list's contacts, with the usual random gap.");
    parts.push("Contacts that already got this template are skipped.");
  } else {
    parts.push(
      v.contactsPerRun != null
        ? `Up to ${v.contactsPerRun} ${v.contactsPerRun === 1 ? "call" : "calls"}, one at a time to ${words.to}, ${v.gapSeconds ?? 30} s between calls.`
        : `One call at a time to ${words.to}, ${v.gapSeconds ?? 30} s between calls (no calls-per-run limit).`,
    );
    parts.push("Customers already called with this flow are skipped.");
  }
  const next = opts.paused ? null : upcomingWindow(v, opts.runs ?? [], now);
  if (next) {
    parts.push(
      next.openNow
        ? `Next run: now (the window is open until ${clock(next.end.toISOString(), v.timezone)}).`
        : `Next run: ${formatNextRun(next.start, v.timezone, now)}.`,
    );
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
function StatusPill({ state }: { state: "active" | "paused" | "running" }) {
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

function Chip({ on, onClick, children, title }: { on: boolean; onClick: () => void; children: ReactNode; title?: string }) {
  return (
    <button
      type="button"
      aria-pressed={on}
      title={title}
      onClick={onClick}
      className={`min-w-[2.75rem] rounded-full border px-3 py-1 text-xs font-semibold transition-colors ${
        on ? "border-accent bg-accent text-white" : "border-line bg-surface text-ink hover:bg-surface-muted"
      }`}
    >
      {children}
    </button>
  );
}

/** "Last run: 8:00–8:41 AM · 50 sent, 0 failed · stopped by: limit". */
function lastRunLine(r: SendScheduleRunView, tz: string, isCalls: boolean): string {
  const from = clock(r.startedAt, tz);
  const to = r.endedAt ? clock(r.endedAt, tz) : from;
  const span = to === from ? from : `${from}–${to}`;
  const day = new Date(r.startedAt).toLocaleDateString(undefined, { day: "numeric", month: "short" });
  const counts = isCalls ? `${r.sent} answered, ${r.failed} not reached` : `${r.sent} sent, ${r.failed} failed`;
  const skipped = r.skipped ? `, ${r.skipped} skipped` : "";
  const by = r.stopReason ? ` · stopped by: ${STOP_REASON[r.stopReason] ?? r.stopReason}` : "";
  return `Last run (${day}): ${span} · ${counts}${skipped}${by}`;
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

  // Fill the form once the saved schedule is known.
  useEffect(() => {
    if (!view.data || form) return;
    setForm(saved ? formFromSaved(channel, saved) : emptyForm(channel));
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
  const set = (patch: Partial<SendScheduleInput>) => setForm({ ...form, ...patch });
  const showForm = editing || !saved;
  const tz = saved?.timezone ?? form.timezone;
  const tzOptions = [...new Set([SEND_SCHEDULE_DEFAULT_TIMEZONE, "UTC", v.defaultTimezone, form.timezone])];
  const optionName = (id: string | null) => options.find((o) => o.id === id)?.name;
  const listName = lists.find((l) => l.id === saved?.listId)?.name;
  const running = v.runs.find((r) => r.status === "running");
  const lastRun = v.runs.find((r) => r.status !== "running" && r.status !== "skipped_overlap");
  const state: "active" | "paused" | "running" = running ? "running" : saved?.enabled ? "active" : "paused";
  // The form's select uses "" for "nothing picked" and "__default" for the English default agent (null).
  const selectValue = form.templateId === null ? "__default" : form.templateId;

  // Inline checks; Save & Start stays disabled until they pass.
  const templateError = form.templateId === "" ? words.pick : null;
  const listError = channel === "email" && !form.listId ? "Pick a list to send to." : null;
  const daysError = form.frequency === "weekly" && form.daysOfWeek.length === 0 ? "Pick at least one day." : null;
  const timeError = form.windowStart === form.windowEnd ? "The end time must differ from the start time." : null;
  const limit = form.contactsPerRun ?? 0;
  const outOfRange = (n: number) => !Number.isInteger(n) || n < SEND_SCHEDULE_LIMIT_MIN || n > SEND_SCHEDULE_LIMIT_MAX;
  // WhatsApp: required. Calls: empty = no limit, otherwise the same 1–500.
  const limitError =
    (wa && outOfRange(limit)) || (isCalls && form.contactsPerRun != null && outOfRange(form.contactsPerRun))
      ? `Between ${SEND_SCHEDULE_LIMIT_MIN} and ${SEND_SCHEDULE_LIMIT_MAX}${isCalls ? ", or empty for no limit" : ""}.`
      : null;
  const overnight = hhmmToMinutes(form.windowEnd) < hhmmToMinutes(form.windowStart);
  const gMin = form.gapMinSeconds ?? 0;
  const gMax = form.gapMaxSeconds ?? 0;
  const gapError = !wa
    ? null
    : !Number.isInteger(gMin) || !Number.isInteger(gMax) || gMin < SEND_SCHEDULE_GAP_FLOOR || gMax > SEND_SCHEDULE_GAP_CEILING
      ? `Whole seconds, ${SEND_SCHEDULE_GAP_FLOOR}–${SEND_SCHEDULE_GAP_CEILING}.`
      : gMin > gMax
        ? "The maximum must be at least the minimum."
        : null;
  const blocked = !!(templateError || listError || daysError || timeError || limitError || gapError);
  const fit = wa && !limitError && !gapError ? windowFit(limit, gMin, gMax, windowLengthMinutes(form.windowStart, form.windowEnd)) : null;
  const callGap = form.gapSeconds ?? 30;
  const avgCall = v.avgCallSeconds ?? SEND_SCHEDULE_FALLBACK_CALL_SECONDS;
  const callFit =
    isCalls && form.contactsPerRun != null && !limitError && !timeError && Number.isFinite(callGap)
      ? callWindowFit(form.contactsPerRun, avgCall, callGap, windowLengthMinutes(form.windowStart, form.windowEnd))
      : null;
  const domOptions = [...new Set([...Array.from({ length: 28 }, (_, i) => i + 1), form.dayOfMonth ?? 1])].sort((a, b) => a - b);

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
              “{optionName(saved.templateId) ?? words.what}”{channel === "email" ? ` to list “${listName ?? "list"}”` : ""} ·{" "}
              {summarySentence(channel, formFromSaved(channel, saved), now, { runs: v.runs, paused: !saved.enabled })}
              {!saved.enabled ? " Paused: no run starts until you resume." : ""}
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
            <PauseResume saved={saved} pending={toggle.isPending} onToggle={(on) => toggle.mutate(on)} />
            <button type="button" className="btn-ghost" onClick={() => setEditing(true)}>
              Edit schedule
            </button>
          </div>
        )}
      </div>
      {toggle.error && <ErrorNote error={toggle.error} />}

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
        <p className="text-sm text-ink" title={lastRun.note ?? undefined}>
          {lastRunLine(lastRun, tz, isCalls)}
        </p>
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
            <Field label="Frequency" htmlFor={`sched-frequency-${channel}`}>
              <select
                id={`sched-frequency-${channel}`}
                className="input"
                value={form.frequency}
                onChange={(e) => set({ frequency: e.target.value as SendScheduleFrequency })}
              >
                <option value="daily">Daily</option>
                <option value="weekly">Weekly</option>
                <option value="monthly">Monthly</option>
              </select>
            </Field>

            {form.frequency === "weekly" && (
              <div className="sm:col-span-2 lg:col-span-3">
                <Field label="Days of the week" error={daysError}>
                  <div className="flex flex-wrap gap-2 pt-1" role="group" aria-label="Days of the week">
                    {WEEKDAYS.map((d) => {
                      const on = form.daysOfWeek.includes(d.value);
                      return (
                        <Chip
                          key={d.value}
                          on={on}
                          title={d.label}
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

            {form.frequency === "monthly" && (
              <Field
                label="Day of the month"
                htmlFor={`sched-dom-${channel}`}
                hint={(form.dayOfMonth ?? 1) > 28 ? "Months without that day are skipped." : undefined}
              >
                <select id={`sched-dom-${channel}`} className="input" value={form.dayOfMonth ?? 1} onChange={(e) => set({ dayOfMonth: Number(e.target.value) })}>
                  {domOptions.map((d) => (
                    <option key={d} value={d}>
                      {d}
                    </option>
                  ))}
                </select>
              </Field>
            )}
          </div>

          <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
            <Field label="Start time" htmlFor={`sched-start-${channel}`}>
              <TimePicker12 id={`sched-start-${channel}`} label="Start time" value={form.windowStart} onChange={(t) => set({ windowStart: t })} />
            </Field>
            <Field label="End time (hard stop)" htmlFor={`sched-end-${channel}`} error={timeError}>
              <TimePicker12
                id={`sched-end-${channel}`}
                label="End time"
                value={form.windowEnd}
                onChange={(t) => set({ windowEnd: t })}
                suffix={overnight ? "(next day)" : null}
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
          </div>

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

            {channel === "email" && (
              <Field label="List" htmlFor={`sched-list-${channel}`} error={listError}>
                <select id={`sched-list-${channel}`} className="input" required value={form.listId ?? ""} onChange={(e) => set({ listId: e.target.value || null })}>
                  <option value="">Select…</option>
                  {lists.map((l) => (
                    <option key={l.id} value={l.id}>
                      {l.name} ({l._count.members})
                    </option>
                  ))}
                </select>
              </Field>
            )}

            {isCalls && (
              <Field label="Seconds between calls" htmlFor={`sched-gap-${channel}`}>
                <input
                  id={`sched-gap-${channel}`}
                  className="input"
                  type="number"
                  min={5}
                  max={3600}
                  required
                  value={form.gapSeconds ?? 30}
                  onChange={(e) => set({ gapSeconds: Number(e.target.value) })}
                />
              </Field>
            )}

            {isCalls && (
              <Field
                label="Calls per run"
                htmlFor={`sched-calls-${channel}`}
                error={limitError}
                hint={form.contactsPerRun == null ? "No limit: calls until the end time" : "Clear the box for no limit"}
              >
                <input
                  id={`sched-calls-${channel}`}
                  className="input"
                  type="number"
                  inputMode="numeric"
                  min={SEND_SCHEDULE_LIMIT_MIN}
                  max={SEND_SCHEDULE_LIMIT_MAX}
                  placeholder="No limit"
                  value={form.contactsPerRun ?? ""}
                  onChange={(e) => set({ contactsPerRun: e.target.value.trim() === "" ? null : Number(e.target.value) })}
                />
              </Field>
            )}
          </div>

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
            <p className="text-ink">{summarySentence(channel, form, now, { runs: v.runs })}</p>
            {fit && (
              <p className={fit.fits ? "text-ok" : "text-warn"}>
                {limit} contacts at ~{fit.avgSeconds} s each needs ~{fit.needMinutes} min,{" "}
                {fit.fits
                  ? `fits in your ${fit.windowMinutes} min window.`
                  : `more than your ${fit.windowMinutes} min window: about ${fit.fitCount} will be sent, the rest wait for the next run.`}
              </p>
            )}
            {callFit && form.contactsPerRun != null && (
              <p className={callFit.fits ? "text-ok" : "text-warn"}>
                {form.contactsPerRun} {form.contactsPerRun === 1 ? "call" : "calls"} at about {formatDurationShort(avgCall)} + {callGap} s each needs about{" "}
                {callFit.needMinutes} min,{" "}
                {callFit.fits
                  ? `fits in your ${callFit.windowMinutes} min window.`
                  : `does not fit in your ${callFit.windowMinutes} min window: about ${callFit.fitCount} will be called, the rest wait for the next run.`}
                {v.avgCallSeconds == null ? " (No calls in this language yet, so 2 min per call is assumed.)" : " (Average of this language's recent calls.)"}
              </p>
            )}
            <p className="text-xs text-slate-550">
              Before each {words.unit} the clock is checked: at the end time it stops{isCalls ? " (a call already connected finishes)" : ""}
              {wa ? ", and it also stops once the contacts-per-run limit is reached, whichever comes first" : ""}
              {isCalls && form.contactsPerRun != null ? ", and it also stops once the calls-per-run limit is reached, whichever comes first" : ""}. The rest
              wait for the next run.
            </p>
          </div>

          {save.error && <ErrorNote error={save.error} />}
          <div className="flex flex-wrap items-center gap-2">
            <button type="submit" className="btn-primary" disabled={save.isPending || blocked} title={blocked ? "Fill in the fields marked in red first" : undefined}>
              {save.isPending ? "Saving…" : "Save & Start"}
            </button>
            {saved && <PauseResume saved={saved} pending={toggle.isPending} onToggle={(on) => toggle.mutate(on)} />}
            {saved && (
              <button
                type="button"
                className="btn-ghost"
                onClick={() => {
                  setEditing(false);
                  setForm(formFromSaved(channel, saved));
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
            <Table head={["Started", "Ended", "Status", isCalls ? "Answered" : "Sent", isCalls ? "Not reached" : "Failed", "Skipped", "Pending left", "Stopped by"]}>
              {v.runs.map((r) => {
                const s = RUN_STATUS[r.status] ?? { label: r.status, tone: "neutral" as BadgeTone };
                return (
                  <tr key={r.id} title={r.note ?? undefined}>
                    <td className="px-4 py-3">{when(r.startedAt)}</td>
                    <td className="px-4 py-3">{when(r.endedAt)}</td>
                    <td className="px-4 py-3">
                      <Badge tone={s.tone}>{s.label}</Badge>
                      {r.note && r.status !== "done" && <div className="mt-1 max-w-[18rem] text-xs text-slate-550">{r.note}</div>}
                    </td>
                    <td className="px-4 py-3">{r.status === "running" && r.progress ? r.progress.sent : r.sent}</td>
                    <td className="px-4 py-3">{r.status === "running" && r.progress ? r.progress.failed : r.failed}</td>
                    <td className="px-4 py-3">{r.skipped}</td>
                    <td className="px-4 py-3">{r.status === "running" ? "—" : r.pendingLeft}</td>
                    <td className="px-4 py-3">{r.stopReason ? (STOP_REASON[r.stopReason] ?? r.stopReason) : r.status === "running" ? "—" : r.stoppedByDeadline ? "end time" : "—"}</td>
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

import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { CalendarClock } from "lucide-react";
import {
  AI_CALL_LANGUAGE_NAMES,
  buildSendScheduleCron,
  callLanguageOfChannel,
  describeSendSchedule,
  SEND_SCHEDULE_DEFAULT_END,
  SEND_SCHEDULE_DEFAULT_START,
  WEEKDAYS,
  type SendScheduleChannel,
  type SendScheduleConfig,
  type SendScheduleFlags,
  type SendScheduleFrequency,
  type SendScheduleInput,
  type SendScheduleRunView,
} from "@dispatch/shared";
import { api } from "../lib/api";
import { callFlowsHidden, useAiCallsConfig } from "../lib/aiCalls";
import { useCallFlows } from "../lib/callFlows";
import { Switch } from "./Switch";
import { Badge, ErrorNote, Table, type BadgeTone } from "./ui";

const CONFIG_QUERY = ["send-schedule", "config"];
const viewQuery = (channel: SendScheduleChannel) => ["send-schedule", channel];

interface ScheduleView {
  schedule: SendScheduleConfig | null;
  nextRunAt: string | null;
  pendingNow: number | null;
  runs: SendScheduleRunView[];
  defaultTimezone: string;
}

const RUN_STATUS: Record<string, { label: string; tone: BadgeTone }> = {
  running: { label: "Running", tone: "accent" },
  done: { label: "Done", tone: "ok" },
  stopped_window: { label: "Stopped: window ended", tone: "warn" },
  stopped_disabled: { label: "Stopped: switched off", tone: "warn" },
  stopped_daily_cap: { label: "Stopped: daily cap", tone: "warn" },
  cancelled: { label: "Cancelled", tone: "warn" },
  nothing_to_do: { label: "Nothing new", tone: "neutral" },
  not_started: { label: "Not started", tone: "warn" },
  skipped_overlap: { label: "Not started", tone: "neutral" },
  failed: { label: "Failed", tone: "crit" },
};

function when(iso: string | null): string {
  return iso ? new Date(iso).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" }) : "—";
}

function emptyForm(tz: string, isCalls: boolean): SendScheduleInput {
  return {
    frequency: "daily",
    daysOfWeek: [1, 2, 3, 4, 5],
    dayOfMonth: 1,
    windowStart: SEND_SCHEDULE_DEFAULT_START,
    windowEnd: SEND_SCHEDULE_DEFAULT_END,
    timezone: tz,
    templateId: "",
    listId: null,
    gapSeconds: isCalls ? 30 : null,
  };
}

/** Per channel: what is sent and to whom, for the words on the card. */
function wording(channel: SendScheduleChannel) {
  const lang = callLanguageOfChannel(channel);
  if (channel === "email") return { what: "template", to: "the list's contacts", unit: "email", page: "/send-queue" };
  if (channel === "whatsapp") return { what: "WhatsApp template", to: "all active WhatsApp contacts", unit: "message", page: "/send-queue" };
  return {
    what: "call flow",
    to: `the ${AI_CALL_LANGUAGE_NAMES[lang!]} customers still “Not called”`,
    unit: "call",
    page: lang === "en" ? "/ai-call-customers" : `/${lang}/ai-call-customers`,
  };
}

/**
 * "Scheduled sending" card. One per channel, each completely separate: email (Contacts), WhatsApp (WhatsApp
 * Contacts) and AI calls (each language's Voicecall Contact page). Renders nothing while that channel's .env switch
 * (ENABLE_SEND_SCHEDULE / ENABLE_WHATSAPP_SCHEDULE / ENABLE_CALL_SCHEDULE) is off, so the page is exactly as before.
 * Daily / Weekly / Monthly, a start and an end time, what to send, Save & Start, then an Enable/Disable switch and
 * the run log. Sending happens in the worker; this card only saves and shows.
 */
export function SendScheduleCard({ channel }: { channel: SendScheduleChannel }) {
  const config = useQuery({
    queryKey: CONFIG_QUERY,
    queryFn: () => api<SendScheduleFlags>("/api/send-schedule/config"),
    staleTime: 5 * 60_000,
    retry: false,
  });
  const flag = channel === "email" ? "email" : channel === "whatsapp" ? "whatsapp" : "calls";
  if (config.data?.[flag] !== true) return null;
  return <SendScheduleBody channel={channel} />;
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

function SendScheduleBody({ channel }: { channel: SendScheduleChannel }) {
  const qc = useQueryClient();
  const isCalls = channel.startsWith("calls-");
  const words = wording(channel);
  const view = useQuery({
    queryKey: viewQuery(channel),
    queryFn: () => api<ScheduleView>(`/api/send-schedule/${channel}`),
    refetchInterval: 30_000,
  });
  const { options, lists } = useWhatToSend(channel);

  const saved = view.data?.schedule ?? null;
  const [editing, setEditing] = useState(false);
  const [form, setForm] = useState<SendScheduleInput | null>(null);

  // Fill the form once the saved schedule (or the server's time zone) is known.
  useEffect(() => {
    if (!view.data || form) return;
    const base = emptyForm(saved?.timezone ?? view.data.defaultTimezone, isCalls);
    setForm(
      saved
        ? { ...base, ...saved, daysOfWeek: saved.daysOfWeek.length ? saved.daysOfWeek : base.daysOfWeek, dayOfMonth: saved.dayOfMonth ?? 1 }
        : base,
    );
  }, [view.data, saved, form, isCalls]);

  const save = useMutation({
    mutationFn: (body: SendScheduleInput) =>
      api<{ schedule: SendScheduleConfig }>(`/api/send-schedule/${channel}`, { method: "PUT", json: body, notify: "Schedule saved and started" }),
    onSuccess: () => {
      setEditing(false);
      void qc.invalidateQueries({ queryKey: viewQuery(channel) });
    },
  });
  const toggle = useMutation({
    mutationFn: (on: boolean) =>
      api<{ schedule: SendScheduleConfig }>(`/api/send-schedule/${channel}/enabled`, {
        method: "PUT",
        json: { on },
        notify: on ? "Scheduled sending is on" : "Scheduled sending is off",
      }),
    onSuccess: () => void qc.invalidateQueries({ queryKey: viewQuery(channel) }),
  });

  if (view.isLoading || (!form && !view.error)) {
    return <section className="card mb-4 p-4 text-sm text-slate-550">Loading schedule…</section>;
  }
  if (view.error || !view.data || !form) {
    return (
      <section className="card mb-4 p-4">
        <ErrorNote error={view.error} />
      </section>
    );
  }

  const v = view.data;
  const set = (patch: Partial<SendScheduleInput>) => setForm({ ...form, ...patch });
  const showForm = editing || !saved;
  const tzOptions = [...new Set([v.defaultTimezone, "Asia/Kolkata", "UTC", form.timezone])];
  const optionName = (id: string | null) => options.find((o) => o.id === id)?.name;
  const listName = lists.find((l) => l.id === saved?.listId)?.name;
  const running = v.runs.find((r) => r.status === "running");
  // The form's select uses "" for "nothing picked" and "__default" for the English default agent (null).
  const selectValue = form.templateId === null ? "__default" : form.templateId;

  return (
    <section className="card mb-4 space-y-4 p-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="space-y-1">
          <h2 className="flex items-center gap-2 font-semibold text-ink">
            <CalendarClock size={18} aria-hidden /> Scheduled {isCalls ? "calls" : "sending"}
            {saved && <Badge tone={saved.enabled ? "ok" : "neutral"}>{saved.enabled ? "On" : "Off"}</Badge>}
          </h2>
          {saved ? (
            <p className="text-sm text-slate-550">
              {describeSendSchedule(saved)} ({saved.timezone}) · “{optionName(saved.templateId) ?? words.what}” to{" "}
              {channel === "email" ? `list “${listName ?? "list"}”` : words.to}
              {isCalls && saved.gapSeconds ? `, ${saved.gapSeconds} s between calls` : ""}
              {saved.enabled && v.nextRunAt ? ` · next start ${when(v.nextRunAt)}` : ""}
              {v.pendingNow != null ? ` · ${v.pendingNow} waiting` : ""}
            </p>
          ) : (
            <p className="text-sm text-slate-550">
              Send automatically inside a time window. New {channel === "email" ? "contacts imported into the list" : isCalls ? "customers" : "contacts"} are
              picked up by the next run.
            </p>
          )}
          {running && (
            <p className="text-sm text-ink">
              Running now:{" "}
              <Link className="underline" to={words.page}>
                {isCalls ? "see the call run" : "see Send Queue"}
              </Link>
              , stops at {when(running.windowEndAt)}.
            </p>
          )}
        </div>
        {saved && (
          <div className="flex items-center gap-3">
            <span className="text-sm text-slate-550">{saved.enabled ? "Enabled" : "Disabled"}</span>
            <Switch on={saved.enabled} label="Scheduled sending on or off" disabled={toggle.isPending} onChange={(next) => toggle.mutate(next)} />
            {!editing && (
              <button type="button" className="btn-ghost" onClick={() => setEditing(true)}>
                Edit schedule
              </button>
            )}
          </div>
        )}
      </div>
      {toggle.error && <ErrorNote error={toggle.error} />}

      {showForm && (
        <form
          className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3"
          onSubmit={(e) => {
            e.preventDefault();
            save.mutate(form);
          }}
        >
          <div>
            <label className="label" htmlFor={`sched-frequency-${channel}`}>Frequency</label>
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
          </div>

          {form.frequency === "weekly" && (
            <div className="sm:col-span-2">
              <span className="label">Days of the week</span>
              <div className="flex flex-wrap gap-2" role="group" aria-label="Days of the week">
                {WEEKDAYS.map((d) => {
                  const on = form.daysOfWeek.includes(d.value);
                  return (
                    <button
                      key={d.value}
                      type="button"
                      aria-pressed={on}
                      title={d.label}
                      className={on ? "btn-primary" : "btn-ghost"}
                      onClick={() => set({ daysOfWeek: on ? form.daysOfWeek.filter((x) => x !== d.value) : [...form.daysOfWeek, d.value] })}
                    >
                      {d.short}
                    </button>
                  );
                })}
              </div>
            </div>
          )}

          {form.frequency === "monthly" && (
            <div>
              <label className="label" htmlFor={`sched-dom-${channel}`}>Day of the month</label>
              <select id={`sched-dom-${channel}`} className="input" value={form.dayOfMonth ?? 1} onChange={(e) => set({ dayOfMonth: Number(e.target.value) })}>
                {Array.from({ length: 31 }, (_, i) => i + 1).map((d) => (
                  <option key={d} value={d}>
                    {d}
                  </option>
                ))}
              </select>
              {(form.dayOfMonth ?? 1) > 28 && <p className="mt-1 text-xs text-warn">Months without that day are skipped.</p>}
            </div>
          )}

          <div>
            <label className="label" htmlFor={`sched-start-${channel}`}>Start time</label>
            <input id={`sched-start-${channel}`} className="input" type="time" required value={form.windowStart} onChange={(e) => set({ windowStart: e.target.value })} />
          </div>
          <div>
            <label className="label" htmlFor={`sched-end-${channel}`}>End time (hard stop)</label>
            <input id={`sched-end-${channel}`} className="input" type="time" required value={form.windowEnd} onChange={(e) => set({ windowEnd: e.target.value })} />
          </div>
          <div>
            <label className="label" htmlFor={`sched-tz-${channel}`}>Time zone</label>
            <select id={`sched-tz-${channel}`} className="input" value={form.timezone} onChange={(e) => set({ timezone: e.target.value })}>
              {tzOptions.map((tz) => (
                <option key={tz} value={tz}>
                  {tz}
                </option>
              ))}
            </select>
          </div>

          <div>
            <label className="label" htmlFor={`sched-what-${channel}`}>{isCalls ? "Call flow (AI agent)" : channel === "whatsapp" ? "WhatsApp template" : "Email template"}</label>
            <select
              id={`sched-what-${channel}`}
              className="input"
              required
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
          </div>
          {channel === "email" && (
            <div>
              <label className="label" htmlFor={`sched-list-${channel}`}>List</label>
              <select id={`sched-list-${channel}`} className="input" required value={form.listId ?? ""} onChange={(e) => set({ listId: e.target.value || null })}>
                <option value="">Select…</option>
                {lists.map((l) => (
                  <option key={l.id} value={l.id}>
                    {l.name} ({l._count.members})
                  </option>
                ))}
              </select>
            </div>
          )}
          {isCalls && (
            <div>
              <label className="label" htmlFor={`sched-gap-${channel}`}>Seconds between calls</label>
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
            </div>
          )}

          <div className="space-y-2 sm:col-span-2 lg:col-span-3">
            <p className="text-xs text-slate-550">
              {describeSendSchedule(form)} · cron <code>{buildSendScheduleCron(form)}</code>. At the start time {words.to} that have not had
              this {words.what} yet get one {words.unit} each, one at a time{isCalls ? " with the gap above" : " with the usual random gap"}. Before
              each {words.unit} the clock is checked: at the end time it stops{isCalls ? " (a call already connected finishes)" : ""}, and the rest wait
              for the next run. Nobody gets the same {words.what} twice from this schedule.
            </p>
            {save.error && <ErrorNote error={save.error} />}
            <div className="flex gap-2">
              <button type="submit" className="btn-primary" disabled={save.isPending}>
                {save.isPending ? "Saving…" : "Save & Start"}
              </button>
              {saved && (
                <button type="button" className="btn-ghost" onClick={() => setEditing(false)}>
                  Cancel
                </button>
              )}
            </div>
          </div>
        </form>
      )}

      {v.runs.length > 0 && (
        <div>
          <h3 className="mb-2 text-sm font-semibold text-ink">Recent runs</h3>
          <Table head={["Started", "Ended", "Status", "Processed", isCalls ? "Answered" : "Sent", isCalls ? "Not reached" : "Failed", "Skipped", "Pending left", "Stopped by end time"]}>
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
                  <td className="px-4 py-3">{r.processed}</td>
                  <td className="px-4 py-3">{r.sent}</td>
                  <td className="px-4 py-3">{r.failed}</td>
                  <td className="px-4 py-3">{r.skipped}</td>
                  <td className="px-4 py-3">{r.status === "running" ? "—" : r.pendingLeft}</td>
                  <td className="px-4 py-3">{r.stoppedByDeadline ? "Yes" : "No"}</td>
                </tr>
              );
            })}
          </Table>
        </div>
      )}
    </section>
  );
}

// LinkedIn Inbox → Settings (ADMIN): safety limits within hard maximums, the random gap, and the working window —
// the same controls as the Scheduled sending card (12-hour start / end time with AM/PM, the end time is a hard stop,
// India (IST) time zone, Start date / End date). Plus the audit trail (who enabled Full auto, pauses, keys).

import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { timezoneLabel, windowCrossesMidnight } from "@dispatch/shared";
import { api, ApiError } from "../../lib/api";
import { LINKEDIN_INBOX_API, type InboxSettings, type LinkedInInboxConfig } from "../../lib/linkedinInbox";
import { TimePicker12 } from "../TimePicker12";
import { ErrorNote } from "../ui";
import { Field } from "./parts";
import { RunDmSettingsSection } from "./RunDmSettings";

type Form = Pick<InboxSettings, "dailyDmCap" | "dailyRequestCap" | "weeklyRequestCap" | "gapMinSeconds" | "gapMaxSeconds" | "startTime" | "endTime" | "timezone" | "startDate" | "endDate">;
const LIMIT_FIELDS = [
  ["dailyDmCap", "Messages per day", "li-dm-cap"],
  ["dailyRequestCap", "Connection requests per day", "li-req-cap"],
  ["weeklyRequestCap", "Connection requests per 7 days", "li-week-cap"],
  ["gapMinSeconds", "Gap between actions: from (seconds)", "li-gap-min"],
  ["gapMaxSeconds", "Gap between actions: to (seconds)", "li-gap-max"],
] as const;

export function SettingsTab({ config, settings }: { config: LinkedInInboxConfig; settings: InboxSettings }) {
  const qc = useQueryClient();
  const [form, setForm] = useState<Form>(() => ({
    dailyDmCap: settings.dailyDmCap,
    dailyRequestCap: settings.dailyRequestCap,
    weeklyRequestCap: settings.weeklyRequestCap,
    gapMinSeconds: settings.gapMinSeconds,
    gapMaxSeconds: settings.gapMaxSeconds,
    startTime: settings.startTime,
    endTime: settings.endTime,
    timezone: settings.timezone,
    startDate: settings.startDate,
    endDate: settings.endDate,
  }));
  const set = (p: Partial<Form>) => setForm((f) => ({ ...f, ...p }));
  const save = useMutation({
    mutationFn: () => api(`${LINKEDIN_INBOX_API}/settings`, { method: "PUT", json: form, notify: "Settings saved" }),
    onSuccess: () => void qc.invalidateQueries({ queryKey: ["automation", "linkedin-inbox"] }),
  });
  const events = useQuery({
    queryKey: ["automation", "linkedin-inbox", "events"],
    queryFn: () => api<{ items: Array<{ id: string; type: string; detail: string | null; userEmail: string | null; createdAt: string }> }>(`${LINKEDIN_INBOX_API}/events`),
  });

  const serverErrors = (save.error instanceof ApiError ? (save.error.details as { fields?: Record<string, string> } | undefined)?.fields : undefined) ?? {};
  const errorFor = (k: keyof typeof config.limits) => {
    const v = form[k];
    const { min, max } = config.limits[k];
    if (!Number.isInteger(v) || v < min || v > max) return `${min} to ${max}`;
    if (k === "gapMaxSeconds" && form.gapMaxSeconds < form.gapMinSeconds) return "At least the “from” value";
    if (k === "weeklyRequestCap" && form.weeklyRequestCap < form.dailyRequestCap) return "At least the daily request cap";
    return serverErrors[k] ?? null;
  };
  const timeError = form.startTime === form.endTime ? "End time must differ from the start time" : null;
  const dateError = form.startDate && form.endDate && form.endDate < form.startDate ? "End date must be on or after the start date" : null;
  const invalid = LIMIT_FIELDS.some(([k]) => errorFor(k)) || !!timeError || !!dateError;
  const tzOptions = [...new Set(["Asia/Kolkata", "UTC", form.timezone])];

  return (
    <div className="space-y-8">
      <section aria-labelledby="li-limits" className="rounded-2xl border border-line/70 bg-surface p-5 shadow-card">
        <h2 id="li-limits" className="mb-1 text-base font-semibold text-ink">
          Safety limits
        </h2>
        <p className="mb-4 text-sm text-slate-550">
          {config.fullAutoAvailable ? "Apply to Assisted; Run DM has its own settings below." : "Apply to Assisted and Full auto alike."} Days count from 12:00 AM in
          the time zone below.
        </p>
        <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-5">
          {LIMIT_FIELDS.map(([k, label, id]) => (
            <Field key={k} label={label} htmlFor={id} error={errorFor(k)} hint={`Default ${config.limits[k].default}, max ${config.limits[k].max}`}>
              <input
                id={id}
                type="number"
                className="input"
                min={config.limits[k].min}
                max={config.limits[k].max}
                value={Number.isFinite(form[k]) ? form[k] : ""}
                onChange={(e) => set({ [k]: e.target.value === "" ? Number.NaN : Number(e.target.value) } as Partial<Form>)}
              />
            </Field>
          ))}
        </div>
      </section>

      <section aria-labelledby="li-window" className="rounded-2xl border border-line/70 bg-surface p-5 shadow-card">
        <h2 id="li-window" className="mb-1 text-base font-semibold text-ink">
          Working hours
        </h2>
        <p className="mb-4 text-sm text-slate-550">Nothing is offered or sent outside this window. The end time is a hard stop.</p>
        <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-5">
          <Field label="Start time" htmlFor="li-start">
            <TimePicker12 id="li-start" label="Start time" value={form.startTime} onChange={(t) => set({ startTime: t })} />
          </Field>
          <Field label="End time (hard stop)" htmlFor="li-end" error={timeError}>
            <TimePicker12
              id="li-end"
              label="End time"
              value={form.endTime}
              onChange={(t) => set({ endTime: t })}
              suffix={!timeError && windowCrossesMidnight(form.startTime, form.endTime) ? "(next day)" : null}
              invalid={!!timeError}
            />
          </Field>
          <Field label="Time zone" htmlFor="li-tz">
            <select id="li-tz" className="input" value={form.timezone} onChange={(e) => set({ timezone: e.target.value })}>
              {tzOptions.map((z) => (
                <option key={z} value={z}>
                  {z === "Asia/Kolkata" ? "India (IST)" : `${z} (${timezoneLabel(z)})`}
                </option>
              ))}
            </select>
          </Field>
          <Field label="Start date" htmlFor="li-start-date" hint="Optional">
            <input id="li-start-date" type="date" className="input" value={form.startDate ?? ""} onChange={(e) => set({ startDate: e.target.value || null })} />
          </Field>
          <Field label="End date" htmlFor="li-end-date" error={dateError} hint={`Optional. Both days included, ${timezoneLabel(form.timezone)}.`}>
            <input id="li-end-date" type="date" className="input" min={form.startDate ?? undefined} value={form.endDate ?? ""} onChange={(e) => set({ endDate: e.target.value || null })} />
          </Field>
        </div>
      </section>

      {save.error && <ErrorNote error={save.error} />}
      <div className="flex justify-end">
        <button type="button" className="btn-primary" disabled={invalid || save.isPending} onClick={() => save.mutate()}>
          {save.isPending ? "Saving…" : "Save settings"}
        </button>
      </div>

      {config.fullAutoAvailable && <RunDmSettingsSection />}

      <section aria-labelledby="li-audit">
        <h2 id="li-audit" className="mb-3 text-base font-semibold text-ink">
          Recent changes
        </h2>
        {events.data?.items.length ? (
          <ul className="space-y-1.5 text-sm">
            {events.data.items.map((e) => (
              <li key={e.id} className="flex flex-wrap gap-x-3 text-slate-600">
                <span className="whitespace-nowrap text-xs text-slate-550">{new Date(e.createdAt).toLocaleString()}</span>
                <span className={e.type === "full_auto_enabled" || e.type === "paused" ? "text-crit" : "text-ink"}>{e.detail ?? e.type}</span>
              </li>
            ))}
          </ul>
        ) : (
          <p className="text-sm text-slate-550">Nothing yet.</p>
        )}
      </section>
    </div>
  );
}

// Settings → Interested leads (admins only). The master switch (Off / Review first / Shadow / Full auto, default Off;
// Phase D: Full auto can be chosen when the server flag is on, after a Shadow run (FULL_AUTO_MIN_DAYS or
// FULL_AUTO_MIN_DECISIONS, set on the server; no override), with the risks
// confirmed — then the Full auto panel, FullAutoPanel.tsx), "Stop all now", the limits (confidence
// threshold with the measured false-positive rate beside it, the daily cap with WhatsApp's current messaging limit,
// gap, sending hours 9:00-21:00 IST by default), the interest fields (= the Call follow-ups industries, edited on
// WhatsApp follow-ups → Templates; shown read-only here) and their old WhatsApp template per language (READ ONLY since
// Call follow-ups Phase C: converted once into template copies, the only source of templates),
// the auto-pause thresholds and the Shadow requirement, and the change log.

import { useEffect, useMemo, useState } from "react";
import { Link } from "react-router-dom";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { timezoneLabel, windowCrossesMidnight } from "@dispatch/shared";
import { api, ApiError } from "../../lib/api";
import {
  INTERESTED_LEADS_API,
  INTERESTED_LEADS_KEY,
  INTERESTED_LEADS_PATH,
  MODE_LABEL,
  pct,
  useInterestedLeadsConfig,
  type AuditEvent,
  type HoldCode,
  type Mode,
  type Settings,
  type TemplateOption,
} from "../../lib/interestedLeads";
import { useConfirm } from "../confirm";
import { holdText } from "../followups/leads";
import { FullAutoPanel, TestModePanel } from "./FullAutoPanel";
import { TimePicker12 } from "../TimePicker12";
import { ErrorNote, Spinner } from "../ui";

type MapRow = { field: string; language: string; templateId: string };
interface Form {
  confidenceThreshold: string;
  dailyCap: string;
  gapMinSec: string;
  gapMaxSec: string;
  startTime: string;
  endTime: string;
  timezone: string;
  rows: MapRow[];
  optOutPausePct: string;
  failurePauseCount: string;
}

const toForm = (s: Settings): Form => ({
  confidenceThreshold: String(s.confidenceThreshold),
  dailyCap: String(s.dailyCap),
  gapMinSec: String(s.gapMinSec),
  gapMaxSec: String(s.gapMaxSec),
  startTime: s.startTime,
  endTime: s.endTime,
  timezone: s.timezone,
  rows: Object.entries(s.templateMap).flatMap(([field, byLang]) => Object.entries(byLang).map(([language, templateId]) => ({ field, language, templateId }))),
  optOutPausePct: String(s.optOutPausePct),
  failurePauseCount: String(s.failurePauseCount),
});

const isSettings = (d: unknown): d is Settings =>
  !!d && typeof d === "object" && typeof (d as Settings).mode === "string" && Array.isArray((d as Settings).fields) && !!(d as Settings).limits && !!(d as Settings).shadow && !!(d as Settings).optOut && !!(d as Settings).suppressed;

function toBody(f: Form) {
  const templateMap: Record<string, Record<string, string>> = {};
  for (const r of f.rows) if (r.field && r.language && r.templateId) (templateMap[r.field] ??= {})[r.language] = r.templateId;
  return {
    confidenceThreshold: Number(f.confidenceThreshold),
    dailyCap: Number(f.dailyCap),
    gapMinSec: Number(f.gapMinSec),
    gapMaxSec: Number(f.gapMaxSec),
    startTime: f.startTime,
    endTime: f.endTime,
    timezone: f.timezone,
    templateMap,
    optOutPausePct: Number(f.optOutPausePct),
    failurePauseCount: Number(f.failurePauseCount),
  };
}

const EVENT_LABEL: Record<string, string> = {
  mode_changed: "Mode",
  setting_changed: "Setting",
  kill_switch: "Stop all now",
  shadow_overridden: "Shadow override",
  contact_unsubscribed: "Contact unsubscribed",
  unsuppressed: "Removed from opt-out list",
  stop_request: "Asked not to be contacted",
  consent_override: "Consent confirmed by a person",
  consent_confirmed: "Consent line confirmed",
  do_not_call_set: "Do not call set (stop request)",
  do_not_call_skipped: "Do not call not set",
  do_not_call_undone: "Do not call undone",
  // Phase D
  auto_paused: "Full auto paused",
  auto_resumed: "Full auto resumed",
  test_mode_changed: "Test mode",
  industry_changed: "Industry",
  auto_earlier_message: "Sent after an earlier message",
  auto_hold_started: "Automatic sending held",
  auto_hold_ended: "Automatic sending goes on",
};

/** "Email: Waiting for the sending hours": which channel, and what held it. */
const holdEvent = (e: AuditEvent) => `${e.oldValue === "email" ? "Email" : "WhatsApp"}: ${holdText(e.newValue as HoldCode)}${e.detail ? ` (${e.detail})` : ""}`;

export function InterestedLeadsSection({ isAdmin }: { isAdmin: boolean }) {
  if (!isAdmin) return null;
  return <Section />;
}

function Section() {
  const qc = useQueryClient();
  const confirm = useConfirm();
  const config = useInterestedLeadsConfig();
  const settings = useQuery({ queryKey: [...INTERESTED_LEADS_KEY, "settings"], queryFn: () => api<Settings>(`${INTERESTED_LEADS_API}/settings`), retry: false });
  const templates = useQuery({ queryKey: [...INTERESTED_LEADS_KEY, "templates"], queryFn: () => api<{ items: TemplateOption[] }>(`${INTERESTED_LEADS_API}/templates`), retry: false });
  const [form, setForm] = useState<Form | null>(null);
  // Only a real settings answer is used (an older API, or anything else, leaves Settings exactly as before).
  const s = isSettings(settings.data) ? settings.data : undefined;
  const events = useQuery({
    queryKey: [...INTERESTED_LEADS_KEY, "events"],
    queryFn: () => api<{ total: number; items: AuditEvent[] }>(`${INTERESTED_LEADS_API}/events?settings=1&pageSize=10`),
    enabled: !!s,
    retry: false,
  });
  useEffect(() => {
    if (s && !form) setForm(toForm(s));
  }, [s, form]);

  const refresh = () => void qc.invalidateQueries({ queryKey: INTERESTED_LEADS_KEY });
  const setMode = useMutation({
    mutationFn: (b: { mode: Mode; confirmRisks?: boolean }) =>
      api<Settings>(`${INTERESTED_LEADS_API}/mode`, { method: "PUT", json: b, notify: `Interested leads: ${MODE_LABEL[b.mode]}` }),
    onSettled: refresh,
  });
  const stopAll = useMutation({
    mutationFn: () => api<{ cancelled: number }>(`${INTERESTED_LEADS_API}/stop-all`, { method: "POST", notify: "Stopped. Mode is back to Review first." }),
    onSettled: refresh,
  });
  const save = useMutation({
    mutationFn: (f: Form) => api<Settings>(`${INTERESTED_LEADS_API}/settings`, { method: "PUT", json: toBody(f), notify: "Interested leads settings saved" }),
    onSuccess: (next) => setForm(toForm(next)),
    onSettled: refresh,
  });

  const fields = useMemo(() => s?.fields ?? [], [s]);
  if (settings.isLoading) return <Spinner />;
  // Not deployed yet (404) or not a settings answer: nothing. Migration missing (503): say what to run.
  if (!s && !(settings.error instanceof ApiError && settings.error.status === 503)) return null;

  const mode = s?.mode ?? "off";
  // Why Full auto can't be chosen now, or null: the server flag, then the Shadow run (no override).
  const fullAutoBlocked = !s
    ? "Loading"
    : !s.fullAutoBuilt
      ? "Full auto is not available yet (Phase 2)"
      : !s.fullAutoFlag
        ? "Full auto is turned off on this server (INTERESTED_LEADS_FULL_AUTO_ENABLED)"
        : !s.shadow.ready
          ? `Full auto needs a Shadow run of ${s.shadowMinDays} days or ${s.shadowMinDecisions} decisions first (so far ${s.shadow.days} days, ${s.shadow.decisions} decisions)`
          : null;
  const pick = async (m: Mode) => {
    if (m === mode) return;
    if (m === "full_auto") {
      // No override: the server flag and a long enough Shadow run first (the button is disabled until then).
      if (fullAutoBlocked || !s?.fullAutoAvailable) return;
      if (
        !(await confirm({
          title: "Switch to Full auto?",
          body: "I understand the risks: WhatsApp messages will be sent WITHOUT a person's click when every rule passes (consent evidence, confidence ≥ 0.85, the industry's auto-send switch, an approved template, the caps and sending hours). It starts in test mode (only the allowlist) with every industry switched off. It pauses itself on opt-outs, failures, a template no longer approved or a Yellow/Red quality rating. “Stop all now” stops it at once.",
          confirmText: "I understand — switch to Full auto",
          tone: "danger",
        }))
      )
        return;
      setMode.mutate({ mode: m, confirmRisks: true });
      return;
    }
    if (
      m === "shadow" &&
      !(await confirm({
        title: "Switch to Shadow mode?",
        body: "Shadow runs the Full auto rules on every interested lead and only LOGS what it would send. Nothing is sent by it: leads still wait for a person, as in Review first. A new Shadow run starts now (its days and decisions count towards Full auto).",
        confirmText: "Switch to Shadow",
      }))
    )
      return;
    setMode.mutate({ mode: m });
  };
  const set = (p: Partial<Form>) => setForm((f) => (f ? { ...f, ...p } : f));
  const langs = config.data?.languages ?? [{ code: "en", name: "English" }];
  const langName = (code: string) => langs.find((l) => l.code === code)?.name ?? code;
  const tzOptions = form ? [...new Set(["Asia/Kolkata", "UTC", form.timezone])] : [];
  const limit = s?.whatsappLimit;
  const capMax = s ? Math.min(s.limits.dailyCap.max, limit?.perDay ?? s.limits.dailyCap.max) : 200;

  return (
    <section className="settings-section" aria-labelledby="il-heading">
      <h2 id="il-heading" className="settings-heading">
        Interested leads (WhatsApp)
      </h2>
      <div className="settings-card space-y-5">
        {settings.error ? <ErrorNote error={settings.error} /> : null}

        <div className="space-y-2">
          <p className="text-sm text-slate-550">
            Customers who showed interest on an AI call and agreed to WhatsApp. <strong>Review first</strong>: they wait in the{" "}
            <Link className="font-medium text-accent-ink underline" to={INTERESTED_LEADS_PATH}>
              Interested leads
            </Link>{" "}
            list until someone clicks “Send template”. <strong>Shadow</strong>: the same, and the Full auto rules run on every lead and log what they <em>would</em> send — nothing is sent by them. Consent needs evidence from the call in every mode.
          </p>
          <div role="radiogroup" aria-label="Interested leads mode" className="inline-flex flex-wrap rounded-lg border border-line bg-surface p-0.5">
            {(["off", "review_first", "shadow", "full_auto"] as Mode[]).map((m) => {
              const unavailable = m === "full_auto" && !!fullAutoBlocked;
              return (
                <button
                  key={m}
                  type="button"
                  role="radio"
                  aria-checked={mode === m}
                  aria-disabled={unavailable || undefined}
                  disabled={setMode.isPending || unavailable}
                  title={unavailable ? fullAutoBlocked! : undefined}
                  onClick={() => void pick(m)}
                  className={`rounded-md px-3 py-1.5 text-sm font-semibold transition ${mode === m ? "bg-accent text-white shadow-sm" : unavailable ? "cursor-not-allowed text-slate-400" : "text-slate-550 hover:text-ink"}`}
                >
                  {MODE_LABEL[m]}
                </button>
              );
            })}
          </div>
          {s ? (
            <p className="text-xs text-slate-550" data-testid="il-full-auto-note">
              {fullAutoBlocked ? `${fullAutoBlocked}. ` : "Full auto can be chosen. "}
              It needs INTERESTED_LEADS_FULL_AUTO_ENABLED on the server (now {s.fullAutoFlag ? "on" : "off"}) and a Shadow run of{" "}
              {s.shadowMinDays} days or {s.shadowMinDecisions} decisions — so far {s.shadow.days} days, {s.shadow.decisions} decisions
              {s.shadow.running ? " (Shadow is running)" : s.shadow.startedAt ? " (last run ended)" : " (Shadow has not run)"}. The decision count
              includes decisions on leads that were later deleted.
            </p>
          ) : null}
          {setMode.error ? <ErrorNote error={setMode.error} /> : null}
        </div>

        {s && mode !== "off" ? (
          <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-crit-line bg-crit-soft/40 px-4 py-3">
            <p className="text-sm text-ink">
              Waiting for a click: <strong>{s.counts.waiting}</strong> · Needs review: <strong>{s.counts.needsReview}</strong>
            </p>
            <button
              type="button"
              className="btn-danger px-5 py-2.5 text-base font-bold"
              disabled={stopAll.isPending}
              onClick={async () => {
                if (await confirm({ title: "Stop all now?", body: "The mode goes back to Review first, and every WhatsApp message from Interested leads that has not gone out yet is cancelled (its lead goes to Needs review). A message already being sent finishes.", confirmText: "Stop all now", tone: "danger" }))
                  stopAll.mutate();
              }}
            >
              Stop all now
            </button>
          </div>
        ) : null}

        {s && s.testMode !== undefined && (s.fullAutoAvailable || mode === "full_auto") ? <FullAutoPanel s={s} /> : s?.autoStages && mode !== "off" ? <TestModePanel s={s} /> : null}

        {form && s ? (
          <form
            className="space-y-5"
            onSubmit={(e) => {
              e.preventDefault();
              save.mutate(form);
            }}
          >
            <fieldset className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
              <legend className="mb-2 text-sm font-semibold text-ink">Full auto rules (Shadow uses them now)</legend>
              <div>
                <Num id="il-threshold" label="Confidence threshold" hint={`Default 0.85, minimum ${s.limits.threshold.min}`} value={form.confidenceThreshold} step="0.01" min={s.limits.threshold.min} max={s.limits.threshold.max} onChange={(v) => set({ confidenceThreshold: v })} />
                <p className="mt-1 text-xs text-slate-600" data-testid="il-fp-rate">
                  Measured false-positive rate: <strong>{s.falsePositive.measured ? pct(s.falsePositive.rate) : "no leads yet"}</strong>
                  {s.falsePositive.measured
                    ? ` (${s.falsePositive.wrongLead} “Wrong lead” of ${s.falsePositive.qualified} lead${s.falsePositive.qualified === 1 ? "" : "s"} the AI qualified)`
                    : " — measured from “Wrong lead” flags on leads the AI qualified"}
                  . The AI's confidence is only a rough filter.
                </p>
                <p className="mt-1 text-xs text-slate-600" data-testid="il-optout-rate">
                  Measured opt-out rate: <strong>{s.optOut.measured ? pct(s.optOut.rate) : "nothing sent yet"}</strong>
                  {s.optOut.measured ? ` (${s.optOut.optedOut} of ${s.optOut.sent} sent)` : ""}. Opt-out list: {s.suppressed.total.toLocaleString()} number{s.suppressed.total === 1 ? "" : "s"}
                  {s.suppressed.total ? ` (${s.suppressed.opted_out} opted out, ${s.suppressed.wrong_lead} wrong lead, ${s.suppressed.do_not_contact} do not contact)` : ""}.
                </p>
              </div>
              <div>
                <Num id="il-cap" label="Daily send cap" hint={`Default 50, maximum ${capMax}`} value={form.dailyCap} min={s.limits.dailyCap.min} max={capMax} onChange={(v) => set({ dailyCap: v })} />
                <p className="mt-1 text-xs text-slate-600" data-testid="il-wa-limit">
                  WhatsApp messaging limit now:{" "}
                  <strong>{limit?.perDay != null ? `${limit.perDay.toLocaleString()} a day` : limit?.unlimited ? "unlimited" : "unknown"}</strong>
                  {limit?.tier ? ` (${limit.tier})` : ""}
                  {limit?.error ? ` — ${limit.error}` : ""}. Shared by every WhatsApp send of the business; the cap can't be above it.
                </p>
              </div>
              <Num id="il-gap-min" label="Gap between sends: from (s)" hint="Random gap, default 20–60 s" value={form.gapMinSec} min={s.limits.gap.min} max={s.limits.gap.max} onChange={(v) => set({ gapMinSec: v })} />
              <Num id="il-gap-max" label="Gap between sends: to (s)" value={form.gapMaxSec} min={s.limits.gap.min} max={s.limits.gap.max} onChange={(v) => set({ gapMaxSec: v })} />
            </fieldset>
            {s.shadow.decisions > 0 ? (
              <p className="text-xs text-slate-600" data-testid="il-shadow-compare">
                Shadow vs people so far: {s.shadowComparison.agree} agree, {s.shadowComparison.disagree} disagree ({s.shadowComparison.wouldSendDismissed} that Shadow would send were dismissed by a person), {s.shadowComparison.pending} not decided yet. This is not the false-positive rate.
              </p>
            ) : null}

            <fieldset className="grid gap-4 sm:grid-cols-3">
              <legend className="mb-2 text-sm font-semibold text-ink">Sending hours (outside them, Full auto waits for the next window)</legend>
              <div>
                <label className="label" htmlFor="il-start">
                  Start time
                </label>
                <TimePicker12 id="il-start" label="Start time" value={form.startTime} onChange={(t) => set({ startTime: t })} />
              </div>
              <div>
                <label className="label" htmlFor="il-end">
                  End time
                </label>
                <TimePicker12 id="il-end" label="End time" value={form.endTime} onChange={(t) => set({ endTime: t })} suffix={windowCrossesMidnight(form.startTime, form.endTime) ? "(next day)" : null} />
              </div>
              <div>
                <label className="label" htmlFor="il-tz">
                  Time zone
                </label>
                <select id="il-tz" className="input" value={form.timezone} onChange={(e) => set({ timezone: e.target.value })}>
                  {tzOptions.map((z) => (
                    <option key={z} value={z}>
                      {z === "Asia/Kolkata" ? "India (IST)" : `${z} (${timezoneLabel(z)})`}
                    </option>
                  ))}
                </select>
              </div>
            </fieldset>

            <fieldset className="space-y-3">
              <legend className="mb-2 text-sm font-semibold text-ink">Industries and templates</legend>
              <div data-testid="il-industries">
                <p className="text-sm text-ink">
                  Industries: {fields.length ? fields.join(", ") : <span className="text-slate-550">none yet</span>}
                </p>
                <p className="mt-1 text-xs text-slate-550">
                  The AI picks one of these from the call and the lead is tagged “Interested: &lt;industry&gt;”. Add, rename or delete industries on{" "}
                  <Link className="font-medium text-accent-ink underline" to={INTERESTED_LEADS_PATH}>
                    WhatsApp follow-ups → Templates
                  </Link>
                  . Full auto sends only for an industry that has an approved template copy in the call's language; otherwise “no template” → Needs review.
                </p>
              </div>
              <div className="space-y-1" data-testid="il-map-readonly">
                <p className="text-xs text-slate-600">
                  Template per industry (read only):{" "}
                  {s.templateMapConvertedAt ? `converted into template copies on ${new Date(s.templateMapConvertedAt).toLocaleString()}` : "converted into template copies the next time the worker runs"}. Sends use the template copies only — edit them on{" "}
                  <Link className="font-medium text-accent-ink underline" to={INTERESTED_LEADS_PATH}>
                    WhatsApp follow-ups → Templates
                  </Link>
                  .
                </p>
                {form.rows.length ? (
                  <ul className="list-disc pl-5 text-xs text-slate-600">
                    {form.rows.map((r) => (
                      <li key={`${r.field}/${r.language}`} data-testid="il-map-row">
                        {r.field} · {langName(r.language)} → {(templates.data?.items ?? []).find((t) => t.id === r.templateId)?.name ?? r.templateId}
                      </li>
                    ))}
                  </ul>
                ) : null}
                {templates.error ? <ErrorNote error={templates.error} /> : null}
              </div>
            </fieldset>

            <fieldset className="grid gap-4 sm:grid-cols-2">
              <legend className="mb-2 text-sm font-semibold text-ink">Auto-pause (Full auto pauses, it does not turn off; an admin resumes it)</legend>
              <Num id="il-optout" label="Opt-outs / blocks in 24 h above (%)" hint="Default 3%" value={form.optOutPausePct} step="0.1" min={s.limits.optOutPausePct.min} max={s.limits.optOutPausePct.max} onChange={(v) => set({ optOutPausePct: v })} />
              <Num id="il-fails" label="Consecutive failed sends" hint="Default 3" value={form.failurePauseCount} min={s.limits.failurePauseCount.min} max={s.limits.failurePauseCount.max} onChange={(v) => set({ failurePauseCount: v })} />
              <p className="text-xs text-slate-550 sm:col-span-2">
                Also pauses on a template no longer approved in Meta and on WhatsApp's quality rating Yellow or Red (read from Meta; when it can't be read, Full auto waits and sends nothing). The opt-out
                rate is judged only once Full auto sent 30 messages in 24 hours.
              </p>
            </fieldset>

            <fieldset>
              <legend className="mb-2 text-sm font-semibold text-ink">Before Full auto can be chosen: a Shadow run of</legend>
              <p className="text-sm text-slate-550" data-testid="il-shadow-gate">
                {s.shadowMinDays} days or {s.shadowMinDecisions} decisions, whichever comes first. Set on the server (FULL_AUTO_MIN_DAYS, FULL_AUTO_MIN_DECISIONS); there is no override.
              </p>
            </fieldset>

            {save.error ? <ErrorNote error={save.error} /> : null}
            <div className="flex items-center justify-between gap-3">
              <span className="text-xs text-slate-550">{s.updatedByEmail ? `Last saved by ${s.updatedByEmail}, ${new Date(s.updatedAt).toLocaleString()}` : ""}</span>
              <button type="submit" className="btn-primary" disabled={save.isPending}>
                {save.isPending ? "Saving…" : "Save settings"}
              </button>
            </div>
          </form>
        ) : null}

        {s && events.data?.items.length ? (
          <div>
            <h3 className="mb-2 text-sm font-semibold text-ink">Change log</h3>
            <ul className="space-y-1 text-xs text-slate-600" aria-label="Interested leads change log">
              {events.data.items.map((e) => (
                <li key={e.id}>
                  <span className="tabular-nums text-slate-550">{new Date(e.createdAt).toLocaleString()}</span> · {e.userEmail ?? "system"} · <strong>{EVENT_LABEL[e.type] ?? e.type}</strong>:{" "}
                  {e.type === "mode_changed" || e.type === "kill_switch" ? `${MODE_LABEL[e.oldValue as Mode] ?? e.oldValue} → ${MODE_LABEL[e.newValue as Mode] ?? e.newValue}` : e.type.startsWith("auto_hold_") ? holdEvent(e) : e.detail ?? `${e.oldValue ?? ""} → ${e.newValue ?? ""}`}
                </li>
              ))}
            </ul>
          </div>
        ) : null}
      </div>
    </section>
  );
}

function Num({ id, label, hint, value, onChange, min, max, step = "1" }: { id: string; label: string; hint?: string; value: string; onChange: (v: string) => void; min: number; max: number; step?: string }) {
  return (
    <div>
      <label className="label" htmlFor={id}>
        {label}
      </label>
      <input id={id} type="number" className="input" inputMode="decimal" min={min} max={max} step={step} value={value} onChange={(e) => onChange(e.target.value)} />
      {hint ? <p className="mt-1 text-xs text-slate-550">{hint}</p> : null}
    </div>
  );
}

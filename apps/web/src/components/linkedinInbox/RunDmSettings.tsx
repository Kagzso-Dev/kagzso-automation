// LinkedIn Inbox → Settings → Run DM (ADMIN; LINKEDIN_FULL_AUTO_ENABLED; migration 0051): Run DM's own keys — on / off,
// the helper's address and token, caps, gap, working hours, time zone, fallback company / position. Run DM reads only
// these; the Assisted settings above stay separate. The helper token is shown once when created, then only masked.

import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { timezoneLabel } from "@dispatch/shared";
import { api, ApiError } from "../../lib/api";
import {
  LINKEDIN_INBOX_API,
  RUN_DM_SETTINGS_KEY,
  type RunDmSettings,
} from "../../lib/linkedinInbox";
import { useConfirm } from "../confirm";
import { TimePicker12 } from "../TimePicker12";
import { ErrorNote, Spinner } from "../ui";
import { Field } from "./parts";

type Limit = { default: number; min: number; max: number };
type Limits = {
  dailyDmCap: Limit;
  dailyRequestCap: Limit;
  weeklyRequestCap: Limit;
  gapMinSeconds: Limit;
  gapMaxSeconds: Limit;
};
type Form = Omit<RunDmSettings, "helperToken">;

const LIMIT_FIELDS = [
  ["dailyDmCap", "Messages per day", "li-rd-dm-cap"],
  ["dailyRequestCap", "Connection requests per day", "li-rd-req-cap"],
  ["weeklyRequestCap", "Connection requests per 7 days", "li-rd-week-cap"],
  ["gapMinSeconds", "Gap between actions: from (seconds)", "li-rd-gap-min"],
  ["gapMaxSeconds", "Gap between actions: to (seconds)", "li-rd-gap-max"],
] as const;
const FALLBACK_MAX = 100;

/** The helper's address: empty, or http(s) without a user name or password (same rule as the API). */
export function helperUrlError(v: string | null): string | null {
  if (!v) return null;
  if (v.length > 200) return "At most 200 characters";
  let u: URL;
  try {
    u = new URL(v);
  } catch {
    return "Use an address like http://127.0.0.1:8765";
  }
  if (u.protocol !== "http:" && u.protocol !== "https:")
    return "Must start with http:// or https://";
  if (u.username || u.password) return "Leave out any user name or password";
  return null;
}

export function RunDmSettingsSection() {
  const q = useQuery({
    queryKey: RUN_DM_SETTINGS_KEY,
    queryFn: () =>
      api<{ settings: RunDmSettings; limits: Limits }>(
        `${LINKEDIN_INBOX_API}/settings/run-dm`,
      ),
  });
  return (
    <section
      aria-labelledby="li-run-dm"
      className="rounded-2xl border border-line/70 bg-surface p-5 shadow-card"
    >
      <h2 id="li-run-dm" className="mb-1 text-base font-semibold text-ink">
        Run DM
      </h2>
      <p className="mb-4 text-sm text-slate-550">
        Run DM's own settings. Run DM uses only these; the limits and hours
        above are for Assisted. Messages and requests already sent today count
        toward these caps too.
      </p>
      {q.isLoading ? (
        <Spinner />
      ) : q.error ? (
        <ErrorNote error={q.error} />
      ) : q.data ? (
        <RunDmForm initial={q.data.settings} limits={q.data.limits} />
      ) : null}
    </section>
  );
}

function RunDmForm({
  initial,
  limits,
}: {
  initial: RunDmSettings;
  limits: Limits;
}) {
  const qc = useQueryClient();
  const [form, setForm] = useState<Form>(() => {
    const { helperToken: _token, ...rest } = initial;
    return rest;
  });
  const set = (p: Partial<Form>) => setForm((f) => ({ ...f, ...p }));
  const save = useMutation({
    mutationFn: () =>
      api<{ settings: RunDmSettings }>(
        `${LINKEDIN_INBOX_API}/settings/run-dm`,
        {
          method: "PUT",
          json: {
            ...form,
            helperUrl: form.helperUrl?.trim() || null,
            fallbackCompany: form.fallbackCompany?.trim() || null,
            fallbackPosition: form.fallbackPosition?.trim() || null,
          },
          notify: "Run DM settings saved",
        },
      ),
    onSuccess: () =>
      void qc.invalidateQueries({ queryKey: ["automation", "linkedin-inbox"] }),
  });

  const serverErrors =
    (save.error instanceof ApiError
      ? (save.error.details as { fields?: Record<string, string> } | undefined)
          ?.fields
      : undefined) ?? {};
  const limitError = (k: keyof Limits) => {
    const v = form[k];
    const { min, max } = limits[k];
    if (!Number.isInteger(v) || v < min || v > max) return `${min} to ${max}`;
    if (k === "gapMaxSeconds" && form.gapMaxSeconds < form.gapMinSeconds)
      return "At least the “from” value";
    if (
      k === "weeklyRequestCap" &&
      form.weeklyRequestCap < form.dailyRequestCap
    )
      return "At least the daily request cap";
    return serverErrors[k] ?? null;
  };
  const timeError =
    form.endTime <= form.startTime
      ? "End time must be after the start time"
      : (serverErrors.endTime ?? null);
  const urlError =
    helperUrlError(form.helperUrl?.trim() || null) ??
    serverErrors.helperUrl ??
    null;
  const textError = (k: "fallbackCompany" | "fallbackPosition") => {
    const v = form[k] ?? "";
    if (v.length > FALLBACK_MAX) return `At most ${FALLBACK_MAX} characters`;
    if (/[{}]/.test(v)) return "Can't contain { or }";
    return serverErrors[k] ?? null;
  };
  const invalid =
    LIMIT_FIELDS.some(([k]) => limitError(k)) ||
    !!timeError ||
    !!urlError ||
    !!textError("fallbackCompany") ||
    !!textError("fallbackPosition");
  const tzOptions = [...new Set(["Asia/Kolkata", "UTC", form.timezone])];

  return (
    <div className="space-y-5">
      <label className="flex items-start gap-2 text-sm text-ink">
        <input
          type="checkbox"
          className="mt-0.5"
          checked={form.enabled}
          onChange={(e) => set({ enabled: e.target.checked })}
        />
        <span>
          <span className="font-medium">Run DM is on</span>
          <span className="block text-slate-550">
            Off: Run DM can't start, and a run going now stops before its next
            action.
          </span>
        </span>
      </label>

      <div className="grid gap-4 sm:grid-cols-2">
        <Field
          label="Helper address"
          htmlFor="li-rd-url"
          error={urlError}
          hint="Optional. Where the helper runs on your PC, e.g. http://127.0.0.1:8765. Shown on the Run DM panel."
        >
          <input
            id="li-rd-url"
            type="url"
            className="input"
            placeholder="http://127.0.0.1:8765"
            value={form.helperUrl ?? ""}
            onChange={(e) => set({ helperUrl: e.target.value || null })}
          />
        </Field>
        <HelperToken token={initial.helperToken} />
      </div>

      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-5">
        {LIMIT_FIELDS.map(([k, label, id]) => (
          <Field
            key={k}
            label={label}
            htmlFor={id}
            error={limitError(k)}
            hint={`Default ${limits[k].default}, max ${limits[k].max}`}
          >
            <input
              id={id}
              type="number"
              className="input"
              min={limits[k].min}
              max={limits[k].max}
              value={Number.isFinite(form[k]) ? form[k] : ""}
              onChange={(e) =>
                set({
                  [k]:
                    e.target.value === "" ? Number.NaN : Number(e.target.value),
                } as Partial<Form>)
              }
            />
          </Field>
        ))}
      </div>

      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-5">
        <Field label="Start time" htmlFor="li-rd-start">
          <TimePicker12
            id="li-rd-start"
            label="Run DM start time"
            value={form.startTime}
            onChange={(t) => set({ startTime: t })}
          />
        </Field>
        <Field
          label="End time (hard stop)"
          htmlFor="li-rd-end"
          error={timeError}
        >
          <TimePicker12
            id="li-rd-end"
            label="Run DM end time"
            value={form.endTime}
            onChange={(t) => set({ endTime: t })}
            invalid={!!timeError}
          />
        </Field>
        <Field label="Time zone" htmlFor="li-rd-tz">
          <select
            id="li-rd-tz"
            className="input"
            value={form.timezone}
            onChange={(e) => set({ timezone: e.target.value })}
          >
            {tzOptions.map((z) => (
              <option key={z} value={z}>
                {z === "Asia/Kolkata"
                  ? "India (IST)"
                  : `${z} (${timezoneLabel(z)})`}
              </option>
            ))}
          </select>
        </Field>
        <Field
          label="Fallback company"
          htmlFor="li-rd-company"
          error={textError("fallbackCompany")}
          hint="Used for {{company}} when a contact has none"
        >
          <input
            id="li-rd-company"
            className="input"
            maxLength={FALLBACK_MAX + 1}
            value={form.fallbackCompany ?? ""}
            onChange={(e) => set({ fallbackCompany: e.target.value || null })}
          />
        </Field>
        <Field
          label="Fallback position"
          htmlFor="li-rd-position"
          error={textError("fallbackPosition")}
          hint="Used for {{position}} when a contact has none"
        >
          <input
            id="li-rd-position"
            className="input"
            maxLength={FALLBACK_MAX + 1}
            value={form.fallbackPosition ?? ""}
            onChange={(e) => set({ fallbackPosition: e.target.value || null })}
          />
        </Field>
      </div>

      {save.error && <ErrorNote error={save.error} />}
      <div className="flex justify-end">
        <button
          type="button"
          className="btn-primary"
          disabled={invalid || save.isPending}
          onClick={() => save.mutate()}
        >
          {save.isPending ? "Saving…" : "Save Run DM settings"}
        </button>
      </div>
    </div>
  );
}

/** The helper token: masked when set; a new one is shown once (copy it now), then only its last 4 characters. */
function HelperToken({ token }: { token: RunDmSettings["helperToken"] }) {
  const qc = useQueryClient();
  const confirm = useConfirm();
  const [shown, setShown] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const create = useMutation({
    mutationFn: () =>
      api<{ token: string }>(`${LINKEDIN_INBOX_API}/settings/run-dm/token`, {
        method: "POST",
        notify: false,
      }),
    onSuccess: (r) => {
      setShown(r.token);
      setCopied(false);
      void qc.invalidateQueries({ queryKey: RUN_DM_SETTINGS_KEY });
    },
  });
  const remove = useMutation({
    mutationFn: () =>
      api(`${LINKEDIN_INBOX_API}/settings/run-dm/token`, {
        method: "DELETE",
        notify: "Helper token removed",
      }),
    onSuccess: () => {
      setShown(null);
      void qc.invalidateQueries({ queryKey: RUN_DM_SETTINGS_KEY });
    },
  });
  const onCreate = async () => {
    if (
      token.set &&
      !(await confirm({
        title: "Replace the helper token?",
        body: "The helper on your PC stops working until you give it the new token.",
        confirmText: "Replace",
      }))
    )
      return;
    create.mutate();
  };
  const onRemove = async () => {
    if (
      await confirm({
        title: "Remove the helper token?",
        body: "The helper can't connect with it any more.",
        confirmText: "Remove",
        tone: "danger",
      })
    )
      remove.mutate();
  };

  return (
    <Field
      label="Helper token"
      htmlFor="li-rd-token"
      hint="The helper uses it as LINKEDIN_RUNNER_KEY. Only a hash is kept; it can't be shown again."
    >
      <div className="flex flex-wrap items-center gap-2">
        <code
          id="li-rd-token"
          data-testid="li-rd-token"
          className="rounded bg-surface-muted px-2 py-1.5 text-xs"
        >
          {token.set ? token.masked : "Not set"}
        </code>
        <button
          type="button"
          className="btn-ghost h-8 px-3 text-xs"
          disabled={create.isPending}
          onClick={() => void onCreate()}
        >
          {token.set ? "New token" : "Create token"}
        </button>
        {token.set && (
          <button
            type="button"
            className="btn-ghost h-8 px-3 text-xs"
            disabled={remove.isPending}
            onClick={() => void onRemove()}
          >
            Remove
          </button>
        )}
      </div>
      {token.set && token.createdAt && (
        <p className="mt-1 text-xs text-slate-550">
          Created {new Date(token.createdAt).toLocaleString()}
          {token.createdBy ? ` by ${token.createdBy}` : ""}
        </p>
      )}
      {(create.error || remove.error) && (
        <div className="mt-2">
          <ErrorNote error={create.error ?? remove.error} />
        </div>
      )}
      {shown && (
        <div
          className="mt-2 rounded-lg border border-line/70 bg-surface-muted p-3"
          role="status"
        >
          <p className="text-xs font-semibold text-ink">
            New helper token (shown once: copy it now)
          </p>
          <code
            className="mt-1 block break-all text-xs"
            data-testid="li-rd-token-new"
          >
            {shown}
          </code>
          <button
            type="button"
            className="btn-ghost mt-2 h-8 px-3 text-xs"
            onClick={() =>
              void navigator.clipboard
                ?.writeText(shown)
                .then(() => setCopied(true))
                .catch(() => setCopied(false))
            }
          >
            {copied ? "Copied" : "Copy"}
          </button>
        </div>
      )}
    </Field>
  );
}

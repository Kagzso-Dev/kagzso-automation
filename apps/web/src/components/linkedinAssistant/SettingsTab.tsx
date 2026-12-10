import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { api, ApiError } from "../../lib/api";
import { LINKEDIN_ASSISTANT_API, type AssistantConfig, type AssistantSettings } from "../../lib/linkedinAssistant";
import { useToast } from "../toast";
import { ErrorNote, Spinner } from "../ui";
import { Field } from "./parts";

// Settings: the daily goal, the time zone "today" is counted in, and the WhatsApp number + prefilled text used by
// "Copy WhatsApp link" (https://wa.me/<number>?text=<text>). Nothing here touches the WhatsApp channel.

const KEY = ["automation", "linkedin-assistant"];

export function SettingsTab({ config }: { config: AssistantConfig }) {
  const qc = useQueryClient();
  const toast = useToast();
  const q = useQuery({ queryKey: [...KEY, "settings"], queryFn: () => api<AssistantSettings>(`${LINKEDIN_ASSISTANT_API}/settings`) });
  const [f, setF] = useState<{ dailyGoal: string; timezone: string; whatsappNumber: string; whatsappText: string } | null>(null);
  const [errors, setErrors] = useState<Record<string, string>>({});
  useEffect(() => {
    if (q.data && !f) setF({ dailyGoal: String(q.data.dailyGoal), timezone: q.data.timezone, whatsappNumber: q.data.whatsappNumber, whatsappText: q.data.whatsappText });
  }, [q.data, f]);
  const save = useMutation({
    mutationFn: () => api<AssistantSettings>(`${LINKEDIN_ASSISTANT_API}/settings`, { method: "PUT", json: { ...f!, dailyGoal: Number(f!.dailyGoal) }, notify: "Settings saved" }),
    onSuccess: () => {
      setErrors({});
      void qc.invalidateQueries({ queryKey: KEY });
    },
    onError: (err) => {
      const fields = err instanceof ApiError ? (err.details as { fields?: Record<string, string> } | undefined)?.fields : undefined;
      if (fields) setErrors(fields);
      else toast.fromError(err);
    },
  });
  if (q.isLoading || (!f && !q.error)) return <Spinner />;
  if (q.error) return <ErrorNote error={q.error} />;
  const set = (k: keyof NonNullable<typeof f>) => (e: { target: { value: string } }) => setF({ ...f!, [k]: e.target.value });
  return (
    <form className="grid max-w-xl gap-4 rounded-xl border border-line/70 bg-surface p-5 shadow-card" onSubmit={(e) => { e.preventDefault(); save.mutate(); }}>
      <Field label="Daily goal" htmlFor="la-s-goal" error={errors.dailyGoal} hint={`Connection requests per day (${config.limits.goal.min}–${config.limits.goal.max}). Default ${config.limits.goal.default}.`}>
        <input id="la-s-goal" type="number" className="input w-32" min={config.limits.goal.min} max={config.limits.goal.max} value={f!.dailyGoal} onChange={set("dailyGoal")} />
      </Field>
      <Field label="Time zone" htmlFor="la-s-tz" error={errors.timezone} hint="“Today” starts at midnight in this zone, e.g. Asia/Kolkata.">
        <input id="la-s-tz" className="input" value={f!.timezone} onChange={set("timezone")} />
      </Field>
      <Field label="WhatsApp number" htmlFor="la-s-wa" error={errors.whatsappNumber} hint="Digits with the country code, no + or spaces, e.g. 919092490661.">
        <input id="la-s-wa" className="input" inputMode="numeric" value={f!.whatsappNumber} onChange={set("whatsappNumber")} />
      </Field>
      <Field label="WhatsApp prefilled text" htmlFor="la-s-wat" error={errors.whatsappText} hint={`Variables allowed: ${config.variables.map((v) => `{{${v}}}`).join(" ")}. At most ${config.limits.whatsappTextMax} characters.`}>
        <textarea id="la-s-wat" className="input min-h-20" maxLength={config.limits.whatsappTextMax} value={f!.whatsappText} onChange={set("whatsappText")} />
      </Field>
      <p className="text-xs text-slate-550">
        Link preview: https://wa.me/{f!.whatsappNumber}?text=… {q.data!.updatedByEmail ? `· Last saved by ${q.data!.updatedByEmail}` : ""}
      </p>
      <div>
        <button type="submit" className="btn-primary" disabled={save.isPending}>Save</button>
      </div>
    </form>
  );
}

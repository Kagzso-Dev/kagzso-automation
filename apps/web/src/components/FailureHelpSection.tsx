import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "../lib/api";
import { FAILURE_HELP_QUERY } from "../lib/failureHelp";
import { Switch } from "./Switch";
import { ErrorNote } from "./ui";

const SWITCH_LABEL = "Show “Why it failed” help";

/**
 * Settings → "Why it failed" help: one switch (admins change it, everyone sees it). Renders nothing while
 * FAILURE_HELP_ENABLED is off on the API, so Settings is exactly as before. Display only: on = failed calls
 * (every language), WhatsApp messages and emails show the help box; off = hidden. Applies at once, no restart.
 */
export function FailureHelpSection({ isAdmin }: { isAdmin: boolean }) {
  const qc = useQueryClient();
  const config = useQuery({
    queryKey: FAILURE_HELP_QUERY,
    queryFn: () => api<{ failureHelp?: boolean; failureHelpSwitch?: boolean; failureHelpOn?: boolean }>("/api/settings/config"),
    staleTime: 5 * 60_000,
    retry: false,
  });
  const save = useMutation({
    mutationFn: (on: boolean) =>
      api<{ on: boolean }>("/api/settings/failure-help", {
        method: "PUT",
        json: { on },
        notify: on ? "“Why it failed” help is on" : "“Why it failed” help is off",
      }),
    onSuccess: () => qc.invalidateQueries({ queryKey: FAILURE_HELP_QUERY }),
  });

  if (config.data?.failureHelpSwitch !== true) return null;
  const on = config.data.failureHelpOn === true;

  return (
    <section className="settings-section">
      <h2 className="settings-heading">“Why it failed” help</h2>
      <div className="settings-card space-y-3">
        <div className="flex items-start justify-between gap-4">
          <div className="space-y-1">
            <p className="font-medium text-ink">{SWITCH_LABEL}</p>
            <p className="text-sm text-slate-550">
              {on
                ? "On: failed AI calls (every language), WhatsApp messages and emails show the reason, the likely cause, steps to fix it, who fixes it and retry advice."
                : "Off: failed items show only their error, as before."}{" "}
              Display only: nothing is sent and no status changes.
            </p>
            {!isAdmin && <p className="text-xs text-slate-550">Only admins can change this.</p>}
          </div>
          <Switch on={on} label={SWITCH_LABEL} disabled={!isAdmin || save.isPending} onChange={(next) => save.mutate(next)} />
        </div>
        {save.error && <ErrorNote error={save.error} />}
      </div>
    </section>
  );
}

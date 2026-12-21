// Settings → Interested leads → Full auto (Phase D, 0061; admins only). Shown when the API carries Full auto's settings:
// the PAUSED banner with Resume (and a manual Pause), test mode (on by default; turning it off asks for a
// confirmation), the test allowlist (at most 20 numbers), the auto daily cap (default 20, never above WhatsApp's
// limit) and the 0.85 confidence floor. Each industry's auto-send switch is on WhatsApp follow-ups → Templates.
// AutoStages.tsx has the call-stage boxes, the random delay and test mode (0067). PUT /auto/settings, POST /auto/pause, POST /auto/resume.

import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { api } from "../../lib/api";
import { INTERESTED_LEADS_API, INTERESTED_LEADS_KEY, INTERESTED_LEADS_PATH, type Settings } from "../../lib/interestedLeads";
import { useConfirm } from "../confirm";
import { HoldNote } from "../followups/Hold";
import { ErrorNote } from "../ui";
import { RandomDelay, StageBoxes, TestMode } from "./AutoStages";

function useSaveAuto() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (b: Record<string, unknown>) => api<Settings>(`${INTERESTED_LEADS_API}/auto/settings`, { method: "PUT", json: b, notify: "Full auto settings saved" }),
    onSettled: () => void qc.invalidateQueries({ queryKey: INTERESTED_LEADS_KEY }),
  });
}

/** Without Full auto: test mode alone, because it also holds what a person sends (0067). */
export function TestModePanel({ s }: { s: Settings }) {
  const save = useSaveAuto();
  return (
    <fieldset className="space-y-3 rounded-lg border border-line px-4 py-3" data-testid="il-test-only">
      <legend className="px-1 text-sm font-semibold text-ink">Test mode</legend>
      <TestMode s={s} pending={save.isPending} save={save.mutate} />
      {save.error ? <ErrorNote error={save.error} /> : null}
    </fieldset>
  );
}

export function FullAutoPanel({ s }: { s: Settings }) {
  const qc = useQueryClient();
  const confirm = useConfirm();
  const [cap, setCap] = useState(String(s.autoDailyCap ?? 20));
  useEffect(() => setCap(String(s.autoDailyCap ?? 20)), [s.autoDailyCap]);
  const refresh = () => void qc.invalidateQueries({ queryKey: INTERESTED_LEADS_KEY });
  const save = useSaveAuto();
  const pause = useMutation({
    mutationFn: () => api(`${INTERESTED_LEADS_API}/auto/pause`, { method: "POST", json: {}, notify: "Full auto paused" }),
    onSettled: refresh,
  });
  const resume = useMutation({
    mutationFn: () => api<Settings>(`${INTERESTED_LEADS_API}/auto/resume`, { method: "POST", notify: "Full auto resumed" }),
    onSettled: refresh,
  });
  const limit = s.whatsappLimit?.perDay ?? null;
  const capMax = Math.min(200, limit ?? 200);
  const fullAuto = s.mode === "full_auto";
  const group = { s, pending: save.isPending, save: save.mutate };

  return (
    <fieldset className="space-y-3 rounded-lg border border-line px-4 py-3" data-testid="il-full-auto">
      <legend className="px-1 text-sm font-semibold text-ink">Full auto</legend>
      <HoldNote hold={s.hold} className="" />
      {s.paused ? (
        <div role="alert" className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-crit-line bg-crit-soft/40 px-3 py-2" data-testid="il-paused">
          <p className="text-sm text-ink">
            <strong>Full auto is PAUSED</strong>: {s.paused.reason ?? ""} ({s.paused.byEmail ? `by ${s.paused.byEmail}` : "automatically"}, {new Date(s.paused.at).toLocaleString()}). Nothing is sent
            automatically until an admin resumes it.
          </p>
          <button
            type="button"
            className="btn-primary"
            disabled={resume.isPending}
            onClick={async () => {
              if (await confirm({ title: "Resume Full auto?", body: "Check the reason above first. Full auto starts sending again at its next check (pause counts restart from now).", confirmText: "Resume" })) resume.mutate();
            }}
          >
            Resume
          </button>
        </div>
      ) : fullAuto ? (
        <div className="flex flex-wrap items-center justify-between gap-3">
          <p className="text-sm text-ink">Full auto is running{s.testMode ? " in TEST MODE (only the allowlist below is sent)" : ""}.</p>
          <button
            type="button"
            className="btn-ghost"
            disabled={pause.isPending}
            onClick={async () => {
              if (await confirm({ title: "Pause Full auto?", body: "Full auto stops sending and its messages still waiting in the queue are cancelled (their leads go to Needs review). A person's sends are not affected.", confirmText: "Pause", tone: "danger" }))
                pause.mutate();
            }}
          >
            Pause Full auto
          </button>
        </div>
      ) : null}

      <p className="text-xs text-slate-600">
        Full auto never sends below a confidence of <strong>{(s.fullAutoMinThreshold ?? 0.85).toFixed(2)}</strong> (the threshold above applies when it is higher; manual sends keep the threshold above). It sends only
        for industries whose <strong>Auto-send</strong> switch is on, on{" "}
        <Link className="font-medium text-accent-ink underline" to={INTERESTED_LEADS_PATH}>
          WhatsApp follow-ups → Templates
        </Link>{" "}
        (all off by default), never a template with a location, image, video, document or variable header, and it pauses on a WhatsApp quality rating of Yellow or Red. Check what it did on the{" "}
        <strong>Auto-sent</strong> tab.
      </p>

      <div className="grid gap-4 sm:grid-cols-2">
        <TestMode {...group} />
        <div>
          <label className="label" htmlFor="il-auto-cap">
            Auto daily cap
          </label>
          <input id="il-auto-cap" type="number" className="input" min={1} max={capMax} step={1} value={cap} onChange={(e) => setCap(e.target.value)} />
          <p className="mt-1 text-xs text-slate-550">Default 20, maximum {capMax}. Manual and auto sends together also stay under the daily send cap above.</p>
          <button type="button" className="btn-ghost mt-1" disabled={save.isPending} onClick={() => save.mutate({ autoDailyCap: Number(cap) })}>
            Save auto cap
          </button>
        </div>
      </div>
      <StageBoxes {...group} />
      <RandomDelay {...group} />
      {save.error ? <ErrorNote error={save.error} /> : null}
      {pause.error ? <ErrorNote error={pause.error} /> : null}
      {resume.error ? <ErrorNote error={resume.error} /> : null}
    </fieldset>
  );
}

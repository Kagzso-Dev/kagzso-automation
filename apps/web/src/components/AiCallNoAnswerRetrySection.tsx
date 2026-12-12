import { useEffect, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  AI_CALL_NO_ANSWER_LIMITS,
  aiCallNoAnswerRetryInput,
  noAnswerMovedByLimit,
  type AiCallNoAnswerRetryView,
} from "@dispatch/shared";
import { api } from "../lib/api";
import { useAiCallsConfig } from "../lib/aiCalls";
import { useConfirm } from "./confirm";
import { ErrorNote, Spinner } from "./ui";

export const NO_ANSWER_RETRY_QUERY = ["ai-call-no-answer-retry"] as const;
const L = AI_CALL_NO_ANSWER_LIMITS;
type Saved = AiCallNoAnswerRetryView & { moved: number };

/**
 * Settings → No answer retry (admins; every call language; hidden while AI calls are off). Attempts before a No answer
 * customer moves to Not interested (0 = off) and hours between attempts. Saved in the Setting table, applies at once;
 * "Use .env values" removes the saved values. Lowering the limit closes the No answer customers already at or past it,
 * so the admin is asked first with the exact number.
 */
export function AiCallNoAnswerRetrySection() {
  const qc = useQueryClient();
  const confirm = useConfirm();
  const calls = useAiCallsConfig();
  const view = useQuery({
    queryKey: NO_ANSWER_RETRY_QUERY,
    queryFn: () => api<AiCallNoAnswerRetryView>("/api/settings/ai-call-no-answer-retry"),
    retry: false,
  });
  const v = view.data;

  const [attempts, setAttempts] = useState("");
  const [gap, setGap] = useState("");
  const [dirty, setDirty] = useState(false);
  useEffect(() => {
    if (v) {
      setAttempts(String(v.maxAttempts));
      setGap(String(v.gapHours));
      setDirty(false);
    }
  }, [v?.maxAttempts, v?.gapHours, v?.source]); // eslint-disable-line react-hooks/exhaustive-deps

  const num = (s: string) => (s.trim() === "" ? NaN : Number(s));
  const parsed = aiCallNoAnswerRetryInput.safeParse({ maxAttempts: num(attempts), gapHours: num(gap) });
  const inputError = dirty && !parsed.success ? parsed.error.issues[0]?.message : undefined;

  const onSaved = (r: Saved) => {
    qc.setQueryData(NO_ANSWER_RETRY_QUERY, r);
    void qc.invalidateQueries({ queryKey: ["ai-call-customers"] });
    setDirty(false);
  };
  const save = useMutation({
    mutationFn: (body: { maxAttempts: number; gapHours: number }) =>
      api<Saved>("/api/settings/ai-call-no-answer-retry", {
        method: "PUT",
        json: body,
        notify: body.maxAttempts === 0 ? "No answer retry is off" : "No answer retry saved",
      }),
    onSuccess: onSaved,
  });
  const reset = useMutation({
    mutationFn: () =>
      api<Saved>("/api/settings/ai-call-no-answer-retry", { method: "DELETE", notify: "No answer retry uses the .env values" }),
    onSuccess: onSaved,
  });
  const busy = save.isPending || reset.isPending;
  const lastMoved = (save.data ?? reset.data)?.moved ?? 0;

  /** Ask first when the new limit closes No answer customers already at or past it. */
  async function confirmClosing(newMax: number): Promise<boolean> {
    if (!v) return false;
    const lowered = newMax > 0 && (v.maxAttempts === 0 || newMax < v.maxAttempts);
    const n = lowered ? noAnswerMovedByLimit(v.noAnswerByCount, newMax) : 0;
    if (n === 0) return true;
    return confirm({
      title: `Move ${n.toLocaleString()} customer${n === 1 ? "" : "s"} to Not interested?`,
      body: `${n.toLocaleString()} No answer customer${n === 1 ? " has" : "s have"} ${newMax} or more no-answers already. With a limit of ${newMax} they move to Not interested now (“No answer after ${newMax} attempts”) and are not called again unless an admin changes their stage.`,
      confirmText: "Save and move them",
      tone: "danger",
    });
  }

  if (calls.data && !calls.data.enabled) return null; // AI calls are off: nothing is called

  return (
    <section className="settings-section">
      <h2 className="settings-heading">No answer retry (AI calls)</h2>
      <div className="settings-card space-y-4">
        <p className="text-slate-550">
          A customer whose call ends as no answer, busy or voicemail stays pending for the scheduled calls, like a new customer,
          until it reaches the attempt limit. Then it moves to Not interested. Every call language uses the same values. A failed
          call is not counted. 0 attempts = off: No answer customers are not retried by the schedule.
        </p>

        {!v ? (
          view.isLoading ? <Spinner /> : view.error ? <ErrorNote error={view.error} /> : null
        ) : (
          <>
            <form
              className="flex flex-wrap items-end gap-3"
              onSubmit={async (e) => {
                e.preventDefault();
                if (parsed.success && (await confirmClosing(parsed.data.maxAttempts))) save.mutate(parsed.data);
              }}
            >
              <div>
                <label className="label" htmlFor="no-answer-attempts">
                  Attempts before Not interested
                </label>
                <input
                  id="no-answer-attempts"
                  className="input w-36"
                  type="number"
                  min={L.maxAttempts.min}
                  max={L.maxAttempts.max}
                  step={1}
                  value={attempts}
                  disabled={busy}
                  onChange={(e) => {
                    setAttempts(e.target.value);
                    setDirty(true);
                  }}
                />
              </div>
              <div>
                <label className="label" htmlFor="no-answer-gap">
                  Hours between attempts
                </label>
                <input
                  id="no-answer-gap"
                  className="input w-36"
                  type="number"
                  min={L.gapHours.min}
                  max={L.gapHours.max}
                  step={1}
                  value={gap}
                  disabled={busy || num(attempts) === 0}
                  onChange={(e) => {
                    setGap(e.target.value);
                    setDirty(true);
                  }}
                />
              </div>
              <button className="btn-primary settings-btn" disabled={!dirty || !parsed.success || busy}>
                {save.isPending ? "Saving…" : "Save"}
              </button>
              <button
                type="button"
                className="btn-ghost settings-btn"
                disabled={busy || v.source === "env"}
                onClick={async () => {
                  if (await confirmClosing(v.env.maxAttempts)) reset.mutate();
                }}
              >
                Use .env values ({v.env.maxAttempts} attempts, {v.env.gapHours} h)
              </button>
            </form>
            <p className="text-xs text-slate-550">
              {v.maxAttempts === 0
                ? "Off now."
                : `Now: ${v.maxAttempts} attempts, ${v.gapHours} hour${v.gapHours === 1 ? "" : "s"} apart.`}{" "}
              {v.source === "settings" ? "Saved here (overrides .env)." : "From .env (nothing saved here)."} Applies at once, no restart.
              {!busy && lastMoved > 0 && ` ${lastMoved.toLocaleString()} moved to Not interested.`}
            </p>
          </>
        )}

        {inputError && (
          <p className="text-xs font-semibold text-crit" role="alert">
            {inputError}
          </p>
        )}
        {save.error && <ErrorNote error={save.error} />}
        {reset.error && <ErrorNote error={reset.error} />}
      </div>
    </section>
  );
}

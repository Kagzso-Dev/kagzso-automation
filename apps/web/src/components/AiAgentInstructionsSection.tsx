import { useEffect, useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { AI_AGENT_INSTRUCTIONS_LIMITS, AI_AGENT_INSTRUCTIONS_MAX, aiAgentInstructionsSettingInput } from "@dispatch/shared";
import { api } from "../lib/api";
import { useAiCallsConfig, type AiCallsConfig } from "../lib/aiCalls";
import { ErrorNote, Spinner } from "./ui";

const n = (v: number) => v.toLocaleString("en-US");

/**
 * Settings → AI agent instructions length (admins; shown with the other AI sections, hidden while AI calls are off).
 * The most characters an AI agent's instructions box takes, in every agent language. Saved in the Setting table
 * (PUT /api/settings/ai-agent-instructions); read back through GET /api/ai-calls/config, which the agent form uses.
 */
export function AiAgentInstructionsSection() {
  const qc = useQueryClient();
  const config = useAiCallsConfig();
  const limit = config.data?.aiAgentInstructions;
  const min = limit?.min ?? AI_AGENT_INSTRUCTIONS_LIMITS.min;
  const ceiling = limit?.ceiling ?? AI_AGENT_INSTRUCTIONS_LIMITS.max;
  const fallback = limit?.default ?? AI_AGENT_INSTRUCTIONS_MAX;
  const current = limit?.max;

  const [value, setValue] = useState("");
  const [dirty, setDirty] = useState(false);
  useEffect(() => {
    if (current !== undefined) {
      setValue(String(current));
      setDirty(false);
    }
  }, [current]);

  const parsed = aiAgentInstructionsSettingInput.safeParse({ maxChars: value.trim() === "" ? NaN : Number(value) });
  const inputError = dirty && !parsed.success ? parsed.error.issues[0]?.message : undefined;

  const save = useMutation({
    mutationFn: (maxChars: number) =>
      api<{ maxChars: number }>("/api/settings/ai-agent-instructions", { method: "PUT", json: { maxChars } }),
    onSuccess: (v) => {
      qc.setQueryData<AiCallsConfig>(["ai-calls-config"], (c) =>
        c ? { ...c, aiAgentInstructions: { ...(c.aiAgentInstructions ?? { min, ceiling, default: fallback }), max: v.maxChars } } : c,
      );
      void qc.invalidateQueries({ queryKey: ["ai-calls-config"] });
      setDirty(false);
    },
  });

  if (config.data && !config.data.enabled) return null; // AI calls are off: no AI agents to limit

  return (
    <section className="settings-section">
      <h2 className="settings-heading">AI agent instructions length</h2>
      <div className="settings-card space-y-4">
        <p className="text-slate-550">
          The most characters the AI Conversation Instructions box takes in English, Tamil, Hindi and Kannada agents:{" "}
          {n(min)} to {n(ceiling)}, default {n(fallback)}. Lowering it never shortens or unpublishes an agent: one that is already
          longer keeps calling and publishing as it is, and its other settings still save, but its instructions can only be changed
          once they are within the limit.
        </p>

        {!limit ? (
          config.isLoading ? <Spinner /> : <p className="text-xs text-slate-550">Not available from this API version.</p>
        ) : (
          <form
            className="flex flex-wrap items-end gap-3"
            onSubmit={(e) => {
              e.preventDefault();
              if (parsed.success) save.mutate(parsed.data.maxChars);
            }}
          >
            <div>
              <label className="label" htmlFor="ai-agent-instructions-max">
                Maximum characters
              </label>
              <input
                id="ai-agent-instructions-max"
                className="input w-36"
                type="number"
                min={min}
                max={ceiling}
                step={1}
                value={value}
                disabled={save.isPending}
                aria-invalid={!!inputError}
                onChange={(e) => {
                  setValue(e.target.value);
                  setDirty(true);
                }}
              />
            </div>
            <button className="btn-primary settings-btn" disabled={!dirty || !parsed.success || save.isPending}>
              {save.isPending ? "Saving…" : "Save"}
            </button>
            <button
              type="button"
              className="btn-ghost settings-btn"
              disabled={save.isPending || current === fallback}
              onClick={() => save.mutate(fallback)}
            >
              Use default ({n(fallback)})
            </button>
            {save.isSuccess && !dirty && <span className="text-ok">Saved.</span>}
          </form>
        )}

        {inputError && (
          <p className="text-xs font-semibold text-crit" role="alert">
            {inputError}
          </p>
        )}
        {save.error && <ErrorNote error={save.error} />}
      </div>
    </section>
  );
}

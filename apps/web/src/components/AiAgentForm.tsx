import { useEffect, useRef, useState, type ReactNode } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import {
  AI_AGENT_CALL_LINE_DEFAULTS,
  AI_AGENT_CALL_LINE_KEYS,
  AI_AGENT_CALL_LINE_LABELS,
  AI_AGENT_CALL_LINE_MAX,
  aiAgentCallLineIssue,
  aiAgentCallLinesSupported,
  AI_AGENT_DEFAULT_VOICE,
  AI_AGENT_DEFAULTS,
  AI_AGENT_DURATION_LIMITS,
  AI_AGENT_GENDER_LABELS,
  AI_AGENT_GENDERS,
  AI_AGENT_INSTRUCTIONS_MAX,
  AI_AGENT_MALE_EXECUTIVE_NAME,
  AI_AGENT_OBJECTIVE_MAX,
  AI_AGENT_PERSONALITIES,
  AI_AGENT_PERSONALITY_LABELS,
  AI_AGENT_IDENTITY_PARTS,
  AI_AGENT_IDENTITY_TEXT_KEYS,
  AI_AGENT_IDENTITY_TEXT_LABELS,
  AI_AGENT_IDENTITY_TEXT_MAX,
  aiAgentIdentityOpening,
  AI_CALL_LANGUAGE_NAMES,
  aiAgentInput,
  aiAgentInstructionsIssue,
  sameAiAgentInstructions,
  aiAgentPureLanguageSupported,
  aiAgentLanguageSupported,
  femaleNameForMaleVoice,
  instructionPlaceholders,
  type AiAgentInput,
  type AiAgentView,
  type AiCallLanguage,
  type VoiceTuningSetting,
} from "@dispatch/shared";
import { api } from "../lib/api";
import { useAiCallLanguage } from "../lib/aiCallLanguage";
import { AGENT_QUERY_KEYS } from "../lib/aiAgents";
import { callFlowsHidden, useAiCallsConfig } from "../lib/aiCalls";
import { useCallFlowCatalog, useCallFlows } from "../lib/callFlows";
import { agentDefaultVoice, AiAgentVoice } from "./AiAgentVoice";
import { PhoneInput, phoneInputOk } from "./PhoneInput";
import { useConfirm } from "./confirm";
import { useToast } from "./toast";
import { ErrorNote } from "./ui";

type Form = Required<
  Omit<
    AiAgentInput,
    // Retired: an agent's calls use each contact's own business (Voicecall Contact).
    | "categoryId"
    | "customCategory"
    | "industryId"
    | "customIndustry"
    | "businessName"
    | "contactName"
    | "contactPhone"
    | "callbackNumber"
    | "guidedFlowId"
    | "voiceId"
    | "replySpeed"
  >
> & {
  /** "" = no voice picked (the voice backend's default voice). */
  voiceId: string;
  contactName: string;
  contactPhone: string;
  callbackNumber: string;
  guidedFlowId: string;
  /** null = Use Settings; else a preset or Manual waits (always sent as the whole setting). */
  replySpeed: VoiceTuningSetting | null;
};

function initial(a: AiAgentView | null, autonomousOk: boolean, language: AiCallLanguage): Form {
  return {
    name: a?.name ?? "",
    mode: a?.mode ?? (autonomousOk ? "autonomous" : "guided"),
    objective: a?.objective ?? "",
    contactName: a?.contactName ?? "",
    contactGender: a?.contactGender ?? AI_AGENT_DEFAULTS.contactGender,
    contactPhone: a?.contactPhone ?? "",
    executiveName: a?.executiveName ?? AI_AGENT_DEFAULTS.executiveName,
    companyName: a?.companyName ?? AI_AGENT_DEFAULTS.companyName,
    callbackNumber: a?.callbackNumber ?? "",
    personality: a?.personality ?? AI_AGENT_DEFAULTS.personality,
    // A new agent starts with an empty box in every language (no built-in instructions); an existing one keeps its own.
    instructions: a?.instructions ?? "",
    targetDurationSec: a?.targetDurationSec ?? AI_AGENT_DEFAULTS.targetDurationSec,
    maxDurationSec: a?.maxDurationSec ?? AI_AGENT_DEFAULTS.maxDurationSec,
    guidedFlowId: a?.guidedFlowId ?? "",
    // An existing agent keeps its own voice (none = as before); a new one starts with the language's default voice.
    voiceId: a ? (a.voiceId ?? "") : (AI_AGENT_DEFAULT_VOICE[language] ?? ""),
    voiceSpeed: a?.voiceSpeed ?? AI_AGENT_DEFAULTS.voiceSpeed,
    replySpeed: a?.replySpeed ?? null,
    identityOpening: a?.identityOpening ?? false,
    pureLanguage: a?.pureLanguage ?? false,
    // Tamil: the agent's own fixed lines; blank = the default (shown as the placeholder).
    callLines: a?.callLines ?? {},
    // Tamil: the identity opening's own greeting / question; blank = the built-in part (shown as the placeholder).
    identityText: a?.identityText ?? {},
  };
}

/**
 * When a call says each of the agent's fixed lines. Spoken by the voice backend under TAMIL_AGENT_ONLY; until then the
 * AI says these moments in its own words, as before.
 */
const CALL_LINE_HELP: Record<(typeof AI_AGENT_CALL_LINE_KEYS)[number], string> = {
  dncReply: "Said when the customer asks not to be called again. The system always ends the call and records do-not-call, whatever this says.",
  silenceReprompt: "Said once when the customer is silent.",
  silenceClosing: "Said when the customer is still silent; the call then ends.",
  unheard: "Said when the customer's words did not come through (speech recognition failed).",
  failureClose: "Said when the AI itself fails (a technical problem); the call then ends.",
};

const fmt = (sec: number) => (sec % 60 ? `${Math.floor(sec / 60)} min ${sec % 60} s` : `${sec / 60} min`);

/** Languages whose NEW agents are Autonomous only (2026-11-28: Tamil). An existing agent, Guided or not, keeps both. */
const NEW_AGENTS_AUTONOMOUS_ONLY: readonly AiCallLanguage[] = ["ta"];

/** The agent's settings (create or edit). Saving never publishes: an autonomous agent is published from its own tab. */
export function AiAgentForm({ agent, onCreated }: { agent: AiAgentView | null; onCreated: (id: string) => void }) {
  const language = useAiCallLanguage();
  const autonomousOk = aiAgentLanguageSupported(language);
  const qc = useQueryClient();
  const toast = useToast();
  const confirm = useConfirm();
  const flows = useCallFlows(true, language);
  const [f, setF] = useState<Form>(() => initial(agent, autonomousOk, language));
  const set = <K extends keyof Form>(k: K, v: Form[K]) => setF((p) => ({ ...p, [k]: v }));
  // A new agent starts with its language's default voice as the voice backend lists it: the backend's female cloned
  // voice (SARVAM_TTS_VOICE_<LANG>_FEMALE) once the voices are known, unless a voice was already picked here.
  const offeredVoices = useCallFlowCatalog(language).data?.voices;
  const startVoice = agent ? undefined : agentDefaultVoice(language, offeredVoices);
  const voicePicked = useRef(false);
  useEffect(() => {
    if (startVoice && !voicePicked.current) setF((p) => (p.voiceId === startVoice ? p : { ...p, voiceId: startVoice }));
  }, [startVoice]);

  const published = (flows.data?.items ?? []).filter((x) => x.published);
  // HIDE_TAMIL_CALL_FLOWS / HIDE_ENGLISH_CALL_FLOWS: no Guided mode for a Tamil / English agent, except one that is
  // Guided already (never converted here).
  const callsConfig = useAiCallsConfig();
  const guidedHidden = callFlowsHidden(language, callsConfig.data) && agent?.mode !== "guided";
  const autonomousOnly = autonomousOk && ((!agent && NEW_AGENTS_AUTONOMOUS_ONLY.includes(language)) || guidedHidden);
  const callLinesOn = aiAgentCallLinesSupported(language);
  const identityParts = AI_AGENT_IDENTITY_PARTS[language];
  const lineDefaults = AI_AGENT_CALL_LINE_DEFAULTS[language];
  const modes = autonomousOnly ? (["autonomous"] as const) : (["autonomous", "guided"] as const);
  // A male AI Voice with a known female executive name (the default Thaara, Sara, Nila): flagged at the name too.
  const voiceGender = offeredVoices?.find((v) => v.id === f.voiceId)?.gender;
  const nameMismatch = f.mode === "autonomous" && femaleNameForMaleVoice(f.executiveName, voiceGender);
  // Settings → AI agent instructions length (the default until the config arrives, or from an older API). Saved text
  // left exactly as it is always saves, as the API allows: an agent saved under a higher limit keeps working.
  const instructionsMax = callsConfig.data?.aiAgentInstructions?.max ?? AI_AGENT_INSTRUCTIONS_MAX;
  const instructionsOver = f.instructions.length > instructionsMax;
  const instructionsUnchanged = !!agent && sameAiAgentInstructions(f.instructions, agent.instructions);
  const instructionsIssue = instructionsUnchanged ? undefined : aiAgentInstructionsIssue(f.instructions, instructionsMax);

  const body: AiAgentInput = {
    ...f,
    contactName: f.contactName.trim() || null,
    contactPhone: f.contactPhone || null,
    callbackNumber: f.callbackNumber || null,
    guidedFlowId: f.mode === "guided" ? f.guidedFlowId || null : null,
    // Guided agents call with their Call Flow's own voice: their saved voice (if any) is left as it is.
    voiceId: f.mode === "autonomous" ? f.voiceId || null : undefined,
    // Likewise the speed; a guided agent doesn't show it, so a speed typed before switching can't block saving.
    voiceSpeed: f.mode === "autonomous" ? f.voiceSpeed : (agent?.voiceSpeed ?? AI_AGENT_DEFAULTS.voiceSpeed),
    replySpeed: f.mode === "autonomous" ? f.replySpeed : (agent?.replySpeed ?? null),
    identityOpening: f.mode === "autonomous" ? f.identityOpening : (agent?.identityOpening ?? false),
    pureLanguage: f.mode === "autonomous" ? f.pureLanguage : (agent?.pureLanguage ?? false),
    // Only a language that has them; a Guided agent leaves its saved lines as they are.
    callLines: callLinesOn && f.mode === "autonomous" ? f.callLines : undefined,
    // Likewise the identity opening's text (only a language with an identity opening).
    identityText: identityParts && f.mode === "autonomous" ? f.identityText : undefined,
  };
  const check = aiAgentInput.safeParse(body);
  const fieldError = (k: string) => (!check.success ? check.error.issues.find((i) => i.path[0] === k)?.message : undefined);
  // The line's script follows the agent's language (aiAgentInput can't know it): Tamil script, or English letters.
  const lineScriptError = (k: (typeof AI_AGENT_CALL_LINE_KEYS)[number]) =>
    callLinesOn && f.mode === "autonomous" ? aiAgentCallLineIssue(f.callLines[k] ?? "", language === "en" ? "en" : "ta") ?? undefined : undefined;
  const lineError = (k: (typeof AI_AGENT_CALL_LINE_KEYS)[number]) =>
    (!check.success ? check.error.issues.find((i) => i.path[0] === "callLines" && i.path[1] === k)?.message : undefined) ??
    lineScriptError(k);
  const linesOk = AI_AGENT_CALL_LINE_KEYS.every((k) => !lineScriptError(k));
  const phonesOk = phoneInputOk(f.contactPhone) && phoneInputOk(f.callbackNumber);
  // Tamil agents: "{agent_name}" and the like are read by the AI as written (the box fills nothing), so saving waits.
  const placeholders = language === "ta" && f.mode === "autonomous" ? instructionPlaceholders(f.instructions) : [];
  // The identity opening as the agent would say it (only a language that has one shows the switch).
  const identityLine = aiAgentIdentityOpening(language, f.identityText)
    ?.replaceAll("{agent}", f.executiveName.trim() || "…")
    .replaceAll("{company}", f.companyName.trim() || "…")
    .replace(/\{\{\s*time_greeting\s*\}\}/g, "Good morning")
    .replace(/\{\{\s*title_to_use\s*\}\}/g, "Sir")
    .replace(/\{\{\s*customer_name\s*\}\}/g, "Kumar");
  const identityError = (k: string) =>
    !check.success ? check.error.issues.find((i) => i.path[0] === "identityText" && i.path[1] === k)?.message : undefined;

  const save = useMutation({
    mutationFn: () =>
      agent
        ? api<AiAgentView>(`/api/ai-agents/${agent.id}`, { method: "PUT", json: { agent: body } })
        : api<AiAgentView>("/api/ai-agents", { method: "POST", json: { language, agent: body } }),
    onSuccess: (saved) => {
      AGENT_QUERY_KEYS.forEach((k) => void qc.invalidateQueries({ queryKey: [...k] }));
      toast.success(agent ? "AI agent saved" : "AI agent created", [
        saved.mode === "autonomous" ? "Add knowledge, then preview and publish it." : "It calls with its Call Flow.",
      ]);
      if (!agent) onCreated(saved.id);
    },
  });

  const archive = useMutation({
    mutationFn: () => api(`/api/ai-agents/${agent!.id}`, { method: "DELETE" }),
    onSuccess: () => AGENT_QUERY_KEYS.forEach((k) => void qc.invalidateQueries({ queryKey: [...k] })),
  });

  return (
    <div className="max-w-4xl space-y-5 text-sm">
      <Section title="Conversation mode">
        <div className="flex flex-wrap gap-2">
          {modes.map((m) => (
            <button
              key={m}
              type="button"
              disabled={m === "autonomous" && !autonomousOk}
              onClick={() => set("mode", m)}
              className={`rounded-lg border px-3 py-2 text-left ${f.mode === m ? "border-accent bg-tint font-semibold" : "border-line"} disabled:opacity-50`}
            >
              {m === "autonomous" ? "Autonomous AI conversation" : "Guided (existing Call Flow)"}
              <span className="block text-xs font-normal text-slate-550">
                {m === "autonomous"
                  ? "The AI leads the conversation from each contact's business and the customer's answers."
                  : "Calls with a published Call Flow exactly as it is (Nila, Follow-up, Executive or a copy)."}
              </span>
            </button>
          ))}
        </div>
        {!autonomousOk && (
          <p className="mt-2 text-xs text-warn">Autonomous agents have no reviewed opening lines in {AI_CALL_LANGUAGE_NAMES[language]} yet.</p>
        )}
        {autonomousOnly && (
          <p className="mt-2 text-xs text-slate-550">
            New {AI_CALL_LANGUAGE_NAMES[language]} agents are Autonomous. To call with a Call Flow, pick it on the Voicecall Contacts page.
          </p>
        )}
      </Section>

      <Section title="Agent">
        <Field label="Agent name (for your list)" error={fieldError("name")}>
          <input className="input" maxLength={100} value={f.name} onChange={(e) => set("name", e.target.value)} placeholder="e.g. ABC Hospital — Thaara" />
        </Field>
      </Section>

      {f.mode === "guided" ? (
        <Section title="Call Flow">
          <Field label="Published Call Flow of this language" error={fieldError("guidedFlowId")}>
            <select className="input" value={f.guidedFlowId} onChange={(e) => set("guidedFlowId", e.target.value)}>
              <option value="">Pick a Call Flow…</option>
              {published.map((x) => (
                <option key={x.id} value={x.id}>
                  {x.name} · live v{x.published!.version}
                </option>
              ))}
            </select>
          </Field>
          <ContactFields f={f} set={set} />
        </Section>
      ) : (
        <>
          <Section title="Objective">
            <Field label="Calling objective" error={fieldError("objective")}>
              <textarea
                className="input min-h-[70px]"
                maxLength={AI_AGENT_OBJECTIVE_MAX}
                value={f.objective}
                onChange={(e) => set("objective", e.target.value)}
                placeholder="e.g. Introduce our AI and automation solutions and find out whether they'd like a follow-up from our team."
              />
            </Field>
            <p className="text-xs text-slate-550">
              The AI uses each contact's Business from Voicecall Contact. When a contact has none, it asks what business they run and adapts.
            </p>
          </Section>

          <Section title="Contact">
            <ContactFields f={f} set={set} />
            <p className="text-xs text-slate-550">
              Entered details are never treated as verified: the AI asks for the contact by name and handles a different person politely.
            </p>
          </Section>

          <Section title="AI executive">
            <div className="grid gap-3 sm:grid-cols-2">
              <Field label="AI executive name" error={fieldError("executiveName")}>
                <input className="input" maxLength={40} value={f.executiveName} onChange={(e) => set("executiveName", e.target.value)} />
                {nameMismatch && (
                  <p className="mt-1 text-xs font-semibold text-warn">
                    The AI Voice below is male: give it a male name, e.g. {AI_AGENT_MALE_EXECUTIVE_NAME}.
                  </p>
                )}
              </Field>
              <Field label="Calling on behalf of (company)" error={fieldError("companyName")}>
                <input className="input" maxLength={100} value={f.companyName} onChange={(e) => set("companyName", e.target.value)} />
              </Field>
              <Field label="Company callback number (optional)">
                <PhoneInput value={f.callbackNumber} onChange={(v) => set("callbackNumber", v)} />
              </Field>
              <Field label="Speaking personality">
                <select className="input" value={f.personality} onChange={(e) => set("personality", e.target.value as Form["personality"])}>
                  {AI_AGENT_PERSONALITIES.map((p) => (
                    <option key={p} value={p}>
                      {AI_AGENT_PERSONALITY_LABELS[p]}
                    </option>
                  ))}
                </select>
              </Field>
              <Field label="Language">
                <div className="input bg-surface-muted text-slate-550">{AI_CALL_LANGUAGE_NAMES[language]} (this section's voice backend)</div>
              </Field>
            </div>
            <p className="text-xs text-slate-550">The callback number is only given when the customer asks how to reach the company or wants details the AI doesn't have.</p>
          </Section>

          <Section title="AI Voice">
            <AiAgentVoice
              language={language}
              value={f.voiceId}
              onChange={(v) => {
                voicePicked.current = true;
                set("voiceId", v);
              }}
              speed={f.voiceSpeed}
              onSpeedChange={(v) => set("voiceSpeed", v)}
              speedError={fieldError("voiceSpeed")}
              replySpeed={f.replySpeed}
              onReplySpeedChange={(v) => set("replySpeed", v)}
              executiveName={f.executiveName}
              onExecutiveNameChange={(v) => set("executiveName", v)}
            />
          </Section>

          <Section title="Call settings">
            <div className="grid gap-3 sm:grid-cols-2">
              <Field label={`Target duration (${fmt(f.targetDurationSec)})`} error={fieldError("targetDurationSec")}>
                <input
                  type="range"
                  className="w-full"
                  min={AI_AGENT_DURATION_LIMITS.minTarget}
                  max={AI_AGENT_DURATION_LIMITS.maxTarget}
                  step={5}
                  value={f.targetDurationSec}
                  onChange={(e) => set("targetDurationSec", Number(e.target.value))}
                />
              </Field>
              <Field label={`Maximum duration (${fmt(f.maxDurationSec)}, hard stop)`}>
                <MaxDuration language={language} value={f.maxDurationSec} onChange={(v) => set("maxDurationSec", v)} error={fieldError("maxDurationSec")} />
              </Field>
            </div>
            <p className="text-xs text-slate-550">
              After the target the AI moves to a polite close (never cutting the customer off); the phone system ends the call at the maximum. A
              customer who is busy, refuses or asks not to be called again ends the call at once, and do-not-call is always enforced by the system.
            </p>
            {identityLine && (
              <label className="flex items-start gap-2 text-sm">
                <input
                  type="checkbox"
                  className="mt-1"
                  checked={f.identityOpening}
                  onChange={(e) => set("identityOpening", e.target.checked)}
                />
                <span>
                  <span className="font-medium">Open every call with the fixed identity greeting</span>
                  <span className="block text-xs text-slate-550">
                    Said word for word, e.g. “{identityLine}” Good morning / afternoon / evening follows India time; Sir or Madam follows the
                    contact&apos;s gender, never guessed from the name (not specified: Sir, or no title at all on the{" "}
                    {AI_CALL_LANGUAGE_NAMES[language]} agent-only backend). Without a customer name the question is left out. The AI never repeats the introduction. Takes effect once
                    the agent is published again.
                  </span>
                </span>
              </label>
            )}
            {identityLine && identityParts && f.identityOpening && (
              <div className="space-y-2 pl-6">
                <p className="text-xs text-slate-550">
                  Your own wording, spoken together as one line: greeting, then identity question. Leave one blank to use the default shown in
                  it. Filled in on the call: {"{agent}"}, {"{company}"}, {"{{time_greeting}}"}, {"{{title_to_use}}"} (Sir / Madam) and{" "}
                  {"{{customer_name}}"} (the question must have it).
                </p>
                {AI_AGENT_IDENTITY_TEXT_KEYS.map((k) => (
                  <Field key={k} label={AI_AGENT_IDENTITY_TEXT_LABELS[k]} error={identityError(k)}>
                    <input
                      className="input"
                      aria-label={AI_AGENT_IDENTITY_TEXT_LABELS[k]}
                      maxLength={AI_AGENT_IDENTITY_TEXT_MAX[k]}
                      value={f.identityText[k] ?? ""}
                      placeholder={identityParts[k]}
                      onChange={(e) => set("identityText", { ...f.identityText, [k]: e.target.value })}
                    />
                  </Field>
                ))}
              </div>
            )}
            {aiAgentPureLanguageSupported(language) && (
              <label className="flex items-start gap-2 text-sm">
                <input
                  type="checkbox"
                  className="mt-1"
                  checked={f.pureLanguage}
                  onChange={(e) => set("pureLanguage", e.target.checked)}
                />
                <span>
                  <span className="font-medium">Speak only {AI_CALL_LANGUAGE_NAMES[language]}</span>
                  <span className="block text-xs text-slate-550">
                    Every reply in {AI_CALL_LANGUAGE_NAMES[language]} script, even when the customer answers in English: English only for names,
                    the company name and words like WhatsApp or email. Off = {AI_CALL_LANGUAGE_NAMES[language]} mixed with everyday English words.
                    The fixed greeting above is not changed. Takes effect once the agent is published again.
                  </span>
                </span>
              </label>
            )}
            {callLinesOn && (
              <div className="space-y-2 border-t border-line pt-3">
                <p className="font-medium">Fixed lines (said word for word)</p>
                <p className="text-xs text-slate-550">
                  One sentence each, in {AI_CALL_LANGUAGE_NAMES[language]} script, at most {AI_AGENT_CALL_LINE_MAX} characters. Leave one blank
                  to use the default shown in it. Takes effect once the agent is published again.
                </p>
                {AI_AGENT_CALL_LINE_KEYS.map((k) => (
                  <Field key={k} label={AI_AGENT_CALL_LINE_LABELS[k]} error={lineError(k)}>
                    <input
                      className="input"
                      aria-label={AI_AGENT_CALL_LINE_LABELS[k]}
                      maxLength={AI_AGENT_CALL_LINE_MAX}
                      value={f.callLines[k] ?? ""}
                      placeholder={lineDefaults?.[k]}
                      onChange={(e) => set("callLines", { ...f.callLines, [k]: e.target.value })}
                    />
                    <span className="text-xs text-slate-550">{CALL_LINE_HELP[k]}</span>
                  </Field>
                ))}
              </div>
            )}
          </Section>

          <Section title="AI Conversation Instructions">
            <textarea
              // Grows with the text (field-sizing) up to 70% of the screen, then scrolls; older browsers keep the 320 px box.
              className="input min-h-[320px] max-h-[70vh] resize-y font-mono text-xs leading-relaxed [field-sizing:content]"
              // Stops typing and pasting past the limit; saved text that is longer is still shown in full.
              maxLength={instructionsMax}
              value={f.instructions}
              onChange={(e) => set("instructions", e.target.value)}
              placeholder={
                "How this agent talks and behaves: its role and personality, language and speaking style, objective, what to ask, how to answer and what to avoid.\n" +
                "e.g.\nAsk which department spends the most time on manual work.\nDo not discuss pricing.\nAvoid talking about competitors."
              }
            />
            <p className={`text-xs ${instructionsOver ? "font-semibold text-crit" : "text-slate-550"}`}>{`${f.instructions.length}/${instructionsMax}`}</p>
            {instructionsOver && (
              <p className={`text-xs ${instructionsIssue ? "font-semibold text-crit" : "text-slate-550"}`} role={instructionsIssue ? "alert" : undefined}>
                {instructionsIssue
                  ? `${instructionsIssue} The published agent keeps calling as it is.`
                  : `These saved instructions are ${(f.instructions.length - instructionsMax).toLocaleString("en-US")} characters over the ` +
                    `current limit of ${instructionsMax.toLocaleString("en-US")} (Settings → AI agent instructions length). The agent still ` +
                    "publishes and calls as it is, and its other settings still save; a change to the instructions must bring them within the limit."}
              </p>
            )}
            {placeholders.length > 0 && (
              <p className="text-xs font-semibold text-crit" role="alert">
                Remove {placeholders.join(", ")}: this box fills in nothing, so the AI would say it as written. The AI&apos;s name comes
                from “AI executive name” and the customer&apos;s name is added to every call.
              </p>
            )}
          </Section>
        </>
      )}

      {save.error && <ErrorNote error={save.error} />}
      <div className="flex flex-wrap items-center justify-between gap-2">
        {agent ? (
          <button
            type="button"
            className="btn btn-danger"
            onClick={async () => {
              const ok = await confirm({
                title: `Remove "${agent.name}"?`,
                body: "It disappears from this list. Its published Call Flow stays (as an ordinary flow), and so does every call's history.",
                confirmText: "Remove",
              });
              if (ok) archive.mutate();
            }}
          >
            Remove agent
          </button>
        ) : (
          <span />
        )}
        <button type="button" className="btn-primary" disabled={!check.success || !linesOk || !phonesOk || placeholders.length > 0 || !!instructionsIssue || save.isPending} onClick={() => save.mutate()}>
          {save.isPending ? "Saving…" : agent ? "Save settings" : "Create AI agent"}
        </button>
      </div>
    </div>
  );
}

function ContactFields({ f, set }: { f: Form; set: <K extends keyof Form>(k: K, v: Form[K]) => void }) {
  return (
    <div className="grid gap-3 sm:grid-cols-3">
      <Field label="Contact person's name">
        <input className="input" maxLength={100} value={f.contactName} onChange={(e) => set("contactName", e.target.value)} placeholder="e.g. Ragul" />
      </Field>
      <Field label="Gender (for sir / madam)">
        <select className="input" value={f.contactGender} onChange={(e) => set("contactGender", e.target.value as Form["contactGender"])}>
          {AI_AGENT_GENDERS.map((g) => (
            <option key={g} value={g}>
              {AI_AGENT_GENDER_LABELS[g]}
              {g === "unspecified" ? " (neutral greeting)" : ""}
            </option>
          ))}
        </select>
      </Field>
      <Field label="Contact mobile number">
        <PhoneInput value={f.contactPhone} onChange={(v) => set("contactPhone", v)} />
      </Field>
    </div>
  );
}

/**
 * The agent's hard stop: the slider, or any seconds typed in the box. What's typed stays as typed while the form holds
 * its number, and the rule turns red in place, so typing "150" doesn't move the page. The voice backend's own limit
 * wins when a call is placed, so a higher value is reported here instead of the call just stopping early.
 */
function MaxDuration({ language, value, onChange, error }: { language: AiCallLanguage; value: number; onChange: (sec: number) => void; error?: string }) {
  const [typed, setTyped] = useState<string | null>(null);
  const { minMax: min, maxMax: max } = AI_AGENT_DURATION_LIMITS;
  const serverMax = useCallFlowCatalog(language).data?.limits?.max_duration_sec;
  return (
    <>
      <div className="flex items-center gap-3">
        <input
          type="range"
          className="min-w-0 flex-1"
          aria-label="Maximum duration"
          min={min}
          max={max}
          step={5}
          value={value}
          onChange={(e) => {
            setTyped(null);
            onChange(Number(e.target.value));
          }}
        />
        <input
          type="number"
          inputMode="numeric"
          className="input w-20"
          aria-label="Maximum duration in seconds"
          aria-invalid={!!error}
          min={min}
          max={max}
          step={5}
          value={typed ?? value}
          onChange={(e) => {
            setTyped(e.target.value);
            onChange(Number(e.target.value));
          }}
        />
      </div>
      <p className={`mt-1 text-xs ${error ? "font-semibold text-crit" : "text-slate-550"}`}>{error ?? `Or type the seconds (${min} to ${max})`}</p>
      {!error && serverMax !== undefined && value > serverMax && (
        <p className="mt-1 text-xs text-warn">
          The {AI_CALL_LANGUAGE_NAMES[language]} voice backend stops every call at {fmt(serverMax)} (MAX_CALL_DURATION_SECONDS), so this agent's calls stop
          there. Raise that value in its .env to go longer.
        </p>
      )}
    </>
  );
}

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="rounded-xl border border-line bg-surface p-4 shadow-sm">
      <h3 className="mb-3 text-sm font-semibold text-ink">{title}</h3>
      <div className="space-y-3">{children}</div>
    </section>
  );
}

function Field({ label, error, children }: { label: string; error?: string; children: ReactNode }) {
  return (
    <div>
      <label className="label">{label}</label>
      {children}
      {error && <p className="mt-1 text-xs text-crit">{error}</p>}
    </div>
  );
}

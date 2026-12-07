// "Why it failed and what to do" (FAILURE_HELP_ENABLED, off by default): a box under a failed call, WhatsApp message
// or email with the reason, likely cause, numbered steps, who fixes it and retry advice, plus the item's raw error
// in a "Technical details" fold. Display only: the one link goes to a page that already exists; nothing is sent.
// Switch off (or not a failure) = renders nothing, so every page is exactly as before.

import { Link } from "react-router-dom";
import { FAILURE_FIXER_LABELS, explainFailure, type FailureAction, type FailureInput } from "@dispatch/shared";
import { useFailureHelpEnabled } from "../lib/failureHelp";

const ACTION_LINK: Record<FailureAction, { label: string; to: (lang: string) => string }> = {
  open_agent: { label: "Open the AI agent", to: (lang) => `/${lang}/ai-agents` },
  ai_providers: { label: "Open AI Providers", to: () => "/admin/ai-providers" },
  whatsapp_templates: { label: "Open WhatsApp Templates", to: () => "/whatsapp-templates" },
  whatsapp_contacts: { label: "Open WhatsApp Contacts", to: () => "/whatsapp-contacts" },
  email_settings: { label: "Open Settings", to: () => "/settings" },
};

/** Where an action's link goes (exported for tests). */
export function failureActionHref(action: FailureAction, language = "en"): string {
  return ACTION_LINK[action].to(language);
}

export function FailureHelpBox({
  input,
  language = "en",
  compact = false,
}: {
  input: FailureInput;
  /** The call's language list (en, ta, hi, kn, …): "Open the AI agent" goes to that language's agents. */
  language?: string;
  /** Smaller text, for a chat bubble. */
  compact?: boolean;
}) {
  const enabled = useFailureHelpEnabled();
  if (!enabled) return null;
  const help = explainFailure(input);
  if (!help) return null;
  const { entry, raw, unknown } = help;
  const link = entry.action ? ACTION_LINK[entry.action] : null;
  const small = compact ? "text-[11px]" : "text-xs";

  return (
    <section
      aria-label="Why it failed"
      data-failure-code={entry.code}
      className={`mt-2 rounded-lg border border-crit-line bg-crit-soft/40 px-3 py-2 ${small} text-slate-600`}
    >
      <h4 className="font-semibold text-ink">Why it failed</h4>
      <p className="mt-0.5 font-medium text-crit">{entry.reason}</p>
      <p className="mt-1">
        <span className="font-medium text-ink">Likely cause: </span>
        {entry.cause}
      </p>
      <p className="mt-1 font-medium text-ink">What to do</p>
      <ol className="ml-4 list-decimal space-y-0.5">
        {entry.steps.map((s) => (
          <li key={s}>{s}</li>
        ))}
      </ol>
      <p className="mt-1">
        <span className="font-medium text-ink">Who fixes it: </span>
        {entry.fixers.map((f) => FAILURE_FIXER_LABELS[f]).join(", ")}
      </p>
      <p className="mt-0.5">
        <span className="font-medium text-ink">Retry: </span>
        {entry.retry}
      </p>
      {link && (
        <p className="mt-1">
          <Link to={link.to(language)} className="font-medium text-accent-ink underline-offset-2 hover:underline">
            {link.label}
          </Link>
        </p>
      )}
      {(raw || unknown) && (
        <details className="mt-1">
          <summary className="cursor-pointer text-accent-ink">Technical details</summary>
          <p className="mt-1 break-words font-mono">{raw ?? "No error text was recorded."}</p>
        </details>
      )}
    </section>
  );
}

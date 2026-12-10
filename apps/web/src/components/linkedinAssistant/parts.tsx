// LinkedIn Outreach — small shared pieces: a labelled field, a stat card, a copy button, the filled draft (with any
// missing variables flagged) and the status buttons. Nothing here sends anything: "Copy" puts text on the clipboard and
// "Open profile" opens LinkedIn in a new tab, where the admin sends it themselves.

import { useMutation, useQueryClient } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { api } from "../../lib/api";
import { LINKEDIN_ASSISTANT_API, missingList, type AssistantAction, type AssistantContact } from "../../lib/linkedinAssistant";
import { useConfirm } from "../confirm";
import { useToast } from "../toast";

export function Field({ label, htmlFor, children, error, hint }: { label: string; htmlFor?: string; children: ReactNode; error?: string | null; hint?: ReactNode }) {
  return (
    <div>
      {htmlFor ? (
        <label className="label" htmlFor={htmlFor}>
          {label}
        </label>
      ) : (
        <span className="label">{label}</span>
      )}
      {children}
      {error ? (
        <p className="mt-1 text-xs text-crit" role="alert">
          {error}
        </p>
      ) : hint ? (
        <p className="mt-1 text-xs text-slate-550">{hint}</p>
      ) : null}
    </div>
  );
}

export function StatCard({ label, value, sub }: { label: string; value: ReactNode; sub?: ReactNode }) {
  return (
    <div className="rounded-xl border border-line/70 bg-surface p-4 shadow-card">
      <div className="text-[11px] font-semibold uppercase tracking-[0.06em] text-slate-550">{label}</div>
      <div className="mt-1 text-2xl font-semibold tabular-nums text-ink">{value}</div>
      {sub ? <div className="mt-0.5 text-xs text-slate-550">{sub}</div> : null}
    </div>
  );
}

/** Copies `text`. Disabled (with the reason as its tooltip) while `blockedBy` says why. */
export function CopyButton({ text, label, done, blockedBy }: { text: string; label: string; done: string; blockedBy?: string | null }) {
  const toast = useToast();
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(text);
      toast.success(done);
    } catch {
      toast.error("Couldn't copy: select the text and copy it by hand.");
    }
  };
  return (
    <button type="button" className="btn-ghost" disabled={!!blockedBy || !text} title={blockedBy ?? undefined} onClick={() => void copy()}>
      {label}
    </button>
  );
}

export const missingReason = (missing: string[]) => (missing.length ? `Fill ${missingList(missing)} for this contact first (Edit).` : null);

/** A filled text, with the character count for a connection note and any missing variables flagged. */
export function DraftText({ title, text, missing, length, max, warnAt }: { title: string; text: string; missing: string[]; length?: number; max?: number; warnAt?: number }) {
  const over = max !== undefined && length !== undefined && length > max;
  const warn = !over && warnAt !== undefined && length !== undefined && length > warnAt;
  return (
    <div>
      <div className="flex items-baseline justify-between gap-2">
        <span className="text-xs font-semibold uppercase tracking-[0.06em] text-slate-550">{title}</span>
        {length !== undefined && max !== undefined ? (
          <span className={`text-xs tabular-nums ${over ? "font-semibold text-crit" : warn ? "text-warn" : "text-slate-550"}`}>
            {length} / {max}
            {over ? " — too long" : warn ? " — long; may be cut on some accounts" : ""}
          </span>
        ) : null}
      </div>
      <p className="mt-1 whitespace-pre-wrap rounded-lg border border-line/70 bg-surface-muted p-3 text-sm text-ink">{text}</p>
      {missing.length ? (
        <p className="mt-1 rounded-md border border-crit-line bg-crit-soft px-2 py-1 text-xs text-crit" role="alert">
          Missing: {missingList(missing)}. Add it on the contact before you send.
        </p>
      ) : null}
    </div>
  );
}

const CONFIRM: Partial<Record<AssistantAction, { title: string; body: string }>> = {
  not_interested: { title: "Mark as not interested?", body: "They go on the do-not-contact list and will never be put in the daily to-do again, even if imported again." },
  no_response: { title: "Close with no response?", body: "No more follow-ups will be suggested for them." },
};

/** The status buttons. Each records what the admin already did on LinkedIn; none of them sends anything. */
export function ActionButtons({ contact, actions, compact = false }: { contact: AssistantContact; actions: { key: AssistantAction; label: string }[]; compact?: boolean }) {
  const qc = useQueryClient();
  const toast = useToast();
  const confirm = useConfirm();
  const act = useMutation({
    mutationFn: (action: AssistantAction) => api<{ label: string }>(`${LINKEDIN_ASSISTANT_API}/contacts/${contact.id}/action`, { method: "POST", json: { action }, notify: false }),
    onSuccess: (r) => toast.success(`${contact.name}: ${r.label}`),
    onError: (err) => toast.fromError(err),
    onSettled: () => void qc.invalidateQueries({ queryKey: ["automation", "linkedin-assistant"] }),
  });
  const press = async (a: AssistantAction) => {
    const c = CONFIRM[a];
    if (c && !(await confirm({ ...c, confirmText: actions.find((x) => x.key === a)?.label, tone: a === "not_interested" ? "danger" : "default" }))) return;
    act.mutate(a);
  };
  return (
    <div className={`flex flex-wrap gap-2 ${compact ? "" : "mt-3"}`}>
      {actions.map((a) => (
        <button key={a.key} type="button" className={a.key === "not_interested" ? "btn-danger" : "btn-ghost"} disabled={act.isPending} onClick={() => void press(a.key)}>
          {a.label}
        </button>
      ))}
    </div>
  );
}

export function OpenProfile({ url }: { url: string }) {
  return (
    <a href={url} target="_blank" rel="noopener noreferrer" className="btn-primary">
      Open profile
    </a>
  );
}

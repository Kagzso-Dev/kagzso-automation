import { useQuery } from "@tanstack/react-query";
import { api } from "../../lib/api";
import { LINKEDIN_ASSISTANT_API, type AssistantConfig, type AssistantContact, type TodayView } from "../../lib/linkedinAssistant";
import { EmptyState, ErrorNote, SkeletonCards } from "../ui";
import { ActionButtons, CopyButton, DraftText, missingReason, OpenProfile } from "./parts";

// Today: the daily goal with a progress bar, then today's people (oldest first), each with the filled connection note,
// "Copy note", "Open profile" (a new tab) and the buttons. The admin sends each note on LinkedIn themselves.

export function GoalBar({ sent, goal }: { sent: number; goal: number }) {
  const pct = goal ? Math.min(100, Math.round((sent / goal) * 100)) : 0;
  return (
    <div className="rounded-xl border border-line/70 bg-surface p-4 shadow-card">
      <div className="flex items-baseline justify-between">
        <span className="text-sm font-semibold text-ink">Today's goal</span>
        <span className="text-sm tabular-nums text-slate-600">
          {sent} of {goal} sent
        </span>
      </div>
      <div className="mt-2 h-2.5 w-full overflow-hidden rounded-full bg-tint" role="progressbar" aria-label="Today's goal" aria-valuemin={0} aria-valuemax={goal} aria-valuenow={Math.min(sent, goal)}>
        <div className={`h-full rounded-full ${sent >= goal ? "bg-ok" : "bg-accent"}`} style={{ width: `${pct}%` }} />
      </div>
      {sent >= goal ? <p className="mt-2 text-xs text-slate-550">Goal reached for today. Come back tomorrow.</p> : null}
    </div>
  );
}

export function TodayTab({ config }: { config: AssistantConfig }) {
  const q = useQuery({
    queryKey: ["automation", "linkedin-assistant", "today"],
    queryFn: () => api<TodayView>(`${LINKEDIN_ASSISTANT_API}/today`),
  });
  if (q.isLoading) return <SkeletonCards count={3} />;
  if (q.error) return <ErrorNote error={q.error} />;
  const t = q.data!;
  const actions = config.actions.filter((a) => ["sent", "not_interested", "skip"].includes(a.key));
  return (
    <div className="space-y-4">
      <GoalBar sent={t.sentToday} goal={t.goal} />
      {t.items.length === 0 ? (
        <EmptyState title={t.remaining === 0 ? "Today's goal is done" : "Nobody waiting"}>
          {t.remaining === 0 ? "You reached today's goal. The next people show up tomorrow." : "Add people on the Contacts tab (import a CSV, or copy them from LinkedIn Inbox)."}
        </EmptyState>
      ) : (
        <>
          <p className="text-xs text-slate-550">
            {t.items.length} for today · {t.waiting} waiting in total. Copy the note, open the profile, send the request on LinkedIn yourself, then press “Sent”.
          </p>
          {t.items.map((c) => (
            <TodayCard key={c.id} contact={c} config={config} actions={actions} />
          ))}
        </>
      )}
    </div>
  );
}

function TodayCard({ contact: c, config, actions }: { contact: AssistantContact; config: AssistantConfig; actions: AssistantConfig["actions"] }) {
  const note = c.draft.note;
  const blocked = !c.draft.template ? "Pick a template for this contact first (Contacts → Edit)." : note && note.tooLong ? `The note is over ${config.limits.noteMax} characters.` : note ? missingReason(note.missing) : null;
  return (
    <section aria-label={c.name} className="rounded-2xl border border-line/70 bg-surface p-5 shadow-card">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2 className="text-lg font-bold text-ink">{c.name}</h2>
          <p className="text-sm text-slate-600">{[c.role, c.company].filter(Boolean).join(" · ") || "—"}</p>
          {c.notes ? <p className="mt-1 text-xs text-slate-550">Notes: {c.notes}</p> : null}
        </div>
        <span className="text-xs text-slate-550">Template: {c.draft.template?.name ?? "none"}</span>
      </div>
      <div className="mt-3">
        {note ? (
          <DraftText title="Connection note" text={note.text} missing={note.missing} length={note.length} max={config.limits.noteMax} warnAt={config.limits.noteWarn} />
        ) : (
          <p className="rounded-md border border-crit-line bg-crit-soft px-2 py-1 text-xs text-crit">No template: pick one on the Contacts tab.</p>
        )}
      </div>
      <div className="mt-3 flex flex-wrap gap-2">
        <OpenProfile url={c.profileUrl} />
        <CopyButton text={note?.text ?? ""} label="Copy note" done="Note copied" blockedBy={blocked} />
      </div>
      <ActionButtons contact={c} actions={actions} />
    </section>
  );
}

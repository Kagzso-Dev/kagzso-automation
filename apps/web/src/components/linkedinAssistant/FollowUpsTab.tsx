import { useQuery } from "@tanstack/react-query";
import { api } from "../../lib/api";
import { LINKEDIN_ASSISTANT_API, type AssistantConfig, type AssistantContact, type FollowUpState } from "../../lib/linkedinAssistant";
import { Badge, EmptyState, ErrorNote, SkeletonCards, type BadgeTone } from "../ui";
import { ActionButtons, CopyButton, DraftText, missingReason, OpenProfile } from "./parts";

// Follow-ups: people who accepted and haven't replied get a reminder 5–7 days after the last touch, at most 2. People
// whose request is still pending are listed too ("Request still pending · N days"): LinkedIn only lets you message
// connections. Each card can also hand the conversation over to WhatsApp (a wa.me link to copy and send yourself).

type Row = AssistantContact & { followUp: FollowUpState };

const STATE: Record<FollowUpState["state"], { label: (f: FollowUpState) => string; tone: BadgeTone }> = {
  overdue: { label: (f) => `Follow-up ${"number" in f ? f.number : ""} overdue · ${f.days} days`, tone: "crit" },
  due: { label: (f) => `Follow-up ${"number" in f ? f.number : ""} due · ${f.days} days`, tone: "warn" },
  waiting: { label: (f) => `Follow-up ${"number" in f ? f.number : ""} from ${"dueAt" in f ? new Date(f.dueAt).toLocaleDateString() : ""}`, tone: "neutral" },
  pending_request: { label: (f) => `Request still pending · ${f.days} day${f.days === 1 ? "" : "s"}`, tone: "neutral" },
  done: { label: () => "2 follow-ups sent, no reply", tone: "accent" },
};

export function FollowUpsTab({ config }: { config: AssistantConfig }) {
  const q = useQuery({
    queryKey: ["automation", "linkedin-assistant", "follow-ups"],
    queryFn: () => api<{ maxFollowUps: number; items: Row[] }>(`${LINKEDIN_ASSISTANT_API}/follow-ups`),
  });
  if (q.isLoading) return <SkeletonCards count={3} />;
  if (q.error) return <ErrorNote error={q.error} />;
  const items = q.data!.items;
  if (!items.length) return <EmptyState title="No follow-ups">People you marked “Sent” show up here until they accept, reply or you close them.</EmptyState>;
  return (
    <div className="space-y-4">
      <p className="text-xs text-slate-550">
        A follow-up is suggested {config.followUps.minDays}–{config.followUps.maxDays} days after the request or the last follow-up, only once they accepted and haven't replied, and never more than {config.followUps.max}.
      </p>
      {items.map((c) => (
        <FollowUpCard key={c.id} c={c} config={config} />
      ))}
    </div>
  );
}

function FollowUpCard({ c, config }: { c: Row; config: AssistantConfig }) {
  const s = STATE[c.followUp.state];
  const canFollow = c.followUp.state === "due" || c.followUp.state === "overdue";
  const keys = c.status === "sent" ? ["accepted", "replied", "whatsapp", "not_interested", "no_response"] : ["replied", "whatsapp", ...(c.followUps < config.followUps.max ? ["follow_up"] : []), "not_interested", "no_response"];
  const actions = config.actions.filter((a) => keys.includes(a.key));
  const f = c.draft.followUp;
  const wa = c.draft.whatsapp;
  return (
    <section aria-label={c.name} className="rounded-2xl border border-line/70 bg-surface p-5 shadow-card">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2 className="text-lg font-bold text-ink">{c.name}</h2>
          <p className="text-sm text-slate-600">{[c.role, c.company].filter(Boolean).join(" · ") || "—"}</p>
        </div>
        <Badge tone={s.tone}>{s.label(c.followUp)}</Badge>
      </div>
      {canFollow && f ? (
        <div className="mt-3">
          <DraftText title={`Follow-up ${f.number} of ${config.followUps.max}`} text={f.text} missing={f.missing} />
        </div>
      ) : canFollow ? (
        <p className="mt-3 text-xs text-slate-550">This template has no follow-up message. Write one yourself, or add one on the Templates tab.</p>
      ) : null}
      <div className="mt-3 flex flex-wrap gap-2">
        <OpenProfile url={c.profileUrl} />
        {canFollow && f ? <CopyButton text={f.text} label="Copy follow-up" done="Follow-up copied" blockedBy={missingReason(f.missing)} /> : null}
        {c.status === "accepted" ? <CopyButton text={wa.link} label="Copy WhatsApp link" done="WhatsApp link copied — paste it in your LinkedIn message" blockedBy={missingReason(wa.missing)} /> : null}
      </div>
      <ActionButtons contact={c} actions={actions} />
    </section>
  );
}

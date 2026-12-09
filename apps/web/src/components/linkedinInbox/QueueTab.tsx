// LinkedIn Inbox → Queue.
//   Assisted (default): one contact card at a time — the personalised message (or the connection note), the files,
//   and Open LinkedIn / Copy message / Mark sent / Mark request sent / Skip. A person does everything on LinkedIn;
//   nothing here touches LinkedIn. The next card waits for the random gap, the working hours and the daily caps.
//   Full auto = Run DM (ADMIN, LINKEDIN_FULL_AUTO_ENABLED): RunDmPanel — the form, the live step panel, the flow
//   chart, Stop, and the helper on the admin's PC. With the flag off none of it is shown (the API says so in /config).
// "Report a LinkedIn warning" pauses the run at once, in both modes.

import { useEffect, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "../../lib/api";
import {
  ACTION_LABEL,
  CONNECTION_LABEL,
  LINKEDIN_INBOX_API,
  waitText,
  type Gate,
  type InboxAction,
  type InboxCard,
  type InboxOverview,
  type Page,
} from "../../lib/linkedinInbox";
import { useConfirm } from "../confirm";
import { TABLE_ROW } from "../PageHeader";
import { useToast } from "../toast";
import { Badge, EmptyState, ErrorNote, Modal, Spinner, Table } from "../ui";
import { Field, MediaThumb } from "./parts";
import { RunDmPanel } from "./RunDmPanel";

type Next = { card: InboxCard | null; gate: Gate };
const NEXT_KEY = ["automation", "linkedin-inbox", "next"] as const;

function useTick(ms = 1000) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = window.setInterval(() => setNow(Date.now()), ms);
    return () => window.clearInterval(t);
  }, [ms]);
  return now;
}

export function QueueTab({
  overview,
  isAdmin,
  runDm,
}: {
  overview: InboxOverview;
  isAdmin: boolean;
  /** Present only for admins while the API offers Full auto (LINKEDIN_FULL_AUTO_ENABLED). */
  runDm?: { warning: string; onTurnOn: () => void };
}) {
  const fullAuto = overview.settings.mode === "full_auto";
  return (
    <div className="space-y-6">
      {runDm && !fullAuto && (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-line/70 bg-surface-muted px-4 py-3 text-sm">
          <span className="text-slate-600">Run DM: the helper on your PC sends the queue for you, one contact at a time (Full auto, at your own risk).</span>
          <button type="button" className="btn-ghost" onClick={runDm.onTurnOn}>
            Run DM…
          </button>
        </div>
      )}
      {fullAuto ? runDm && isAdmin ? <RunDmPanel overview={overview} warning={runDm.warning} /> : <FullAutoNote /> : <AssistedCard />}
      <OpenQueue />
    </div>
  );
}

/** Full auto is on, but this person can't run it (an editor): the admin's Run DM sends the queue. */
function FullAutoNote() {
  return <EmptyState title="Full auto is on">An admin sends this queue with Run DM. Switch back to Assisted (admins) to send by hand.</EmptyState>;
}

function AssistedCard() {
  const qc = useQueryClient();
  const toast = useToast();
  const now = useTick();
  const next = useQuery({ queryKey: NEXT_KEY, queryFn: () => api<Next>(`${LINKEDIN_INBOX_API}/queue/next`), refetchOnWindowFocus: true });
  const [warnOpen, setWarnOpen] = useState(false);
  const refresh = () => void qc.invalidateQueries({ queryKey: ["automation", "linkedin-inbox"] });

  // When the gap / window ends, ask again.
  const until = next.data && !next.data.gate.ok ? next.data.gate.until : null;
  useEffect(() => {
    if (!until) return;
    const ms = new Date(until).getTime() - Date.now();
    if (ms > 6 * 3_600_000) return;
    const t = window.setTimeout(() => void next.refetch(), Math.max(1000, ms + 500));
    return () => window.clearTimeout(t);
  }, [until]); // eslint-disable-line react-hooks/exhaustive-deps

  const complete = useMutation({
    mutationFn: ({ id, outcome }: { id: string; outcome: "sent_dm" | "sent_request" | "skipped" }) =>
      api<{ status: string; gapSeconds?: number }>(`${LINKEDIN_INBOX_API}/queue/${id}/complete`, { method: "POST", json: { outcome }, notify: false }),
    onSuccess: (r, v) => {
      if (v.outcome === "skipped") toast.show({ tone: "info", title: "Skipped" });
      else toast.success(v.outcome === "sent_dm" ? "Marked as sent" : "Marked as request sent", r.gapSeconds ? [`Next card in about ${Math.round(r.gapSeconds / 60) || 1} min (safety gap).`] : undefined);
      refresh();
    },
    onError: (err) => {
      toast.fromError(err);
      refresh();
    },
  });

  if (next.isLoading) return <Spinner />;
  if (next.error) return <ErrorNote error={next.error} />;
  const { card, gate } = next.data!;

  if (!card) {
    if (!gate.ok && gate.reason !== "paused") {
      return (
        <EmptyState title={gate.message}>
          {gate.reason === "gap" && gate.until ? <>Next card in {waitText(gate.until, now)}. The random gap between actions keeps the pace human.</> : null}
          {(gate.reason === "outside_hours" || gate.reason === "before_start_date") && gate.until ? <>Opens {new Date(gate.until).toLocaleString()}.</> : null}
          {gate.reason === "caps_reached" ? <>Daily limits protect the LinkedIn account. Change them in Settings (admins), within the maximums.</> : null}
        </EmptyState>
      );
    }
    if (gate.ok) return <EmptyState title="The queue is empty">Select contacts on the Contacts tab and press “Add to queue”.</EmptyState>;
    return null; // paused: the banner above says why
  }

  const isDm = card.kind === "dm";
  const text = isDm ? card.message : (card.note ?? "");
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(text);
      toast.success(isDm ? "Message copied" : "Note copied");
    } catch {
      toast.error("Couldn't copy: select the text and copy it by hand.");
    }
  };

  return (
    <section aria-label="Next contact" className="rounded-2xl border border-line/70 bg-surface p-5 shadow-card">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <div className="text-xs font-semibold uppercase tracking-[0.06em] text-slate-550">{isDm ? "Send this message" : "Send a connection request"}</div>
          <h2 className="mt-1 text-xl font-bold text-ink">{card.contact.name}</h2>
          <p className="text-sm text-slate-600">{[card.contact.position, card.contact.company].filter(Boolean).join(" · ") || "—"}</p>
        </div>
        <div className="flex flex-col items-end gap-1 text-right">
          <Badge tone={card.contact.connectionStatus === "connected" ? "ok" : card.contact.connectionStatus === "request_pending" ? "warn" : "neutral"}>
            {CONNECTION_LABEL[card.contact.connectionStatus]}
          </Badge>
          <span className="text-xs text-slate-550">Template: {card.template.name}</span>
        </div>
      </div>

      {card.missing.length > 0 && (
        <p className="mt-3 rounded-lg border border-warn/30 bg-warn-soft px-3 py-2 text-sm text-warn">
          No value for {card.missing.map((m) => `{{${m}}}`).join(", ")}: check the text reads well before sending.
        </p>
      )}

      <div className="mt-4 whitespace-pre-line rounded-xl border border-line/70 bg-surface-muted p-4 text-sm text-ink" data-testid="li-card-text">
        {text || <span className="text-slate-550">This template has no connection note: send the invitation without a note.</span>}
      </div>
      {!isDm && <p className="mt-2 text-xs text-slate-550">If you're already connected, send the message instead and press “Mark sent”.</p>}

      {isDm && card.media.length > 0 && (
        <div className="mt-4">
          <span className="label">Attach on LinkedIn</span>
          <div className="flex flex-wrap gap-2">
            {card.media.map((m) => (
              <MediaThumb key={m.id} media={m} download />
            ))}
          </div>
        </div>
      )}

      <div className="mt-5 flex flex-wrap gap-2">
        <a href={card.openUrl} target="_blank" rel="noopener noreferrer" className="btn-primary">
          Open LinkedIn
        </a>
        <button type="button" className="btn-ghost" onClick={() => void copy()} disabled={!text}>
          {isDm ? "Copy message" : "Copy note"}
        </button>
        <button type="button" className="btn-ghost" disabled={complete.isPending} onClick={() => complete.mutate({ id: card.actionId, outcome: "sent_dm" })}>
          Mark sent
        </button>
        <button type="button" className="btn-ghost" disabled={complete.isPending} onClick={() => complete.mutate({ id: card.actionId, outcome: "sent_request" })}>
          Mark request sent
        </button>
        <button type="button" className="btn-ghost" disabled={complete.isPending} onClick={() => complete.mutate({ id: card.actionId, outcome: "skipped" })}>
          Skip
        </button>
        <button type="button" className="ml-auto text-sm font-medium text-crit hover:underline" onClick={() => setWarnOpen(true)}>
          LinkedIn showed a warning
        </button>
      </div>
      {warnOpen && <WarningModal actionId={card.actionId} onClose={() => setWarnOpen(false)} />}
    </section>
  );
}

const WARNING_OPTIONS: Array<{ value: string; label: string }> = [
  { value: "captcha", label: "A CAPTCHA / security check" },
  { value: "identity_check", label: "Verify your identity" },
  { value: "restriction", label: "Account restricted" },
  { value: "limit", label: "Weekly invitation limit / commercial use limit" },
  { value: "warning", label: "Another warning" },
];

function WarningModal({ actionId, onClose }: { actionId: string | null; onClose: () => void }) {
  const qc = useQueryClient();
  const [kind, setKind] = useState("captcha");
  const [text, setText] = useState("");
  const report = useMutation({
    mutationFn: () => api(`${LINKEDIN_INBOX_API}/warning`, { method: "POST", json: { kind, text: text.trim() || null, actionId }, notify: "Paused" }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ["automation", "linkedin-inbox"] });
      onClose();
    },
  });
  return (
    <Modal open onClose={onClose} title="Pause: LinkedIn showed a warning">
      <p className="mb-4 text-sm text-slate-600">The run stops at once. Nothing more is offered until an admin resumes it. This card goes back to the queue unchanged.</p>
      <div className="space-y-4">
        <Field label="What did LinkedIn show?" htmlFor="li-warn-kind">
          <select id="li-warn-kind" className="input" value={kind} onChange={(e) => setKind(e.target.value)}>
            {WARNING_OPTIONS.map((o) => (
              <option key={o.value} value={o.value}>
                {o.label}
              </option>
            ))}
          </select>
        </Field>
        <Field label="Its words (optional)" htmlFor="li-warn-text">
          <textarea id="li-warn-text" className="input" maxLength={1000} value={text} onChange={(e) => setText(e.target.value)} />
        </Field>
      </div>
      <div className="mt-5 flex justify-end gap-2">
        <button type="button" className="btn-ghost" onClick={onClose}>
          Cancel
        </button>
        <button type="button" className="btn-danger" disabled={report.isPending} onClick={() => report.mutate()}>
          Pause now
        </button>
      </div>
    </Modal>
  );
}

function OpenQueue() {
  const qc = useQueryClient();
  const confirm = useConfirm();
  const q = useQuery({
    queryKey: ["automation", "linkedin-inbox", "actions", "open"],
    queryFn: () => api<Page<InboxAction>>(`${LINKEDIN_INBOX_API}/actions?status=open&pageSize=100`),
  });
  const remove = useMutation({
    mutationFn: (ids: string[]) => api(`${LINKEDIN_INBOX_API}/queue/remove`, { method: "POST", json: { ids }, notify: "Removed from the queue" }),
    onSuccess: () => void qc.invalidateQueries({ queryKey: ["automation", "linkedin-inbox"] }),
  });
  if (q.isLoading) return null;
  if (q.error) return <ErrorNote error={q.error} />;
  const items = q.data?.items ?? [];
  return (
    <section aria-labelledby="li-open-queue">
      <h2 id="li-open-queue" className="mb-3 text-base font-semibold text-ink">
        In the queue ({q.data?.total ?? 0})
      </h2>
      {items.length === 0 ? (
        <p className="text-sm text-slate-550">Nothing queued.</p>
      ) : (
        <Table head={["Contact", "Action", "Template", "Status", "Queued", ""]}>
          {[...items]
            .sort((a, b) => a.queuedAt.localeCompare(b.queuedAt))
            .map((a) => (
              <tr key={a.id} className={TABLE_ROW}>
                <td className="px-4 py-2.5">
                  <a href={a.profileUrl} target="_blank" rel="noopener noreferrer" className="font-medium text-ink hover:underline">
                    {a.contactName}
                  </a>
                </td>
                <td className="px-4 py-2.5">{a.kind === "dm" ? "Message" : "Connection request"}</td>
                <td className="px-4 py-2.5 text-slate-600">{a.templateName}</td>
                <td className="px-4 py-2.5">
                  <Badge tone={a.status === "waiting" ? "warn" : "accent"}>{ACTION_LABEL[a.status]}</Badge>
                </td>
                <td className="whitespace-nowrap px-4 py-2.5 text-xs text-slate-550">{new Date(a.queuedAt).toLocaleString()}</td>
                <td className="px-4 py-2.5 text-right">
                  <button
                    type="button"
                    className="text-sm font-medium text-crit hover:underline"
                    onClick={async () => {
                      if (await confirm({ title: `Remove ${a.contactName} from the queue?`, confirmText: "Remove", tone: "danger" })) remove.mutate([a.id]);
                    }}
                  >
                    Remove
                  </button>
                </td>
              </tr>
            ))}
        </Table>
      )}
    </section>
  );
}

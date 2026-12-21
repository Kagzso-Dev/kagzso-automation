import { useState } from "react";
import { keepPreviousData, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { AI_CALL_LANGUAGE_NAMES, AI_CALL_STAGE_LABELS, formatPhoneDisplay } from "@dispatch/shared";
import { api } from "../lib/api";
import { formatDateTime } from "../lib/schedule";
import { useWhatsAppTemplateOptions, type AiCallFollowup, type FollowupStatus } from "../lib/aiCallCustomers";
import { useConfirm } from "./confirm";
import { useToast } from "./toast";
import { Badge, ErrorNote, Modal, type BadgeTone } from "./ui";
import { QUEUE_CARD, QueuePagination, ScrollTable, SkeletonRows } from "./QueueTable";
import type { QueueViewProps } from "../pages/SendQueue";
import { DeleteHistoryButton } from "./DeleteHistoryButton";
import { QueueEmptyState, QueueFilterBar } from "./sendQueue/QueueChrome";
import { NoSearchResults, useSearchTerm } from "./ListSearch";
import { useEarlierMessages } from "./followups/EarlierMessages";

/**
 * Send Queue → "AI Call follow-ups": drafts created after AI calls. Nothing is
 * sent until an admin approves one here; approval hands it to the existing
 * WhatsApp batch sender (it then shows on the WhatsApp tab) or schedules a
 * one-call AI call run.
 */

const STATUS_FILTERS: { value: "" | FollowupStatus; label: string }[] = [
  { value: "PENDING_APPROVAL", label: "Pending approval" },
  { value: "APPROVED", label: "Approved" },
  { value: "REJECTED", label: "Rejected" },
  { value: "CANCELLED", label: "Cancelled" },
  { value: "FAILED", label: "Failed" },
  { value: "", label: "All" },
];

const STATUS_TONE: Record<FollowupStatus, BadgeTone> = {
  PENDING_APPROVAL: "warn",
  APPROVED: "ok",
  REJECTED: "neutral",
  CANCELLED: "neutral",
  FAILED: "crit",
};

interface Page {
  items: AiCallFollowup[];
  total: number;
  pending: number;
  page: number;
  pageSize: number;
}

const label = (s: string) => s.toLowerCase().replace(/_/g, " ");

const FOLLOWUP_HEAD = ["Customer", "Phone", "Follow-up", "Details", "Status", "Created", <span className="sr-only">Actions</span>];

export function AiCallFollowupsQueue({ view, setView }: QueueViewProps) {
  const qc = useQueryClient();
  const confirm = useConfirm();
  const toast = useToast();
  // Page, page size and status filter live in the Send Queue page, so they survive tab switches.
  const status = view.status as "" | FollowupStatus;
  const { page, pageSize } = view;
  const [editing, setEditing] = useState<AiCallFollowup | null>(null);
  // The search box: the customer's name, business or phone, over every follow-up (the API searches).
  const term = useSearchTerm(view.search ?? "");

  const q = useQuery({
    queryKey: ["ai-call-followups", status, page, pageSize, term],
    queryFn: () => {
      const p = new URLSearchParams({ page: String(page), pageSize: String(pageSize) });
      if (status) p.set("status", status);
      if (term) p.set("search", term);
      return api<Page>(`/api/ai-call-followups?${p}`);
    },
    placeholderData: keepPreviousData, // no flash of empty rows while the next page loads
    refetchInterval: 15_000,
  });
  const refresh = () => {
    void qc.invalidateQueries({ queryKey: ["ai-call-followups"] });
    void qc.invalidateQueries({ queryKey: ["ai-call-customer"] });
    void qc.invalidateQueries({ queryKey: ["whatsapp-batches"] });
  };
  const approve = useMutation({
    mutationFn: (id: string) => api(`/api/ai-call-followups/${id}/approve`, { method: "POST", notify: false }),
    onSuccess: () => {
      toast.success("Approved — queued with the existing sender");
      refresh();
    },
    onError: (err) => {
      toast.fromError(err, "Could not approve");
      refresh();
    },
  });
  const reject = useMutation({
    mutationFn: (id: string) => api(`/api/ai-call-followups/${id}/reject`, { method: "POST", notify: "Follow-up rejected" }),
    onSuccess: refresh,
    onError: (err) => toast.fromError(err, "Could not reject"),
  });
  // A WhatsApp message to a customer who already received one: the warning instead of the plain confirm.
  const earlier = useEarlierMessages();
  const askApprove = (f: AiCallFollowup) =>
    f.channel === "WHATSAPP" ? earlier.ask({ followupId: f.id }, { ids: [f.id], send: (_ids, warned) => (warned ? approve.mutate(f.id) : void confirmApprove(f)) }) : void confirmApprove(f);
  const confirmApprove = async (f: AiCallFollowup) => {
    const c = f.customer;
    const ok = await confirm({
      title: f.channel === "WHATSAPP" ? "Send this WhatsApp message?" : "Schedule this call?",
      body:
        f.channel === "WHATSAPP"
          ? `It is queued now with the WhatsApp sender to ${c ? formatPhoneDisplay(c.phone) : "the customer"}.`
          : `The AI agent will call ${c ? formatPhoneDisplay(c.phone) : "the customer"} at ${f.scheduledAt ? formatDateTime(f.scheduledAt) : "the next free slot"}.`,
      confirmText: "Approve",
    });
    if (ok) approve.mutate(f.id);
  };

  return (
    <div>
      {earlier.popup}
      {earlier.error ? <ErrorNote error={earlier.error} /> : null}
      {/* Upload new file / Download all history for this tab sit in the Send Queue header. */}
      <QueueFilterBar
        status={status}
        statusOptions={STATUS_FILTERS}
        onStatus={(v) => setView({ status: v, page: 1 })}
        search={view.search ?? ""}
        onSearch={(v) => setView({ search: v, page: 1 })}
        searchLabel="Search follow-ups by customer name, business or phone"
      >
        {q.data && q.data.pending > 0 && (
          <span className="inline-flex items-center rounded-full bg-warn-soft px-3 py-1 text-sm text-warn">
            {q.data.pending} waiting for approval — nothing is sent until you approve.
          </span>
        )}
      </QueueFilterBar>

      {q.isLoading ? (
        <ScrollTable head={FOLLOWUP_HEAD} label="AI Call follow-ups">
          <SkeletonRows cols={FOLLOWUP_HEAD.length} />
        </ScrollTable>
      ) : q.error ? (
        <ErrorNote error={q.error} />
      ) : q.data!.items.length === 0 && term ? (
        <div className={QUEUE_CARD}>
          <NoSearchResults term={term} onClear={() => setView({ search: "", page: 1 })}>
            {status ? " with this status." : "."}
          </NoSearchResults>
        </div>
      ) : q.data!.items.length === 0 ? (
        <div className={QUEUE_CARD}>
          <QueueEmptyState title={status === "PENDING_APPROVAL" ? "Nothing waiting for approval" : "No follow-ups"}>
            Follow-ups are created after AI calls to saved customers (Interested, Follow-up needed, Approved, Callback
            requested, No answer) or added from a customer's call detail.
          </QueueEmptyState>
        </div>
      ) : (
        <>
          <ScrollTable
            head={FOLLOWUP_HEAD}
            label="AI Call follow-ups"
            scrollKey={`${status}:${term}:${page}:${pageSize}`}
            footer={
              <QueuePagination
                page={page}
                pageSize={pageSize}
                total={q.data!.total}
                noun="follow-ups"
                onPage={(p) => setView({ page: p })}
                onPageSize={(n) => setView({ pageSize: n, page: 1 })}
              />
            }
          >
            {q.data!.items.map((f) => {
              const c = f.customer;
              const blocked = !!c?.deletedAt || !!c?.doNotCall;
              return (
                <tr key={f.id} className="border-b border-line-subtle align-top last:border-0">
                  <td className="px-4 py-3">
                    <div className="font-medium">
                      {c?.customerName || "—"}
                      {/* Another language's customer: its "call again" goes out in that language. */}
                      {c?.language && c.language !== "en" && (
                        <span className="ml-1.5">
                          <Badge tone="accent">{AI_CALL_LANGUAGE_NAMES[c.language]}</Badge>
                        </span>
                      )}
                    </div>
                    {c?.businessName && <div className="text-xs text-slate-550">{c.businessName}</div>}
                    {c && <div className="text-[11px] text-slate-400">Stage: {AI_CALL_STAGE_LABELS[c.stage]}</div>}
                  </td>
                  <td className="whitespace-nowrap px-4 py-3 font-mono text-xs">{c ? formatPhoneDisplay(c.phone) : "—"}</td>
                  <td className="px-4 py-3">
                    <div>{f.channel === "WHATSAPP" ? "WhatsApp message" : "Call again"}</div>
                    <div className="text-xs text-slate-550">
                      {f.reason ?? "—"}
                      {f.channel === "CALL" && f.attempt > 1 ? ` · retry ${f.attempt}` : ""}
                    </div>
                  </td>
                  <td className="px-4 py-3 text-xs text-slate-550">
                    {f.channel === "WHATSAPP" ? (
                      f.whatsappTemplateName ? (
                        <>Template: {f.whatsappTemplateName}</>
                      ) : (
                        <span className="text-warn">No template yet — Edit to pick one</span>
                      )
                    ) : (
                      <>At {f.scheduledAt ? formatDateTime(f.scheduledAt) : "—"}</>
                    )}
                    {f.note && <div className="mt-0.5 italic">{f.note}</div>}
                    {f.error && <div className="mt-0.5 text-crit">{f.error}</div>}
                  </td>
                  <td className="px-4 py-3">
                    <Badge tone={STATUS_TONE[f.status]}>{label(f.status)}</Badge>
                    {f.delivery && (
                      <div className="mt-0.5 text-[11px] text-slate-550">
                        → {label(f.delivery.status)}
                        {f.delivery.at ? ` · ${formatDateTime(f.delivery.at)}` : ""}
                      </div>
                    )}
                    {f.decidedByEmail && <div className="text-[11px] text-slate-400">by {f.decidedByEmail}</div>}
                  </td>
                  <td className="px-4 py-3 text-xs text-slate-550">{formatDateTime(f.createdAt)}</td>
                  <td className="px-4 py-3">
                    {f.status !== "PENDING_APPROVAL" && (
                      <div className="flex justify-end">
                        <DeleteHistoryButton
                          path={`/api/ai-call-followups/${f.id}`}
                          what={`follow-up for ${c?.customerName || (c ? formatPhoneDisplay(c.phone) : "this customer")}`}
                          blockedReason={
                            f.status === "APPROVED" && f.channel === "CALL" && !f.aiCallRunId
                              ? "This call is still scheduled. It can be deleted once the call has been made."
                              : null
                          }
                          refresh={[["ai-call-followups"], ["ai-call-customer"], ["send-queue-history-count", "ai-followups"]]}
                          body={
                            <>
                              Removes this follow-up from the Send Queue and from "Download all history". This can't be undone.
                              {f.channel === "WHATSAPP" && f.whatsappBatchId
                                ? " The WhatsApp message it queued stays on the WhatsApp tab."
                                : f.aiCallRunId
                                  ? " The call it made stays in the call history."
                                  : ""}{" "}
                              The customer's timeline notes that it was deleted.
                              {f.channel === "CALL" && f.reason === "No answer" && (
                                <span className="mt-2 block text-warn">
                                  This is a "No answer" retry: once deleted it no longer counts toward the retry limit, so the
                                  customer can get another automatic call-again.
                                </span>
                              )}
                            </>
                          }
                        />
                      </div>
                    )}
                    {f.status === "PENDING_APPROVAL" && (
                      <div className="flex flex-col items-end gap-1.5">
                        <button
                          className="btn-primary px-3 py-1 text-xs"
                          disabled={approve.isPending || earlier.checking || blocked}
                          title={blocked ? "Customer deleted or on the do-not-call list" : undefined}
                          onClick={() => askApprove(f)}
                        >
                          Approve
                        </button>
                        <div className="flex gap-3">
                          <button className="text-xs text-accent-ink hover:underline" onClick={() => setEditing(f)}>
                            Edit
                          </button>
                          <button className="text-xs text-crit hover:underline" disabled={reject.isPending} onClick={() => reject.mutate(f.id)}>
                            Reject
                          </button>
                        </div>
                      </div>
                    )}
                  </td>
                </tr>
              );
            })}
          </ScrollTable>
        </>
      )}

      <Modal open={editing !== null} onClose={() => setEditing(null)} title="Edit follow-up before sending">
        {editing && <EditFollowup key={editing.id} followup={editing} onDone={() => { setEditing(null); refresh(); }} />}
      </Modal>
    </div>
  );
}

function toLocalInput(iso: string | null): string {
  const d = iso ? new Date(iso) : new Date(Date.now() + 3600_000);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`;
}

function EditFollowup({ followup: f, onDone }: { followup: AiCallFollowup; onDone: () => void }) {
  const templates = useWhatsAppTemplateOptions(f.channel === "WHATSAPP");
  const [templateId, setTemplateId] = useState(f.whatsappTemplateId ?? "");
  const [when, setWhen] = useState(toLocalInput(f.scheduledAt));
  const [note, setNote] = useState(f.note ?? "");
  const save = useMutation({
    mutationFn: () =>
      api(`/api/ai-call-followups/${f.id}`, {
        method: "PATCH",
        json: {
          note: note.trim() || null,
          ...(f.channel === "WHATSAPP" ? { whatsappTemplateId: templateId || null } : { scheduledAt: new Date(when).toISOString() }),
        },
        notify: "Follow-up updated",
      }),
    onSuccess: onDone,
  });
  const usable = (templates.data?.items ?? []).filter((t) => t.providerTemplateName);

  return (
    <form
      className="space-y-3"
      onSubmit={(e) => {
        e.preventDefault();
        save.mutate();
      }}
    >
      {f.channel === "WHATSAPP" ? (
        <div>
          <label className="label">Approved WhatsApp template</label>
          <select className="input" value={templateId} onChange={(e) => setTemplateId(e.target.value)}>
            <option value="">— pick a template —</option>
            {usable.map((t) => (
              <option key={t.id} value={t.id}>
                {t.name} ({t.providerTemplateName})
              </option>
            ))}
          </select>
          <p className="mt-1 text-xs text-slate-550">
            Only templates with a Meta template name are listed. The customer's name and business fill the template variables.
          </p>
        </div>
      ) : (
        <div>
          <label className="label">Call again at</label>
          <input type="datetime-local" className="input" value={when} onChange={(e) => setWhen(e.target.value)} required />
        </div>
      )}
      <div>
        <label className="label">Note (internal)</label>
        <textarea className="input min-h-[4rem]" value={note} maxLength={1000} onChange={(e) => setNote(e.target.value)} />
      </div>
      {save.error && <ErrorNote error={save.error} />}
      <div className="flex justify-end gap-2">
        <button type="button" className="btn-ghost" onClick={onDone}>
          Cancel
        </button>
        <button className="btn-primary" disabled={save.isPending || (f.channel === "CALL" && !when)}>
          {save.isPending ? "Saving…" : "Save"}
        </button>
      </div>
    </form>
  );
}

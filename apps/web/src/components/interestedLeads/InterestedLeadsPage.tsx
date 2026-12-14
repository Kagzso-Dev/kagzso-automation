// WhatsApp follow-ups (/whatsapp-followups, /ta/whatsapp-followups, …; the old /interested-leads redirects here) —
// admins and editors, one AI call language per page. PHASE 1 + 2a + Call follow-ups Phase A. Tabs:
//   Leads             interested customers from that language's AI calls: contact, business, call date, interest
//                     (industry + the topic asked, from Phase C's analysis), template copy, status (New / Sent manually /
//                     Sent automatically / Needs review), who sent it and when; consent evidence; "WhatsApp" (admins:
//                     Phase C's send modal — template copy, one listing, preview, every block rule with its reason);
//                     whether the lead was moved to WhatsApp Contacts (tagged "Interested: <field>"); "Approve"
//                     (admins), "Add to opt-out" and "Wrong lead" (admins and editors)
//   Needs review      no consent evidence, the analysis failed or could not tell (with the reason)
//   Shadow decisions  what Full auto WOULD have done with each lead (nothing was sent by it), next to what a person
//                     did: counters, agreement, filters
//   All
//   Templates         Industry → Clients → Listings and the template copies (components/callFollowups/TemplatesTab)
//   Deleted           (admins, migration 0059) soft-deleted leads, with Restore (a warning when the number is on the
//                     opt-out list: it stays Dismissed)
//   Opt-outs          (admins) this feature's opt-out list: masked numbers, the full one in the detail, Remove (OptOutsTab)
//   Auto-sent         (Phase D, shown when Full auto can run or is chosen) what Full auto did, feedback (AutoSentTab)
// Rows keep WhatsApp and Approve visible; the other actions (Add to opt-out, Remove from opt-out, Wrong lead, Dismiss,
// Delete) sit in the row's "…" menu. Admins can tick rows and "Delete selected" (at most 50; LeadDelete.tsx).

import { useEffect, useState, type ReactNode } from "react";
import { keepPreviousData, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "../../lib/api";
import {
  ACTION_LABEL,
  CONSENT_CONFIRM_TEXT,
  DECISION_LABEL,
  filterQuery,
  INTERESTED_LEADS_API,
  INTERESTED_LEADS_KEY,
  MODE_LABEL,
  RESULT_LABEL,
  STATUS_LABEL,
  SUPPRESSION_LABEL,
  useInterestedLeadsConfig,
  BULK_DELETE_MAX,
  type ConsentEvidence,
  type InterestedLeadsConfig,
  type Lead,
  type RestoreResult,
  type ShadowDecision,
  type ShadowFilters,
  type ShadowRow,
  type ShadowSummary,
  type TranscriptLine,
  type UndoDoNotCallResult,
} from "../../lib/interestedLeads";
import { FollowUpSendModal } from "../callFollowups/SendModal";
import { TemplatesTab } from "../callFollowups/TemplatesTab";
import { useConfirm } from "../confirm";
import { PageHeader } from "../PageHeader";
import { RemoveOptOutModal } from "./RemoveOptOutModal";
import { BulkDeleteModal, DeleteLeadModal, RowActionsMenu, type RowAction } from "./LeadDelete";
import { OptOutsTab } from "./OptOutsTab";
import { AutoSentTab } from "./AutoSentTab";
import { useToast } from "../toast";
import { Badge, EmptyState, ErrorNote, Modal, Spinner, Table, Tabs, type BadgeTone } from "../ui";

type Tab = "leads" | "needs_review" | "shadow" | "all" | "templates" | "deleted" | "optouts" | "auto";
const TABS: { value: Tab; label: string }[] = [
  { value: "leads", label: "Leads" },
  { value: "needs_review", label: "Needs review" },
  { value: "templates", label: "Templates" },
  { value: "shadow", label: "Shadow decisions" },
  { value: "all", label: "All" },
];
/** Migration 0059: admins only (the API answers 403 to editors). */
const ADMIN_TABS: { value: Tab; label: string }[] = [
  { value: "deleted", label: "Deleted" },
  { value: "optouts", label: "Opt-outs" },
];
/** Phase D: the Auto-sent review (admins and editors), when Full auto can run or is chosen. */
const AUTO_TAB: { value: Tab; label: string } = { value: "auto", label: "Auto-sent" };
type LeadListTab = Exclude<Tab, "shadow" | "templates" | "optouts" | "auto">;

/** The follow-up status shown in the Leads table (New / Sent manually / Sent automatically / Needs review, else the lead's own). */
export function followUpStatus(l: Pick<Lead, "status" | "sentBy">): string {
  if (l.status === "new") return "New";
  if (l.status === "needs_review") return "Needs review";
  if (l.status === "sent") return l.sentBy === "Full auto" ? "Sent automatically" : "Sent manually";
  return STATUS_LABEL[l.status] ?? l.status;
}

const STATUS_TONE: Record<string, BadgeTone> = { new: "accent", needs_review: "warn", sending: "accent", sent: "ok", failed: "crit", not_interested: "neutral", dismissed: "neutral", analysing: "neutral" };
const DECISION_TONE: Record<ShadowDecision, BadgeTone> = { would_send: "ok", would_queue: "accent", would_review: "warn" };
const when = (d: string | null | undefined) => (d ? new Date(d).toLocaleString() : "—");

export function InterestedLeadsPage({ language = "en" }: { language?: string }) {
  const config = useInterestedLeadsConfig();
  const [tab, setTab] = useState<Tab>("leads");
  if (config.isLoading) return <Spinner />;
  if (config.error) return <ErrorNote error={config.error} />;
  const c = config.data!;
  const languageName = c.languages.find((l) => l.code === language)?.name ?? language;
  return (
    <div>
      <PageHeader title={`WhatsApp follow-ups · ${languageName}`} subtitle={`Customers who showed interest on a ${languageName} AI call. Mode: ${MODE_LABEL[c.effectiveMode]}.`} />
      {c.mode === "off" ? (
        <p role="note" className="mb-4 rounded-lg border border-line bg-surface-muted px-3 py-2 text-sm text-slate-600">
          Interested leads is Off: no call is read and nothing is sent. {c.canEdit ? "Turn it on in Settings → Interested leads." : "An admin can turn it on in Settings."}
        </p>
      ) : null}
      {c.effectiveMode === "shadow" ? (
        <p role="note" className="mb-4 rounded-lg border border-accent/30 bg-accent-soft px-3 py-2 text-sm text-ink">
          Shadow mode: the Full auto rules run on every lead and only log what they would send (see Shadow decisions). Nothing is sent without a person's click.
        </p>
      ) : null}
      {c.effectiveMode === "full_auto" ? (
        <p role="note" className="mb-4 rounded-lg border border-accent/30 bg-accent-soft px-3 py-2 text-sm text-ink">
          Full auto: leads that pass every rule are sent without a click (see Auto-sent). The others wait here for a person, as in Review first.
        </p>
      ) : null}
      {c.paused ? (
        <p role="alert" className="mb-4 rounded-lg border border-crit-line bg-crit-soft/40 px-3 py-2 text-sm text-ink" data-testid="il-paused-banner">
          Full auto is PAUSED: nothing is sent automatically. {c.canEdit ? "See Settings → Interested leads to resume it." : "An admin can resume it in Settings."}
        </p>
      ) : null}
      <Tabs
        tabs={[...TABS, ...(c.canEdit ? ADMIN_TABS : []), ...(c.fullAutoAvailable || c.mode === "full_auto" ? [AUTO_TAB] : [])]}
        value={tab}
        onChange={setTab}
        idPrefix="il"
        ariaLabel="Interested leads"
      />
      <div id="il-panel" role="tabpanel" className="mt-4">
        {tab === "templates" ? (
          <TemplatesTab language={language} languageName={languageName} canEdit={c.canEdit} />
        ) : tab === "optouts" ? (
          c.canEdit ? <OptOutsTab /> : null
        ) : tab === "auto" ? (
          <AutoSentTab canFlag={!!c.canFlag} />
        ) : tab === "shadow" ? (
          <ShadowTab config={c} language={language} />
        ) : (
          <LeadsTab key={language} tab={tab} config={c} language={language} />
        )}
      </div>
    </div>
  );
}

/* ================================================================== consent evidence */

/**
 * 0058: "Said no to WhatsApp" only when the customer really said no; a stop request on the call shows its line;
 * otherwise no consent (a person may confirm it with the call's lines when WhatsApp was offered), or the evidence.
 */
function ConsentState({ lead: l, canUndo = false }: { lead: Lead; canUndo?: boolean }) {
  if (l.stopRequested)
    return (
      <div>
        <div className="text-crit" data-testid="il-consent-state">
          Asked not to be contacted{l.stopLine ? `: “${l.stopLine}”` : ""}
        </div>
        <StopDoNotCall lead={l} canUndo={canUndo} />
      </div>
    );
  if (l.whatsappConsent !== false || l.consent.lines.length) return <Evidence consent={l.consent} confirmed={l.consentConfirmed} />;
  if (l.whatsappDeclined === true)
    return (
      <span className="text-crit" data-testid="il-consent-state">
        Said no to WhatsApp
      </span>
    );
  return (
    <span className="text-warn" data-testid="il-consent-state">
      No WhatsApp consent{l.canOverrideConsent ? " (offered on the call: a person may confirm it with the call's lines)" : ""}
    </span>
  );
}

/**
 * A stop request and the call's AI Call Customer: Do not call set (admins may undo it), undone, or not set — and when
 * nothing was set, the step a person must take (a stop request alone does not stop AI calls).
 */
function StopDoNotCall({ lead, canUndo }: { lead: Lead; canUndo: boolean }) {
  const qc = useQueryClient();
  const toast = useToast();
  const confirm = useConfirm();
  const d = lead.doNotCall;
  const undo = useMutation({
    mutationFn: () => api<UndoDoNotCallResult>(`${INTERESTED_LEADS_API}/leads/${lead.id}/undo-do-not-call`, { method: "POST", notify: false }),
    onSuccess: (r) =>
      toast.success(
        `Do not call undone — stage back to ${r.restoredStage.replace(/_/g, " ").toLowerCase()}${r.stillOnDoNotCallList ? ". The number is still on the do-not-call list for another reason." : ""}`,
      ),
    onError: (err) => toast.fromError(err),
    onSettled: () => void qc.invalidateQueries({ queryKey: INTERESTED_LEADS_KEY }),
  });
  if (d?.state === "set")
    return (
      <div className="text-slate-600" data-testid="il-dnc-state">
        Do not call set on the AI Call Customer: AI calls and “Call again” are blocked ({when(d.at)}).
        {canUndo ? (
          <button
            type="button"
            className="btn-ghost ml-2 py-0.5 text-xs"
            disabled={undo.isPending}
            onClick={async () => {
              if (
                await confirm({
                  title: "Undo Do not call?",
                  body: "The customer gets back the stage they had before and can be called again. Follow-ups that were cancelled are not restored. Only possible while nobody has changed the customer since.",
                  confirmText: "Undo Do not call",
                })
              )
                undo.mutate();
            }}
          >
            Undo Do not call
          </button>
        ) : null}
      </div>
    );
  if (d?.state === "undone")
    return (
      <div className="text-slate-600" data-testid="il-dnc-state">
        Do not call undone by {d.byEmail ?? "an admin"} ({when(d.at)}).
      </div>
    );
  return (
    <div className="text-slate-600" data-testid="il-dnc-state">
      {d?.state === "not_set" && d.detail ? `${d.detail} ` : ""}A stop request alone does not stop AI calls: use “Mark Do not call” on the customer's call detail.
    </div>
  );
}

function Evidence({ consent, confirmed }: { consent: ConsentEvidence; confirmed?: Lead["consentConfirmed"] }) {
  if (!consent.lines.length) return <span className="text-crit">No consent evidence</span>;
  return (
    <details>
      <summary className="cursor-pointer text-ok">Consent evidence ({consent.lines.length} line{consent.lines.length === 1 ? "" : "s"})</summary>
      <ul className="mt-1 space-y-0.5 italic text-slate-600">
        {consent.lines.map((l, i) => (
          <li key={i}>“{l}”</li>
        ))}
      </ul>
      <p className="mt-1 text-slate-550">
        Call {consent.callId ?? "—"} · {when(consent.at)} · {consent.source === "person" ? `ticked by ${consent.byEmail ?? "a person"}` : "found by the AI"}
        {consent.savedAt ? `, saved ${when(consent.savedAt)}` : ""}
      </p>
      {confirmed ? (
        <p className="mt-1 text-slate-600" data-testid="il-consent-confirmed">
          Confirmed by {confirmed.byEmail ?? "a person"} ({when(confirmed.at)}): “{CONSENT_CONFIRM_TEXT}”
        </p>
      ) : null}
    </details>
  );
}

/* ================================================================== leads */

function LeadsTab({ tab, config, language }: { tab: LeadListTab; config: InterestedLeadsConfig; language: string }) {
  const [page, setPage] = useState(1);
  const [search, setSearch] = useState("");
  const [sending, setSending] = useState<Lead | null>(null);
  const [approving, setApproving] = useState<Lead | null>(null);
  const [flagging, setFlagging] = useState<{ lead: Lead; kind: "opt-out" | "wrong-lead" } | null>(null);
  const [unlisting, setUnlisting] = useState<Lead | null>(null);
  // Migration 0059 (admins): delete one, tick rows and "Delete selected", restore from the Deleted tab.
  const [deleting, setDeleting] = useState<Lead | null>(null);
  const [selected, setSelected] = useState<Map<string, Lead>>(new Map());
  const [bulk, setBulk] = useState(false);
  const [restoreWarning, setRestoreWarning] = useState<string | null>(null);
  useEffect(() => {
    setSelected(new Map());
    setRestoreWarning(null);
  }, [tab]);
  const deletedTab = tab === "deleted";
  const canSelect = config.canEdit && !deletedTab;
  const qc = useQueryClient();
  const toast = useToast();
  const confirm = useConfirm();
  const pageSize = 25;
  const q = useQuery({
    queryKey: [...INTERESTED_LEADS_KEY, "leads", tab, language, page, search],
    queryFn: () =>
      api<{ total: number; items: Lead[] }>(
        `${INTERESTED_LEADS_API}/leads?tab=${tab}&language=${encodeURIComponent(language)}&page=${page}&pageSize=${pageSize}${search ? `&search=${encodeURIComponent(search)}` : ""}`,
      ),
    placeholderData: keepPreviousData,
  });
  const dismiss = useMutation({
    mutationFn: (id: string) => api(`${INTERESTED_LEADS_API}/leads/${id}/dismiss`, { method: "POST", notify: false }),
    onSuccess: () => toast.success("Dismissed"),
    onError: (err) => toast.fromError(err),
    onSettled: () => void qc.invalidateQueries({ queryKey: INTERESTED_LEADS_KEY }),
  });
  const restore = useMutation({
    mutationFn: (id: string) => api<RestoreResult>(`${INTERESTED_LEADS_API}/leads/${id}/restore`, { method: "POST", notify: false }),
    onSuccess: (r) => {
      toast.success(`${r.lead.customerName ?? "The lead"} restored`);
      setRestoreWarning(r.warning);
    },
    onError: (err) => toast.fromError(err),
    onSettled: () => void qc.invalidateQueries({ queryKey: INTERESTED_LEADS_KEY }),
  });
  if (q.isLoading) return <Spinner />;
  if (q.error) return <ErrorNote error={q.error} />;
  const d = q.data!;
  const full = selected.size >= BULK_DELETE_MAX;
  const toggle = (l: Lead, on: boolean) =>
    setSelected((m) => {
      const next = new Map(m);
      if (on && next.size < BULK_DELETE_MAX) next.set(l.id, l);
      else if (!on) next.delete(l.id);
      return next;
    });
  const pageAllSelected = d.items.length > 0 && d.items.every((l) => selected.has(l.id));
  const togglePage = (on: boolean) =>
    setSelected((m) => {
      const next = new Map(m);
      for (const l of d.items) {
        if (!on) next.delete(l.id);
        else if (next.size < BULK_DELETE_MAX) next.set(l.id, l);
      }
      return next;
    });
  const head: ReactNode[] = ["Contact", "Business", "Language", "Call", "Interest", "Template", "Status", deletedTab ? "Deleted" : "Sent by", ""];
  if (canSelect)
    head.unshift(
      <input
        key="all"
        type="checkbox"
        aria-label="Select every lead on this page"
        checked={pageAllSelected}
        disabled={!pageAllSelected && full}
        onChange={(e) => togglePage(e.target.checked)}
      />,
    );
  return (
    <div className="space-y-3">
      <input type="search" className="input max-w-xs" placeholder="Search name or phone" aria-label="Search leads" value={search} onChange={(e) => { setSearch(e.target.value); setPage(1); }} />
      {restoreWarning ? (
        <div role="alert" className="flex items-start justify-between gap-3 rounded-lg border border-warn/40 bg-warn-soft px-3 py-2 text-sm text-warn" data-testid="il-restore-warning">
          <span>{restoreWarning}</span>
          <button type="button" className="btn-ghost py-0.5 text-xs" onClick={() => setRestoreWarning(null)}>
            Close
          </button>
        </div>
      ) : null}
      {canSelect && selected.size ? (
        <div className="flex flex-wrap items-center gap-3 rounded-lg border border-line bg-surface-muted px-3 py-2 text-sm" data-testid="il-selection-bar">
          <span>
            {selected.size} selected{full ? ` (at most ${BULK_DELETE_MAX} at a time)` : ""}
          </span>
          <button type="button" className="btn-danger" onClick={() => setBulk(true)}>
            Delete selected
          </button>
          <button type="button" className="btn-ghost" onClick={() => setSelected(new Map())}>
            Clear selection
          </button>
        </div>
      ) : null}
      {!d.items.length ? (
        deletedTab ? (
          <EmptyState title="No deleted leads">Leads an admin deletes show up here and can be restored.</EmptyState>
        ) : (
          <EmptyState title={tab === "needs_review" ? "Nothing needs review" : "No interested leads yet"}>
            {tab === "needs_review" ? "Leads without consent evidence, and failed analyses, show up here with the reason." : "Interested customers from AI calls show up here a few minutes after the call ends."}
          </EmptyState>
        )
      ) : (
        <Table head={head}>
          {d.items.map((l) => (
            <tr key={l.id} className="border-b border-line/60 align-top" data-testid="il-lead-row">
              {canSelect ? (
                <td className="px-4 py-2">
                  <input
                    type="checkbox"
                    aria-label={`Select ${l.customerName ?? l.phone}`}
                    checked={selected.has(l.id)}
                    disabled={!selected.has(l.id) && full}
                    onChange={(e) => toggle(l, e.target.checked)}
                  />
                </td>
              ) : null}
              <td className="px-4 py-2">
                <div className="font-medium text-ink">{l.customerName ?? "—"}</div>
                <div className="text-xs text-slate-550">{l.phone}</div>
              </td>
              <td className="px-4 py-2 text-xs">{l.businessName ?? "—"}</td>
              <td className="px-4 py-2 text-xs">{config.languages.find((x) => x.code === l.language)?.name ?? l.language}</td>
              <td className="whitespace-nowrap px-4 py-2 text-xs text-slate-600">{when(l.callDate)}</td>
              <td className="max-w-xs px-4 py-2 text-xs">
                <div data-testid="il-interest">
                  {l.field ?? "—"} · {l.topic ?? "-"}
                </div>
                {l.snippet ? <div className="italic text-slate-600">“{l.snippet}”</div> : null}
                {l.matchedBy === "stated_conflict" ? (
                  <div className="text-warn" data-testid="il-industry-conflict">
                    Call says: {l.statedBusiness ?? "—"} · contact record: {l.businessName ?? "—"}
                  </div>
                ) : null}
                <ConsentState lead={l} canUndo={config.canEdit} />
                <div className="text-slate-550">Confidence: {l.confidence == null ? "—" : l.confidence.toFixed(2)}</div>
              </td>
              <td className="px-4 py-2 text-xs">{l.copyName ?? l.templateName ?? "—"}</td>
              <td className="px-4 py-2 text-xs">
                <Badge tone={STATUS_TONE[l.status] ?? "neutral"}>{followUpStatus(l)}</Badge>
                {l.result && l.status === "sent" ? <div className="mt-1 text-slate-550">{RESULT_LABEL[l.result]}</div> : null}
                {l.reason ? <div className="mt-1 max-w-[16rem] text-slate-550">{l.reason}</div> : null}
                <ContactState lead={l} />
              </td>
              <td className="px-4 py-2 text-xs">
                {deletedTab ? (
                  <div data-testid="il-deleted-by">
                    <div>{l.deletedByEmail ?? "an admin"}</div>
                    <div className="text-slate-550">{when(l.deletedAt)}</div>
                  </div>
                ) : l.sentBy ? (
                  <>
                    <div>{l.sentBy}</div>
                    <div className="text-slate-550">{when(l.sentByAt)}</div>
                  </>
                ) : (
                  "—"
                )}
              </td>
              <td className="whitespace-nowrap px-4 py-2 text-right">
                {deletedTab ? (
                  config.canEdit ? (
                    <button type="button" className="btn-ghost" disabled={restore.isPending} onClick={() => restore.mutate(l.id)}>
                      Restore
                    </button>
                  ) : null
                ) : (
                  <>
                    {config.canEdit && ["new", "needs_review", "failed"].includes(l.status) && l.canRetry && config.mode !== "off" && (l.whatsappConsent !== false || l.canOverrideConsent) ? (
                      <button type="button" className="btn-primary" onClick={() => setSending(l)}>
                        WhatsApp
                      </button>
                    ) : null}
                    {config.canEdit && ["new", "needs_review"].includes(l.status) && !l.qualifiedAt && !l.wrongLead && !l.suppressed && config.mode !== "off" && (l.whatsappConsent !== false || l.canOverrideConsent) ? (
                      <button type="button" className="btn-ghost ml-2" title="Confirm it as a real interested lead: it goes to WhatsApp Contacts with its tag. Nothing is sent." onClick={() => setApproving(l)}>
                        Approve
                      </button>
                    ) : null}
                    <RowActionsMenu
                      label={`More actions for ${l.customerName ?? l.phone}`}
                      actions={[
                        ...(config.canFlag && !l.suppressed ? [{ label: "Add to opt-out", onSelect: () => setFlagging({ lead: l, kind: "opt-out" }) }] : []),
                        ...(config.canEdit && l.suppressed ? [{ label: "Remove from opt-out", onSelect: () => setUnlisting(l) }] : []),
                        ...(config.canFlag && !l.wrongLead ? [{ label: "Wrong lead", onSelect: () => setFlagging({ lead: l, kind: "wrong-lead" }) }] : []),
                        ...(config.canEdit && ["new", "needs_review", "failed", "not_interested"].includes(l.status)
                          ? [
                              {
                                label: "Dismiss",
                                onSelect: async () => {
                                  if (await confirm({ title: `Dismiss ${l.customerName ?? l.phone}?`, body: "Nothing is sent. The lead stays under All.", confirmText: "Dismiss" })) dismiss.mutate(l.id);
                                },
                              },
                            ]
                          : []),
                        ...(config.canEdit ? [{ label: "Delete", danger: true, onSelect: () => setDeleting(l) }] : []),
                      ] satisfies RowAction[]}
                    />
                  </>
                )}
              </td>
            </tr>
          ))}
        </Table>
      )}
      <Pager page={page} pageSize={pageSize} total={d.total} onPage={setPage} />
      {sending ? <SendModal lead={sending} onClose={() => setSending(null)} /> : null}
      {approving ? <ApproveModal lead={approving} onClose={() => setApproving(null)} /> : null}
      {flagging ? <FlagModal lead={flagging.lead} kind={flagging.kind} unsubscribes={!!config.optOutUnsubscribes} onClose={() => setFlagging(null)} /> : null}
      {unlisting ? <RemoveOptOutModal lead={unlisting} onClose={() => setUnlisting(null)} /> : null}
      {deleting ? <DeleteLeadModal lead={deleting} onClose={() => setDeleting(null)} /> : null}
      {bulk ? (
        <BulkDeleteModal
          leads={[...selected.values()]}
          onClose={() => setBulk(false)}
          onDone={(ids) =>
            setSelected((m) => {
              const next = new Map(m);
              for (const id of ids) next.delete(id);
              return next;
            })
          }
        />
      ) : null}
    </div>
  );
}

/** Phase 2a: moved to WhatsApp Contacts (and how), the Wrong lead flag, the opt-out list. */
function ContactState({ lead }: { lead: Lead }) {
  const c = lead.contact;
  return (
    <div className="mt-1 space-y-0.5">
      {c.result === "created" || c.result === "existing" ? (
        <div data-testid="il-contact-state">
          <Badge tone="ok">{c.result === "created" ? "Added to WhatsApp Contacts" : "Tagged in WhatsApp Contacts"}</Badge>
        </div>
      ) : c.result === "skipped" ? (
        <div className="max-w-[16rem] text-slate-550" data-testid="il-contact-state">
          Not added to WhatsApp Contacts: {c.note}
        </div>
      ) : null}
      {lead.wrongLead ? (
        <div title={`Flagged by ${lead.wrongLead.byEmail ?? "someone"} ${when(lead.wrongLead.at)}`}>
          <Badge tone="crit">Wrong lead</Badge>
        </div>
      ) : null}
      {lead.suppressed && lead.suppressed !== "wrong_lead" ? (
        <div>
          <Badge tone="warn">Opt-out list: {SUPPRESSION_LABEL[lead.suppressed]}</Badge>
        </div>
      ) : null}
    </div>
  );
}

/** The transcript with tick boxes, to give consent evidence by hand (at least one customer line). */
function ConsentPicker({
  leadId,
  ticked,
  onTicked,
  confirmed,
  onConfirmed,
}: {
  leadId: string;
  ticked: number[];
  onTicked: (ticked: number[], customer: boolean) => void;
  confirmed: boolean;
  onConfirmed: (confirmed: boolean) => void;
}) {
  const transcript = useQuery({
    queryKey: [...INTERESTED_LEADS_KEY, "transcript", leadId],
    queryFn: () => api<{ lines: TranscriptLine[] }>(`${INTERESTED_LEADS_API}/leads/${leadId}/transcript`),
    retry: false,
  });
  const lines = transcript.data?.lines ?? [];
  const toggle = (i: number) => {
    const next = ticked.includes(i) ? ticked.filter((x) => x !== i) : [...ticked, i];
    onTicked(next, lines.some((l) => next.includes(l.index) && l.speaker === "customer"));
  };
  return (
    <fieldset className="space-y-1 rounded-lg border border-warn/40 bg-warn-soft px-3 py-2">
      <legend className="px-1 text-sm font-semibold text-ink">Consent evidence: tick the line(s) where the customer agreed to WhatsApp</legend>
      {transcript.isLoading ? <Spinner /> : transcript.error ? <ErrorNote error={transcript.error} /> : null}
      <div className="max-h-64 space-y-0.5 overflow-y-auto">
        {lines.map((l) => (
          <label key={l.index} className={`flex items-start gap-2 text-xs ${l.speaker === "customer" ? "text-ink" : "text-slate-550"}`}>
            <input type="checkbox" className="mt-0.5" checked={ticked.includes(l.index)} onChange={() => toggle(l.index)} />
            <span>{l.text}</span>
          </label>
        ))}
      </div>
      <p className="text-xs text-slate-600">At least one ticked line must be the customer's own. The lines are saved with the lead, with your name.</p>
      {ticked.length ? (
        <label className="flex items-start gap-2 text-xs font-medium text-ink">
          <input type="checkbox" className="mt-0.5" data-testid="il-consent-confirm" checked={confirmed} onChange={(e) => onConfirmed(e.target.checked)} />
          <span>{CONSENT_CONFIRM_TEXT}</span>
        </label>
      ) : null}
    </fieldset>
  );
}

/** "Approve" (admins): a real interested lead with consent → WhatsApp Contacts with its tag. Nothing is sent. */
function ApproveModal({ lead, onClose }: { lead: Lead; onClose: () => void }) {
  const qc = useQueryClient();
  const toast = useToast();
  const needsLines = lead.consent.lines.length === 0;
  const [ticked, setTicked] = useState<number[]>([]);
  const [customerTicked, setCustomerTicked] = useState(false);
  const [confirmed, setConfirmed] = useState(false);
  const approve = useMutation({
    mutationFn: () =>
      api<Lead>(`${INTERESTED_LEADS_API}/leads/${lead.id}/approve`, { method: "POST", json: needsLines ? { consentLines: ticked, consentConfirmed: confirmed } : {}, notify: false }),
    onSuccess: (l) => {
      toast.success(l.contact.result === "skipped" ? `Approved — not added to WhatsApp Contacts: ${l.contact.note}` : `Approved — ${lead.customerName ?? lead.phone} is in WhatsApp Contacts`);
      onClose();
    },
    onSettled: () => void qc.invalidateQueries({ queryKey: INTERESTED_LEADS_KEY }),
  });
  return (
    <Modal open onClose={onClose} title={`Approve ${lead.customerName ?? lead.phone}?`}>
      <div className="space-y-3 text-sm">
        <p className="text-slate-600">
          Confirms a real interested lead that agreed to WhatsApp. It moves to the Leads tab and to WhatsApp Contacts, tagged “Interested: {lead.field ?? "Other"}” (an existing
          contact is only tagged, never changed). Nothing is sent.
        </p>
        {needsLines ? (
          <ConsentPicker
            leadId={lead.id}
            ticked={ticked}
            onTicked={(t, c) => {
              setTicked(t);
              setCustomerTicked(c);
            }}
            confirmed={confirmed}
            onConfirmed={setConfirmed}
          />
        ) : (
          <div className="text-xs">
            <Evidence consent={lead.consent} confirmed={lead.consentConfirmed} />
          </div>
        )}
        {approve.error ? <ErrorNote error={approve.error} /> : null}
        <div className="flex justify-end gap-2">
          <button type="button" className="btn-ghost" onClick={onClose}>
            Cancel
          </button>
          <button type="button" className="btn-primary" disabled={(needsLines && (!customerTicked || !confirmed)) || approve.isPending} onClick={() => approve.mutate()}>
            Approve
          </button>
        </div>
      </div>
    </Modal>
  );
}

/** "Add to opt-out" / "Wrong lead" (admins and editors). */
function FlagModal({ lead, kind, unsubscribes = false, onClose }: { lead: Lead; kind: "opt-out" | "wrong-lead"; unsubscribes?: boolean; onClose: () => void }) {
  const qc = useQueryClient();
  const toast = useToast();
  const [reason, setReason] = useState<"opted_out" | "do_not_contact">("opted_out");
  const [note, setNote] = useState("");
  const who = lead.customerName ?? lead.phone;
  const flag = useMutation({
    mutationFn: () =>
      api(`${INTERESTED_LEADS_API}/leads/${lead.id}/${kind}`, { method: "POST", json: kind === "opt-out" ? { reason, note: note.trim() || null } : { note: note.trim() || null }, notify: false }),
    onSuccess: () => {
      toast.success(kind === "opt-out" ? `${who} is on the opt-out list` : `${who} marked as a wrong lead`);
      onClose();
    },
    onSettled: () => void qc.invalidateQueries({ queryKey: INTERESTED_LEADS_KEY }),
  });
  return (
    <Modal open onClose={onClose} title={kind === "opt-out" ? `Add ${who} to the opt-out list?` : `Mark ${who} as a wrong lead?`}>
      <div className="space-y-3 text-sm">
        <p className="text-slate-600">
          {kind === "wrong-lead"
            ? "Flags the AI's mistake (it counts in the false-positive rate) and puts the number on the opt-out list. "
            : ""}
          The number ({lead.waPhone ?? lead.phone}) gets no new lead, no “Interested” tag and no message from Interested leads, in any mode. Its open leads are closed and a message still
          waiting is cancelled.{" "}
          {kind === "opt-out" && reason === "opted_out" && unsubscribes
            ? "Its WhatsApp contact is also set to Unsubscribed (if Active or Paused), so it gets no WhatsApp bulk or scheduled message and no AI call."
            : "The WhatsApp contact itself is not changed or deleted."}
        </p>
        {kind === "opt-out" ? (
          <div>
            <label className="label" htmlFor="il-optout-reason">
              Reason
            </label>
            <select id="il-optout-reason" className="input" value={reason} onChange={(e) => setReason(e.target.value as typeof reason)}>
              <option value="opted_out">The customer opted out</option>
              <option value="do_not_contact">Do not contact</option>
            </select>
          </div>
        ) : null}
        <div>
          <label className="label" htmlFor="il-flag-note">
            Note (optional)
          </label>
          <input id="il-flag-note" className="input" maxLength={300} value={note} onChange={(e) => setNote(e.target.value)} />
        </div>
        {flag.error ? <ErrorNote error={flag.error} /> : null}
        <div className="flex justify-end gap-2">
          <button type="button" className="btn-ghost" onClick={onClose}>
            Cancel
          </button>
          <button type="button" className="btn-danger" disabled={flag.isPending} onClick={() => flag.mutate()}>
            {kind === "opt-out" ? "Add to opt-out" : "Mark wrong lead"}
          </button>
        </div>
      </div>
    </Modal>
  );
}

/** Phase C: the "WhatsApp" modal (components/callFollowups/SendModal), with this page's consent evidence / tick-boxes. */
function SendModal({ lead, onClose }: { lead: Lead; onClose: () => void }) {
  const needsLines = lead.consent.lines.length === 0;
  const [ticked, setTicked] = useState<number[]>([]);
  const [customerTicked, setCustomerTicked] = useState(false);
  const [confirmed, setConfirmed] = useState(false);
  return (
    <FollowUpSendModal
      lead={lead}
      onClose={onClose}
      consentLines={needsLines ? ticked : undefined}
      consentConfirmed={needsLines ? confirmed : undefined}
      consentReady={!needsLines || (customerTicked && confirmed)}
      consent={
        needsLines ? (
          <ConsentPicker
            leadId={lead.id}
            ticked={ticked}
            onTicked={(t, c) => {
              setTicked(t);
              setCustomerTicked(c);
            }}
            confirmed={confirmed}
            onConfirmed={setConfirmed}
          />
        ) : (
          <div className="text-xs">
            <Evidence consent={lead.consent} confirmed={lead.consentConfirmed} />
          </div>
        )
      }
    />
  );
}

/* ================================================================== Shadow decisions */

const EMPTY: ShadowFilters = { from: "", to: "", decision: "", field: "", language: "" };

function ShadowTab({ config, language }: { config: InterestedLeadsConfig; language: string }) {
  const [filters, setFilters] = useState<ShadowFilters>({ ...EMPTY, language });
  const [page, setPage] = useState(1);
  const pageSize = 25;
  const q = useQuery({
    queryKey: [...INTERESTED_LEADS_KEY, "shadow", filters, page],
    queryFn: () => api<{ total: number; items: ShadowRow[]; summary: ShadowSummary }>(`${INTERESTED_LEADS_API}/shadow?${filterQuery(filters)}&page=${page}&pageSize=${pageSize}`),
    placeholderData: keepPreviousData,
  });
  const set = (p: Partial<ShadowFilters>) => {
    setFilters((f) => ({ ...f, ...p }));
    setPage(1);
  };
  const d = q.data;
  const fieldsSeen = [...new Set((d?.items ?? []).map((r) => r.field).filter((f): f is string => !!f))];
  return (
    <div className="space-y-4">
      <p className="text-sm text-slate-600">What Full auto would have done with each lead while the mode was Shadow. Nothing here was sent by Full auto: compare it with what a person did.</p>
      {d ? (
        <>
          <div className="grid gap-3 sm:grid-cols-3 lg:grid-cols-6" aria-label="Shadow counters">
            <Stat label="Decisions" value={d.summary.total} />
            <Stat label="Would send" value={d.summary.byDecision.would_send} />
            <Stat label="Would send later" value={d.summary.byDecision.would_queue} sub="sending hours / daily cap" />
            <Stat label="Would hold" value={d.summary.byDecision.would_review} sub="Needs review" />
            <Stat label="Agree with people" value={d.summary.comparison.agree} sub={`${d.summary.comparison.pending} not decided yet`} />
            <Stat label="Disagree" value={d.summary.comparison.disagree} sub={`${d.summary.comparison.wouldSendDismissed} would-send dismissed · ${d.summary.comparison.wouldReviewSent} held but sent`} />
          </div>
          <p className="text-xs text-slate-550" data-testid="il-shadow-progress">
            Shadow run: {d.summary.progress.days} of {d.summary.progress.needDays} days, {d.summary.progress.decisions} of {d.summary.progress.needDecisions} decisions
            {d.summary.progress.ready ? " — enough for Full auto (Phase 2)" : ""}
            {d.summary.progress.running ? " (running)" : d.summary.progress.startedAt ? " (ended)" : " (not started)"}.
          </p>
          <p className="text-xs text-slate-550" data-testid="il-shadow-deleted-note">
            The decision count includes decisions on leads that were later deleted; the list and the counters above leave them out.
          </p>
        </>
      ) : null}
      <div className="flex flex-wrap items-end gap-3">
        <Filter label="From" id="il-from">
          <input id="il-from" type="date" className="input" value={filters.from} onChange={(e) => set({ from: e.target.value })} />
        </Filter>
        <Filter label="To" id="il-to">
          <input id="il-to" type="date" className="input" value={filters.to} onChange={(e) => set({ to: e.target.value })} />
        </Filter>
        <Filter label="Decision" id="il-decision">
          <select id="il-decision" className="input" value={filters.decision} onChange={(e) => set({ decision: e.target.value })}>
            <option value="">Any</option>
            {config.decisions.map((x) => (
              <option key={x} value={x}>
                {DECISION_LABEL[x]}
              </option>
            ))}
          </select>
        </Filter>
        <Filter label="Field" id="il-field">
          <input id="il-field" className="input" list="il-fields-seen" placeholder="Any" value={filters.field} onChange={(e) => set({ field: e.target.value })} />
          <datalist id="il-fields-seen">
            {fieldsSeen.map((f) => (
              <option key={f} value={f} />
            ))}
          </datalist>
        </Filter>
        <Filter label="Language" id="il-lang">
          <select id="il-lang" className="input" value={filters.language} onChange={(e) => set({ language: e.target.value })}>
            <option value="">Any</option>
            {config.languages.map((l) => (
              <option key={l.code} value={l.code}>
                {l.name}
              </option>
            ))}
          </select>
        </Filter>
      </div>
      {q.isLoading ? <Spinner /> : q.error ? <ErrorNote error={q.error} /> : !d?.items.length ? (
        <EmptyState title="No Shadow decisions yet">Switch the mode to Shadow in Settings. Each interested lead then gets a decision here, with the reason.</EmptyState>
      ) : (
        <Table head={["Decided", "Contact", "Field / language", "Template", "Confidence", "Full auto would…", "A person…"]}>
          {d.items.map((r) => (
            <tr key={r.id} className="border-b border-line/60 align-top">
              <td className="whitespace-nowrap px-4 py-2 text-xs text-slate-600">{when(r.decidedAt)}</td>
              <td className="px-4 py-2">
                <div className="font-medium text-ink">{r.customerName ?? "—"}</div>
                <div className="text-xs text-slate-550">{r.phone ?? "—"}</div>
              </td>
              <td className="px-4 py-2 text-xs">
                <div>{r.field ?? "—"}</div>
                <div className="text-slate-550">{config.languages.find((x) => x.code === r.language)?.name ?? r.language}</div>
              </td>
              <td className="px-4 py-2 text-xs">{r.templateName ?? "—"}</td>
              <td className="px-4 py-2 text-xs tabular-nums">
                {r.confidence == null ? "—" : r.confidence.toFixed(2)}
                <span className="text-slate-550"> / {r.threshold.toFixed(2)}</span>
              </td>
              <td className="max-w-xs px-4 py-2 text-xs">
                <Badge tone={DECISION_TONE[r.decision]}>{DECISION_LABEL[r.decision]}</Badge>
                <div className="mt-1 text-slate-600">{r.reason}</div>
              </td>
              <td className="px-4 py-2 text-xs">
                <div>{ACTION_LABEL[r.personAction]}</div>
                {r.personTemplateName && r.personAction === "sent" ? <div className="text-slate-550">{r.personTemplateName}</div> : null}
                {r.agreement !== "pending" ? <Badge tone={r.agreement === "agree" ? "ok" : "crit"}>{r.agreement === "agree" ? "Agrees" : "Disagrees"}</Badge> : null}
              </td>
            </tr>
          ))}
        </Table>
      )}
      {d ? <Pager page={page} pageSize={pageSize} total={d.total} onPage={setPage} /> : null}
    </div>
  );
}

function Stat({ label, value, sub }: { label: string; value: ReactNode; sub?: string }) {
  return (
    <div className="rounded-xl border border-line/70 bg-surface p-4 shadow-card">
      <div className="text-[11px] font-semibold uppercase tracking-[0.06em] text-slate-550">{label}</div>
      <div className="mt-1 text-2xl font-semibold tabular-nums text-ink">{value}</div>
      {sub ? <div className="mt-0.5 text-xs text-slate-550">{sub}</div> : null}
    </div>
  );
}

function Filter({ label, id, children }: { label: string; id: string; children: ReactNode }) {
  return (
    <div>
      <label className="label" htmlFor={id}>
        {label}
      </label>
      {children}
    </div>
  );
}

function Pager({ page, pageSize, total, onPage }: { page: number; pageSize: number; total: number; onPage: (p: number) => void }) {
  if (total <= pageSize) return <p className="text-xs text-slate-550">{total} total</p>;
  return (
    <div className="flex items-center justify-between text-xs text-slate-550">
      <span>{total} total</span>
      <span className="flex gap-2">
        <button type="button" className="btn-ghost" disabled={page <= 1} onClick={() => onPage(page - 1)}>
          Previous
        </button>
        <button type="button" className="btn-ghost" disabled={page * pageSize >= total} onClick={() => onPage(page + 1)}>
          Next
        </button>
      </span>
    </div>
  );
}

import { FailureHelpBox } from "./FailureHelpBox";
import { AutoSwitches } from "./followups/AutoSwitch";
import { useCustomerReceived } from "../lib/earlierMessages";
import { earlierNoteText, ReceivedBadge } from "./followups/EarlierMessages";
import { NotSentLine } from "./followups/Hold";
import { autoSkipText, reasonText, stageName, willSendText } from "./followups/leads";
import { useEffect, useMemo, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { CallRecording, RecordingBadge, useRecordingStatuses } from "./CallRecording";
import {
  AI_CALL_CONTACT_GENDER_LABELS,
  AI_CALL_CUSTOMER_FIELDS,
  AI_CALL_LANGUAGE_NAMES,
  AI_CALL_MANUAL_STAGES,
  AI_CALL_STAGE_LABELS,
  AI_CALL_STAGES,
  archiveReasonLabel,
  archivedDuplicateOf,
  checkAiCallCustomerRow,
  displayIndustry,
  formatPhoneDisplay,
  industryColumn,
  industryEdit,
  industryText,
  noAnswerLimitNote,
  parseOptIn,
  pickIndustryColumn,
  stageLabelWithAttempts,
  type AiCallContactGender,
  type AiCallCustomerColumnMapping,
  type AiCallCustomerField,
  type AiCallLanguage,
  type AiCallStage,
  readFullName,
} from "@dispatch/shared";
import { GenderCell, GenderGuessNote, ImportGenderCell, useGenderGuesses } from "./Gender";
import { LastNameColumn, useSavedRowNotes } from "./ImportPreview";
import { IndustryField } from "./IndustryField";
import { t } from "../i18n";
import { api, ApiError } from "../lib/api";
import { useAuth } from "../lib/auth";
import { useAiCallsConfig, type AiCallsConfig } from "../lib/aiCalls";
import { isEnglish, useAiCallLanguage, useLanguageReady, withLanguage } from "../lib/aiCallLanguage";
import { AiCallLanguageNotice } from "./AiCallLanguageNotice";
import { RunningCallsNote } from "./RunningCallsNote";
import {
  downloadSample,
  exportCustomers,
  openLanguages,
  STAGE_TONE,
  useAiCallCustomerDetail,
  type AddToLanguageResult,
  type AiCallCustomer,
  type AiCallCustomerPage,
  type CopyToLanguageResult,
  type CustomerSheet,
  type ImportSummary,
  type TimelineItem,
  type LanguageImportSummary,
} from "../lib/aiCallCustomers";
import { formatDateTime } from "../lib/schedule";
import { ArchiveRestore, Copy, Download, PhoneCall, Plus, Trash2, Upload } from "lucide-react";
import { FILTER_ROW, FILTER_SELECT, PageHeader, ROW_ACTIONS_CELL, TABLE_ROW } from "./PageHeader";
import { ListSearch, NoSearchResults, useListSearch } from "./ListSearch";
import { BulkActionBar } from "./BulkActionBar";
import { AiCallModal } from "./AiCallModal";
import { Icon } from "./icons";
import { PhoneInput, phoneInputOk } from "./PhoneInput";
import { useConfirm } from "./confirm";
import { useToast } from "./toast";
import { useRestoredRows } from "./restoredRows";
import { TrainingFromCallButton } from "./TrainingFromCall";
import { ImportCountsSummary, OverLimitNote } from "./ImportSummary";
import { CallInsightsLine, InterestBadge } from "./CallInsights";
import { Badge, EmptyState, ErrorNote, Modal, Spinner, Table, type BadgeTone } from "./ui";
import { SectionHardStopButton, SectionHardStopStatus } from "./HardStopButton";
import { SendScheduleCard } from "./SendScheduleCard"; // renders nothing unless ENABLE_CALL_SCHEDULE
import { ContactStatsBar } from "./ContactStatsBar";
import { importFilterStepOn, useImportFilterStep } from "../lib/importFilter";
import { VoicecallImportFilter, withPickedGender } from "./ImportFilterFlows";

/** Edit / Delete stay at the right edge while a wide table scrolls sideways (not on phones, where they would cover it). */
const STAYS_IN_VIEW = "bg-surface sm:sticky sm:right-0 sm:shadow-[inset_1px_0_0_rgb(var(--c-line)/0.7)] [tr:hover>&]:bg-[rgb(var(--c-tint))]";

/**
 * "AI Call Customers" page (/ai-call-customers): saved customers for AI voice calls.
 * Separate from the email contacts table (own API: /api/ai-call-customers).
 * "Call selected" opens the AI Call modal with the ticked customers preloaded;
 * call results set a suggested stage that an admin reviews in the detail view.
 */
export function AiCallCustomersPanel({ config }: { config: AiCallsConfig }) {
  const qc = useQueryClient();
  const confirm = useConfirm();
  const toast = useToast();
  // This page's list: English, or another language's own list (/ta/ai-call-customers, …).
  const language = useAiCallLanguage();
  const [gender, setGender] = useState("");
  const [stage, setStage] = useState("");
  const [page, setPage] = useState(1);
  // The search box: name, industry, email or phone (with or without +91), over every customer of this language's
  // list (the API searches); a new search → page 1.
  const search = useListSearch(() => setPage(1));
  const term = search.term;
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [editing, setEditing] = useState<AiCallCustomer | "new" | null>(null);
  const [importOpen, setImportOpen] = useState(false);
  const [detailId, setDetailId] = useState<string | null>(null);
  const [callIds, setCallIds] = useState<string[] | null>(null);
  const [copyIds, setCopyIds] = useState<string[] | null>(null);
  const isAdmin = useAuth().user?.role === "ADMIN";
  // Other language lists the ticked customers can be copied into (switched on in Settings).
  const copyTargets = openLanguages(config.languages, language).slice(1);

  /** This list, its search and its filters: the same for the page and the export. */
  const listParams = (p: URLSearchParams) => {
    if (!isEnglish(language)) p.set("language", language);
    if (term) p.set("search", term);
    if (gender) p.set("gender", gender);
    if (stage) p.set("stage", stage);
    return p;
  };
  const query = useQuery({
    queryKey: ["ai-call-customers", language, term, gender, stage, page],
    queryFn: () => {
      const p = listParams(new URLSearchParams({ page: String(page), pageSize: "25" }));
      return api<AiCallCustomerPage>(`/api/ai-call-customers?${p}`);
    },
    refetchInterval: (q) => ((q.state.data?.items ?? []).some((c) => c.stage === "QUEUED" || c.stage === "CALLING") ? 5000 : false),
  });
  useEffect(() => setSelected(new Set()), [term, gender, stage, page]);

  const items = query.data?.items ?? [];
  // The "Archived" filter: ticked customers can only be restored (Call / Copy / Delete selected need them restored first).
  const archivedView = stage === "ARCHIVED";
  const selectable = archivedView ? items : items.filter((c) => !c.archivedAt);
  const allOnPage = selectable.length > 0 && selectable.every((c) => selected.has(c.id));
  const toggle = (id: string, on: boolean) =>
    setSelected((prev) => {
      const next = new Set(prev);
      if (on) next.add(id);
      else next.delete(id);
      return next;
    });

  // Restore an archived customer to the list (its call history stays, so the schedule never calls it with the same flow again).
  // It goes back first in the list, so the page goes there (from the Restore filter) and marks it.
  const restored = useRestoredRows(["ai-call-customers"]);
  const showList = () => {
    setStage("");
    setPage(1);
  };
  /** Restored from a dialog: the filters and the search may not match that customer, so they are cleared. */
  const showWholeList = () => {
    search.setText("");
    setGender("");
    showList();
  };
  const restore = useMutation({
    mutationFn: (id: string) => api<{ restored: boolean }>(`/api/ai-call-customers/${id}/restore`, { method: "POST", notify: false }),
    onSuccess: (_r, id) => void restored.show([id], showList),
    onError: restored.failed,
  });
  const restoreMany = useMutation({
    mutationFn: (ids: string[]) =>
      api<{ restored: number }>("/api/ai-call-customers/restore", { method: "POST", json: { ids }, notify: false }),
    onSuccess: (r, ids) => {
      setSelected(new Set());
      void restored.show(ids, showList, t("restore.done", { count: r.restored }));
    },
    onError: restored.failed,
  });

  const del = useMutation({
    mutationFn: (ids: string[]) =>
      api<{ deleted: number }>("/api/ai-call-customers/delete", { method: "POST", json: { ids }, notify: false }),
    onSuccess: (r) => {
      toast.success(`${r.deleted} customer${r.deleted === 1 ? "" : "s"} deleted`);
      setSelected(new Set());
      void qc.invalidateQueries({ queryKey: ["ai-call-customers"] });
    },
    onError: (err) => toast.fromError(err, "Could not delete"),
  });

  const exportList = useMutation({
    mutationFn: () => exportCustomers(listParams(new URLSearchParams())),
    onError: (err) => toast.fromError(err, t("contacts.exportFailed")),
  });

  async function confirmDelete(ids: string[], label: string) {
    const ok = await confirm({
      title: `Delete ${label}?`,
      body: "They leave this list and their pending follow-ups are cancelled. Call history and do-not-call status are kept.",
      confirmText: "Delete",
      tone: "danger",
    });
    if (ok) del.mutate(ids);
  }

  // Calls need this language's voice backend (Tamil / Hindi / Kannada pages exist before it is set up).
  const { ready } = useLanguageReady();
  const canCall = ready && config.canStart;

  return (
    <div>
      <PageHeader
        title="Voicecall Contact"
        badge={AI_CALL_LANGUAGE_NAMES[language]}
        subtitle={
          isEnglish(language)
            ? "Customers for AI voice calls, their call stage and follow-ups. Separate from email and WhatsApp contacts."
            : "This language's own customer list: they are called only with its call flows, in its language. The same number can also be in other languages' lists; do-not-call applies to every list."
        }
        dangerAction={<SectionHardStopButton section="CALLS" language={language} />}
        secondaryActions={[
          { label: "Import file", icon: Upload, onClick: () => setImportOpen(true) },
          {
            label: exportList.isPending ? t("contacts.exporting") : t("contacts.export"),
            icon: Download,
            disabled: exportList.isPending,
            onClick: () => exportList.mutate(),
          },
        ]}
        primaryAction={{ label: "Add contact", icon: Plus, onClick: () => setEditing("new") }}
      />
      <SectionHardStopStatus section="CALLS" language={language} aside={<AutoSwitches />} />
      <SendScheduleCard channel={`calls-${language}`} />
      {/* This language's customers only (GET /api/contacts/stats?channel=calls-<language>). */}
      <ContactStatsBar channel={`calls-${language}`} listKey="ai-call-customers" />

      <AiCallLanguageNotice>You can already add and import this language's customers; calling them starts working once it is.</AiCallLanguageNotice>
      <RunningCallsNote />

      <div className={FILTER_ROW}>
        <select
          className={FILTER_SELECT}
          aria-label="Gender filter"
          value={gender}
          onChange={(e) => {
            setGender(e.target.value);
            setPage(1);
          }}
        >
          <option value="">All genders</option>
          <option value="male">Male</option>
          <option value="female">Female</option>
          <option value="unspecified">Not specified</option>
        </select>
        <select
          className={FILTER_SELECT}
          aria-label="Call stage filter"
          value={stage}
          onChange={(e) => {
            setStage(e.target.value);
            setPage(1);
          }}
        >
          <option value="">All call stages</option>
          {AI_CALL_STAGES.map((s) => (
            <option key={s} value={s}>
              {AI_CALL_STAGE_LABELS[s]}
            </option>
          ))}
          <option value="ARCHIVED">Call completed</option>
        </select>
        <ListSearch value={search.text} onChange={search.setText} label="Search customers" placeholder={t("contacts.searchCalls")} />
      </div>

      {/* Actions on the ticked customers (shown only while some are ticked). */}
      <BulkActionBar
        count={selected.size}
        onClear={() => setSelected(new Set())}
        actions={archivedView ? [
          {
            label: `Restore (${selected.size})`,
            icon: ArchiveRestore,
            disabled: restoreMany.isPending,
            title: "Bring the ticked customers back to the list, in the stage they had",
            onClick: () => restoreMany.mutate([...selected]),
          },
        ] : [
          {
            label: `Start voice call (${selected.size})`,
            icon: PhoneCall,
            disabled: !canCall,
            title: canCall
              ? "Call the ticked customers with the AI voice agent"
              : isEnglish(language)
                ? "Set VOICE_BACKEND_URL and VOICE_BACKEND_API_KEY to enable AI calls"
                : `Set VOICE_BACKEND_URL_${language.toUpperCase()} (this language's voice backend) to enable calls`,
            onClick: () => setCallIds([...selected]),
          },
          isAdmin &&
            copyTargets.length > 0 && {
              label: `Copy to other languages (${selected.size})`,
              icon: Copy,
              onClick: () => setCopyIds([...selected]),
            },
          {
            label: `Delete (${selected.size})`,
            icon: Trash2,
            tone: "danger",
            disabled: del.isPending,
            onClick: () => confirmDelete([...selected], `${selected.size} customer${selected.size === 1 ? "" : "s"}`),
          },
        ]}
      />

      {query.isLoading ? (
        <Spinner />
      ) : query.error ? (
        <ErrorNote error={query.error} />
      ) : items.length === 0 && term ? (
        <NoSearchResults card term={term} onClear={() => search.setText("")}>
          {gender || stage ? " with these filters." : "."}
        </NoSearchResults>
      ) : items.length === 0 && !gender && !stage && page === 1 ? (
        <EmptyState icon="phone" title="No AI call customers yet">
          Add customers one by one or import an Excel / CSV file, then call them with the AI voice agent.
        </EmptyState>
      ) : (
        <>
          <Table
            head={[
              <input
                key="all"
                type="checkbox"
                className="align-middle"
                aria-label="Select all customers on this page"
                checked={allOnPage}
                ref={(el) => {
                  if (el) el.indeterminate = !allOnPage && selectable.some((c) => selected.has(c.id));
                }}
                disabled={selectable.length === 0}
                onChange={(e) =>
                  setSelected((prev) => {
                    const next = new Set(prev);
                    for (const c of selectable) e.target.checked ? next.add(c.id) : next.delete(c.id);
                    return next;
                  })
                }
              />,
              "Name",
              "Gender",
              "Phone",
              t("contacts.industry"),
              t("contacts.email"),
              "Follow-up detail",
              "Call stage",
              "Added",
              "",
            ]}
          >
            {items.map((c) => (
              <tr key={c.id} className={TABLE_ROW} {...restored.row(c.id)}>
                <td className="px-4 py-2.5">
                  <input
                    type="checkbox"
                    className="align-middle"
                    aria-label={`Select ${c.customerName ?? c.phone}`}
                    checked={selected.has(c.id)}
                    disabled={!!c.archivedAt && !archivedView}
                    title={c.archivedAt && !archivedView ? "In Call completed: restore it first" : undefined}
                    onChange={(e) => toggle(c.id, e.target.checked)}
                  />
                </td>
                <td className="px-4 py-2.5 font-medium">
                  <button className="text-left hover:underline" onClick={() => setDetailId(c.id)}>
                    {c.customerName || "—"}
                  </button>
                </td>
                <td className="px-4 py-2.5">
                  <GenderCell list="voicecall" contact={c} name={c.customerName ?? ""} queryKey={["ai-call-customers"]} />
                </td>
                <td className="whitespace-nowrap px-4 py-2.5 font-mono text-xs">{formatPhoneDisplay(c.phone)}</td>
                <td className="px-4 py-2.5">{industryText(c)}</td>
                <td className="max-w-[13rem] px-4 py-2.5">
                  <span className="block truncate" title={c.email ?? undefined}>
                    {c.email || "—"}
                  </span>
                </td>
                <td className="max-w-[16rem] px-4 py-2.5">
                  <span className="block truncate text-slate-550" title={c.followUpDetail ?? undefined}>
                    {c.followUpDetail || "—"}
                  </span>
                </td>
                <td className="whitespace-nowrap px-4 py-2.5">
                  <button onClick={() => setDetailId(c.id)} title="Open call detail">
                    <StageBadge stage={c.stage} noAnswerCount={c.noAnswerCount} noAnswerMax={query.data?.noAnswerMax} />
                  </button>
                  <NoAnswerLimitNote stage={c.stage} noAnswerCount={c.noAnswerCount} noAnswerMax={query.data?.noAnswerMax} />
                  {c.lastInsight?.interest && (
                    <div className="mt-0.5 text-[11px] text-slate-550" title="Interest on the latest AI Agent call (the stage is separate)">
                      Interest: <InterestBadge interest={c.lastInsight.interest} />
                    </div>
                  )}
                  {c.archivedAt && (
                    <div className="mt-0.5" title={`Moved to Call completed ${new Date(c.archivedAt).toLocaleString()}`}>
                      <Badge tone="neutral">Call completed{c.archiveReason ? ` · ${archiveReasonLabel(c.archiveReason)}` : ""}</Badge>
                    </div>
                  )}
                  {c.needsReview && <div className="mt-0.5 text-[11px] text-warn">suggested — review</div>}
                  {c.doNotCallSetIn && (
                    <div className="mt-0.5 text-[11px] text-crit" title="Never called from any list">
                      Do not call (set in {AI_CALL_LANGUAGE_NAMES[c.doNotCallSetIn]})
                    </div>
                  )}
                </td>
                <td className="px-4 py-2.5 text-slate-550">{new Date(c.createdAt).toLocaleDateString()}</td>
                <td className={`${ROW_ACTIONS_CELL} ${STAYS_IN_VIEW}`}>
                  <div className="flex items-center justify-end gap-3">
                    {c.archivedAt && (
                      <button
                        className="text-xs font-medium text-accent-ink hover:underline disabled:opacity-50"
                        disabled={restore.isPending}
                        title="Bring this customer back to the list"
                        onClick={() => restore.mutate(c.id)}
                      >
                        Restore
                      </button>
                    )}
                    <button className="text-xs text-accent-ink hover:underline" onClick={() => setEditing(c)}>
                      Edit
                    </button>
                    <button
                      className="text-xs text-crit hover:underline disabled:opacity-50"
                      disabled={del.isPending}
                      onClick={() => confirmDelete([c.id], c.customerName || formatPhoneDisplay(c.phone))}
                    >
                      Delete
                    </button>
                  </div>
                </td>
              </tr>
            ))}
          </Table>
          {items.length === 0 && <p className="mt-3 text-sm text-slate-550">No customers match these filters.</p>}
          <Pager page={query.data!.page} pageSize={query.data!.pageSize} total={query.data!.total} onChange={setPage} />
        </>
      )}

      <CustomerFormModal
        key={editing === "new" ? "new" : (editing?.id ?? "none")}
        customer={editing}
        onClose={() => setEditing(null)}
        onRestored={(id) => void restored.show([id], showWholeList)}
      />
      <ImportCustomersModal open={importOpen} onClose={() => setImportOpen(false)} />
      <CopyToLanguagesModal
        key={copyIds ? copyIds.join(",") : "none"}
        ids={copyIds}
        onClose={(copied) => {
          setCopyIds(null);
          if (copied) setSelected(new Set());
        }}
      />
      <CustomerDetailModal id={detailId} onClose={() => setDetailId(null)} onCallsAllowed={(id) => void restored.show([id], showWholeList, "Calls allowed again")} />
      <AiCallModal
        open={callIds !== null}
        onClose={() => {
          setCallIds(null);
          void qc.invalidateQueries({ queryKey: ["ai-call-customers"] });
        }}
        config={config}
        preselectedCustomerIds={callIds ?? undefined}
      />
    </div>
  );
}

/** The stage; "No answer (1/3)" when the no-answer count and limit are given (No answer retry). */
export function StageBadge({ stage, noAnswerCount, noAnswerMax }: { stage: AiCallStage; noAnswerCount?: number; noAnswerMax?: number }) {
  return <Badge tone={STAGE_TONE[stage]}>{stageLabelWithAttempts(stage, noAnswerCount, noAnswerMax)}</Badge>;
}

/** "No answer ×3" under a Not interested the no-answer limit set; nothing otherwise. */
function NoAnswerLimitNote({ stage, noAnswerCount, noAnswerMax }: { stage: AiCallStage; noAnswerCount?: number; noAnswerMax?: number }) {
  const note = noAnswerLimitNote(stage, noAnswerCount, noAnswerMax);
  return note ? (
    <div className="mt-0.5 text-[11px] text-slate-550" title="Moved to Not interested automatically: no answer on every attempt">
      {note}
    </div>
  ) : null;
}

/** "male" -> "Male", "unspecified" -> "Not specified"; any older value as it is. */
const genderLabel = (g: string | null | undefined) =>
  (g && AI_CALL_CONTACT_GENDER_LABELS[g as keyof typeof AI_CALL_CONTACT_GENDER_LABELS]) || g || "";

function Pager({ page, pageSize, total, onChange }: { page: number; pageSize: number; total: number; onChange: (p: number) => void }) {
  const pages = Math.max(1, Math.ceil(total / pageSize));
  return (
    <div className="mt-3 flex items-center justify-between text-sm text-slate-550">
      <span>
        {total} customer{total === 1 ? "" : "s"}
      </span>
      <div className="flex items-center gap-2">
        <button className="btn-ghost py-1" disabled={page <= 1} onClick={() => onChange(page - 1)}>
          Previous
        </button>
        <span>
          Page {page} of {pages}
        </span>
        <button className="btn-ghost py-1" disabled={page >= pages} onClick={() => onChange(page + 1)}>
          Next
        </button>
      </div>
    </div>
  );
}

/* ------------------------------------------------------------------ add / edit */

function CustomerFormModal({
  customer,
  onClose,
  onRestored,
}: {
  customer: AiCallCustomer | "new" | null;
  onClose: () => void;
  /** An archived customer was restored from here instead of added again. */
  onRestored: (id: string) => void;
}) {
  const qc = useQueryClient();
  const language = useAiCallLanguage(); // a new customer goes into this page's language list
  const isAdmin = useAuth().user?.role === "ADMIN";
  const offered = openLanguages(useAiCallsConfig().data?.languages, language);
  const existing = customer && customer !== "new" ? customer : null;
  // Admins: also add the new customer to other language lists (this page's list is always included).
  const [also, setAlso] = useState<AiCallLanguage[]>([]);
  const [results, setResults] = useState<AddToLanguageResult[] | null>(null);
  const [form, setForm] = useState({
    customerName: existing?.customerName ?? "",
    // A new contact starts as Not specified (never silently Male); an existing one keeps its own.
    gender: existing?.gender === "female" || existing?.gender === "male" || existing?.gender === "unspecified" ? existing.gender : "unspecified",
    phone: existing?.phone ?? "",
    industry: displayIndustry(existing) ?? "",
    followUpDetail: existing?.followUpDetail ?? "",
    email: existing?.email ?? "",
    whatsappOptIn: existing?.whatsappOptIn ?? false,
  });
  const set = <K extends keyof typeof form>(k: K, v: (typeof form)[K]) => setForm((f) => ({ ...f, [k]: v }));
  const save = useMutation({
    mutationFn: async (): Promise<AddToLanguageResult[] | null> => {
      // The business name is not sent, so it stays as it was saved.
      const { industry, ...rest } = form;
      const customer = { ...rest, ...industryEdit(existing, industry) };
      if (existing) {
        await api(`/api/ai-call-customers/${existing.id}`, { method: "PUT", json: customer, notify: "Customer saved" });
        return null;
      }
      if (also.length === 0) {
        // One list: exactly as before.
        await api(withLanguage("/api/ai-call-customers", language), { method: "POST", json: customer, notify: "Customer added" });
        return null;
      }
      const r = await api<{ results: AddToLanguageResult[] }>("/api/ai-call-customers/add-to-languages", {
        method: "POST",
        json: { customer, languages: [language, ...also] },
        notify: false,
      });
      return r.results;
    },
    onSuccess: (r) => {
      void qc.invalidateQueries({ queryKey: ["ai-call-customers"] });
      void qc.invalidateQueries({ queryKey: ["ai-call-customer"] });
      if (r) setResults(r);
      else onClose();
    },
  });
  const emailOk = !form.email.trim() || /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(form.email.trim());
  const valid = phoneInputOk(form.phone, true) && emailOk;

  // The number is archived in this list (409 ARCHIVED_DUPLICATE): offer to restore that customer here. Adding only;
  // an edit can't take the number either way.
  const archived = !existing && save.error instanceof ApiError ? archivedDuplicateOf(save.error.details) : null;
  const toast = useToast();
  const [restoredIds, setRestoredIds] = useState<Set<string>>(new Set());
  const restoreArchived = useMutation({
    mutationFn: (id: string) => api<{ restored: boolean }>(`/api/ai-call-customers/${id}/restore`, { method: "POST", notify: false }),
    onSuccess: (_r, id) => {
      onRestored(id);
      void qc.invalidateQueries({ queryKey: ["ai-call-customer"] });
      // Several lists: the other ticked lists were already added; mark this one restored. One list: done.
      if (results) setRestoredIds((prev) => new Set(prev).add(id));
      else onClose();
    },
    onError: (err) => toast.fromError(err, t("restore.failed")),
  });

  if (results) {
    return (
      <Modal open={customer !== null} onClose={onClose} title="Add customer">
        <AddResults
          results={results}
          restoredIds={restoredIds}
          restoring={restoreArchived.isPending}
          onRestore={(id) => restoreArchived.mutate(id)}
        />
        <div className="mt-4 flex justify-end">
          <button className="btn-primary" onClick={onClose}>
            Done
          </button>
        </div>
      </Modal>
    );
  }

  return (
    <Modal open={customer !== null} onClose={onClose} title={existing ? "Edit customer" : "Add customer"}>
      <form
        className="space-y-3"
        onSubmit={(e) => {
          e.preventDefault();
          if (valid) save.mutate();
        }}
      >
        <div className="grid gap-3 sm:grid-cols-2">
          <div>
            <label className="label">Customer name</label>
            <input className="input" value={form.customerName} onChange={(e) => set("customerName", e.target.value)} maxLength={100} />
          </div>
          <div>
            <label className="label">Gender</label>
            <select className="input" value={form.gender} onChange={(e) => set("gender", e.target.value)}>
              <option value="male">Male</option>
              <option value="female">Female</option>
              <option value="unspecified">Not specified</option>
            </select>
          </div>
        </div>
        <div>
          <label className="label">
            Phone <span className="text-crit">*</span>
          </label>
          <PhoneInput value={form.phone} onChange={(v) => set("phone", v)} required />
          {existing?.doNotCall && <p className="mt-1 text-xs text-warn">On the do-not-call list — the number can't be changed.</p>}
        </div>
        <IndustryField value={form.industry} onChange={(v) => set("industry", v)} saved={existing} />
        <div>
          <label className="label">Follow-up detail</label>
          <textarea
            className="input min-h-[4.5rem]"
            value={form.followUpDetail}
            onChange={(e) => set("followUpDetail", e.target.value)}
            maxLength={500}
            placeholder="What the AI agent should follow up on"
          />
        </div>
        <div className="grid gap-3 sm:grid-cols-2">
          <div>
            <label className="label">Email (optional)</label>
            <input className="input" type="email" value={form.email} onChange={(e) => set("email", e.target.value)} aria-invalid={!emailOk} />
            {!emailOk && <p className="mt-1 text-xs text-crit">Enter a valid email or leave it blank.</p>}
          </div>
          <label className="mt-6 flex items-center gap-2 text-sm">
            <input type="checkbox" checked={form.whatsappOptIn} onChange={(e) => set("whatsappOptIn", e.target.checked)} />
            Opted in to WhatsApp messages
          </label>
        </div>
        {!existing && isAdmin && offered.length > 1 && (
          <LanguageChecks label="Also add to these languages" current={language} offered={offered} value={also} onChange={setAlso} />
        )}
        {archived ? (
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-crit-line bg-crit-soft px-3 py-2 text-sm text-crit">
            <span>
              This number is in the {AI_CALL_LANGUAGE_NAMES[archived.language]} Call completed list. Restoring brings that customer back with
              its saved details and call history, in the stage it had.
            </span>
            <button
              type="button"
              className="btn-ghost py-1 text-xs"
              disabled={restoreArchived.isPending}
              onClick={() => restoreArchived.mutate(archived.customerId)}
            >
              {restoreArchived.isPending ? "Restoring…" : "Restore this customer"}
            </button>
          </div>
        ) : (
          save.error && <ErrorNote error={save.error} />
        )}
        <div className="flex justify-end gap-2 pt-1">
          <button type="button" className="btn-ghost" onClick={onClose}>
            Cancel
          </button>
          <button className="btn-primary" disabled={!valid || save.isPending}>
            {save.isPending ? "Saving…" : existing ? "Save" : "Add customer"}
          </button>
        </div>
      </form>
    </Modal>
  );
}

/* ------------------------------------------------------------------ import */

/** The columns to match by hand. One Industry picker covers both the industry and the business name column. */
const PICKED_FIELDS = AI_CALL_CUSTOMER_FIELDS.filter((f): f is Exclude<AiCallCustomerField, "business_name"> => f !== "business_name");
const IMPORT_LABELS: Record<Exclude<AiCallCustomerField, "business_name" | "industry">, string> = {
  customer_name: "Customer name",
  gender: "Gender",
  phone: "Phone",
  follow_up_detail: "Follow-up detail",
  email: "Email",
  whatsapp_opt_in: "WhatsApp opt-in",
};
const IMPORT_PREVIEW = 300;

function ImportCustomersModal({ open, onClose }: { open: boolean; onClose: () => void }) {
  // Flag on: wide enough for the import filter step's table (flag off: the width it always had).
  const filterStep = useImportFilterStep();
  return (
    <Modal open={open} onClose={onClose} title="Import AI call customers" wide extraWide={filterStep.enabled}>
      {open ? <ImportFlow onClose={onClose} /> : null}
    </Modal>
  );
}

function ImportFlow({ onClose }: { onClose: () => void }) {
  const qc = useQueryClient();
  const toast = useToast();
  const language = useAiCallLanguage(); // imported into this page's language list
  const isAdmin = useAuth().user?.role === "ADMIN";
  const offered = openLanguages(useAiCallsConfig().data?.languages, language);
  const fileRef = useRef<HTMLInputElement>(null);
  const [sheet, setSheet] = useState<CustomerSheet | null>(null);
  const [mapping, setMapping] = useState<AiCallCustomerColumnMapping | null>(null);
  const [result, setResult] = useState<ImportSummary | null>(null);
  // Admins: also import into other language lists (this page's list is always included).
  const [also, setAlso] = useState<AiCallLanguage[]>([]);
  const [perLanguage, setPerLanguage] = useState<LanguageImportSummary[] | null>(null);
  // ENABLE_IMPORT_FILTER_STEP on: the columns are matched automatically and the rows open straight in the filter
  // step (the column screen shows only when no Phone or no Name column was found, or on "Change columns"). Off: as before.
  const filterStep = useImportFilterStep();
  const [filtering, setFiltering] = useState(false);
  // Genders changed by hand in the preview, by row.
  const [genders, setGenders] = useState<Record<number, AiCallContactGender>>({});
  const pickGender = (i: number, g: AiCallContactGender) => setGenders((all) => ({ ...all, [i]: g }));

  const parse = useMutation({
    mutationFn: async (file: File) => {
      const fd = new FormData();
      fd.append("file", file);
      const s = await api<CustomerSheet>("/api/ai-call-customers/parse", { method: "POST", body: fd, notify: false });
      // Asked once the file is read, so the old column screen never flashes up first (any failure = off).
      return { sheet: s, filter: (await importFilterStepOn(qc)) && !!s.mapping.phone && !!(s.mapping.customer_name || s.mapping.last_name) };
    },
    onSuccess: ({ sheet: s, filter }) => {
      setSheet(s);
      setMapping(s.mapping);
      setGenders({});
      setFiltering(filter);
    },
  });

  const rows = useMemo(() => {
    if (!sheet || !mapping) return [];
    const col = (r: Record<string, string>, f: AiCallCustomerField) => (mapping[f] ? (r[mapping[f]!] ?? "") : "");
    return sheet.rows.map((r) => ({
      customerName: readFullName(r, { name: mapping.customer_name, last_name: mapping.last_name ?? null }).slice(0, 100),
      gender: col(r, "gender"),
      phone: col(r, "phone"),
      industry: col(r, "industry"),
      businessName: col(r, "business_name"),
      followUpDetail: col(r, "follow_up_detail"),
      email: col(r, "email"),
      whatsappOptIn: parseOptIn(col(r, "whatsapp_opt_in")),
    }));
  }, [sheet, mapping]);

  const checks = useMemo(() => {
    const seen = new Set<string>();
    return rows.map((r) => {
      const c = checkAiCallCustomerRow(r);
      const duplicate = !!c.phone && c.errors.length === 0 && seen.has(c.phone);
      if (c.phone) seen.add(c.phone);
      return { ...c, duplicate };
    });
  }, [rows]);
  // Numbers already in this list: shown before the import (the importer never adds them twice).
  const phones = useMemo(() => [...new Set(checks.flatMap((c) => (c.phone ? [c.phone] : [])))], [checks]);
  const savedNotes = useSavedRowNotes("voicecall", phones, !!sheet && !filtering && !result && !perLanguage, language);
  const invalid = checks.filter((c) => c.errors.length > 0).length;
  const duplicates = checks.filter((c) => c.duplicate).length;
  const validRows = rows.flatMap((r, i) => (checks[i]!.errors.length === 0 && !checks[i]!.duplicate ? [withPickedGender(r, genders[i])] : []));
  // Guessed for the rows shown; the others are guessed after the import, in the background.
  const toGuess = useMemo(
    () => (filtering ? [] : rows.slice(0, IMPORT_PREVIEW).flatMap((r, i) => (r.customerName && checks[i]!.gender === "unspecified" && !checks[i]!.errors.length ? [r.customerName] : []))),
    [rows, checks, filtering],
  );
  const guesses = useGenderGuesses(toGuess);
  // Rows after the import limit: never sent to the server, reported in the summary.
  const skippedOverLimit = sheet ? Math.max(0, sheet.totalRows - sheet.rows.length) : 0;
  const overLimit = sheet && skippedOverLimit > 0 && (
    <OverLimitNote totalRows={sheet.totalRows} maxRows={sheet.maxRows} skippedOverLimit={skippedOverLimit} imported={!!(result || perLanguage)} />
  );
  // Back to "Choose file", e.g. for the rows a file over the limit left out.
  const startOver = () => {
    setSheet(null);
    setMapping(null);
    setResult(null);
    setPerLanguage(null);
  };

  const doImport = useMutation({
    mutationFn: async () => {
      if (also.length === 0) {
        // One list: exactly as before.
        setResult(await api<ImportSummary>(withLanguage("/api/ai-call-customers/import", language), { method: "POST", json: { rows: validRows }, notify: false }));
        return;
      }
      const r = await api<{ results: LanguageImportSummary[] }>("/api/ai-call-customers/import-to-languages", {
        method: "POST",
        json: { rows: validRows, languages: [language, ...also] },
        notify: false,
      });
      setPerLanguage(r.results);
    },
    onSuccess: () => void qc.invalidateQueries({ queryKey: ["ai-call-customers"] }),
  });

  if (perLanguage) {
    return (
      <div>
        <p className="mb-2 text-sm text-slate-550">
          Each language list is imported on its own; a number already in a list is a duplicate there.
          {invalid > 0 || duplicates > 0 ? ` ${invalid} invalid and ${duplicates} repeated rows in the file were skipped for every list.` : ""}
        </p>
        <Table head={["Language", "Imported", "Duplicates", "Do not call", "Problem"]}>
          {perLanguage.map((r) => (
            <tr key={r.language} className="border-b border-line-subtle last:border-0">
              <td className="px-4 py-2 font-medium">{AI_CALL_LANGUAGE_NAMES[r.language]}</td>
              <td className="px-4 py-2 font-mono">{r.imported}</td>
              <td className="px-4 py-2 font-mono">{r.duplicates}</td>
              <td className="px-4 py-2 font-mono">{r.doNotCall}</td>
              <td className="px-4 py-2 text-xs text-crit">{r.failed ? "Failed — nothing imported into this list; try again" : ""}</td>
            </tr>
          ))}
        </Table>
        {overLimit && <div className="mt-3">{overLimit}</div>}
        <div className="mt-4 flex justify-end gap-2">
          {skippedOverLimit > 0 && (
            <button type="button" className="btn-ghost" onClick={startOver}>
              Upload another file
            </button>
          )}
          <button className="btn-primary" onClick={onClose}>
            Done
          </button>
        </div>
      </div>
    );
  }

  if (result && sheet) {
    return (
      <div>
        <div className="mb-3">
          <ImportCountsSummary
            counts={{
              totalRows: sheet.totalRows,
              maxRows: sheet.maxRows,
              selectedRows: rows.length,
              imported: result.imported,
              failed: invalid + result.skipped,
              duplicates: duplicates + result.duplicates,
              skippedOverLimit,
            }}
            extra={[
              { label: "Do not call", value: result.doNotCall, tone: result.doNotCall ? "warn" : "neutral" },
              ...(result.alreadyArchived ? [{ label: "Already in Call completed", value: result.alreadyArchived, tone: "warn" as const }] : []),
            ]}
          />
        </div>
        {result.doNotCall > 0 && (
          <p className="mb-3 text-sm text-slate-550">Numbers already on the do-not-call list were saved as “Do not call” and will never be dialled.</p>
        )}
        {result.problems.length > 0 && (
          <p className="mb-3 text-sm text-slate-550">
            {result.problems.length} row{result.problems.length === 1 ? " was" : "s were"} not imported because the number is already saved
            {result.alreadyArchived ? ` (${result.alreadyArchived} of them in Call completed: bring them back from the “Call completed” filter)` : ""}.
          </p>
        )}
        <div className="flex justify-end gap-2">
          {skippedOverLimit > 0 && (
            <button type="button" className="btn-ghost" onClick={startOver}>
              Upload another file
            </button>
          )}
          <button className="btn-primary" onClick={onClose}>
            Done
          </button>
        </div>
      </div>
    );
  }

  if (!sheet || !mapping) {
    return (
      <div>
        <p className="mb-3 text-sm text-slate-550">
          Upload a <b>.xlsx</b> or <b>.csv</b> file with columns like <code>customer_name</code>, <code>gender</code>,{" "}
          <code>phone</code>, <code>industry</code>, <code>follow_up_detail</code>, <code>email</code> and{" "}
          <code>whatsapp_opt_in</code> (variants such as <i>name</i>, <i>mobile</i>, <i>company</i>, <i>notes</i> are detected).
          Numbers without a country code are treated as +91.
        </p>
        <div className="flex flex-wrap items-center gap-3">
          <button className="btn-primary" disabled={parse.isPending} onClick={() => fileRef.current?.click()}>
            {parse.isPending ? "Reading file…" : "Choose file"}
          </button>
          <button
            type="button"
            className="text-sm text-accent-ink hover:underline"
            onClick={() => downloadSample().catch((err) => toast.fromError(err, "Could not download the sample"))}
          >
            <Icon name="download" size={14} className="mr-1 inline" />
            Download sample file
          </button>
        </div>
        <input
          ref={fileRef}
          type="file"
          accept=".xlsx,.csv"
          hidden
          onChange={(e) => {
            const f = e.target.files?.[0];
            if (f) parse.mutate(f);
            e.target.value = "";
          }}
        />
        {parse.error && (
          <div className="mt-3">
            <ErrorNote error={parse.error} />
          </div>
        )}
      </div>
    );
  }

  if (filtering) {
    return (
      <VoicecallImportFilter
        filename={parse.variables?.name ?? "file"}
        headers={sheet.headers}
        rawRows={sheet.rows}
        rows={rows}
        genders={genders}
        onGender={pickGender}
        checks={checks}
        totalRows={sheet.totalRows}
        maxRows={sheet.maxRows}
        language={language}
        also={also}
        onBack={() => {
          setFiltering(false);
          startOver(); // back to "Choose file"; nothing was imported
        }}
        onClose={onClose}
        onChangeColumns={() => setFiltering(false)} // the column screen, then "Next: filter" again
        beforeImport={
          isAdmin && offered.length > 1 ? (
            <LanguageChecks label="Also import into other languages" current={language} offered={offered} value={also} onChange={setAlso} />
          ) : null
        }
      />
    );
  }

  return (
    <div>
      <div className="mb-3 flex flex-wrap items-center justify-between gap-2 text-sm">
        <span>
          <b>{rows.length}</b> row{rows.length === 1 ? "" : "s"} read
        </span>
        <button
          className="text-xs text-accent-ink hover:underline"
          onClick={() => {
            setSheet(null);
            setMapping(null);
          }}
        >
          Upload a different file
        </button>
      </div>
      {overLimit && <div className="mb-3">{overLimit}</div>}
      <div className="mb-4 grid gap-3 sm:grid-cols-4">
        <LastNameColumn headers={sheet.headers} value={mapping.last_name ?? null} onChange={(last_name) => setMapping({ ...mapping, last_name })} />
        {PICKED_FIELDS.map((f) => (
          <div key={f} className={f === "customer_name" ? "order-first" : ""}>
            <label className="label">
              {f === "industry" ? t("contacts.industry") : IMPORT_LABELS[f]}
              {f === "phone" && <span className="text-crit"> *</span>}
            </label>
            <select
              className="input"
              value={(f === "industry" ? industryColumn(mapping) : mapping[f]) ?? ""}
              onChange={(e) => {
                const header = e.target.value || null;
                setMapping(f === "industry" ? pickIndustryColumn(mapping, header) : { ...mapping, [f]: header });
              }}
            >
              <option value="">— not mapped —</option>
              {sheet.headers.map((h) => (
                <option key={h} value={h}>
                  {h}
                </option>
              ))}
            </select>
          </div>
        ))}
      </div>
      <div className="mb-2 flex flex-wrap gap-x-4 gap-y-1 text-xs">
        <span className="text-ok">{validRows.length} valid</span>
        {invalid > 0 && <span className="text-crit">{invalid} with errors (skipped)</span>}
        {duplicates > 0 && <span className="text-warn">{duplicates} duplicate numbers in the file (skipped)</span>}
      </div>
      <div className="mb-4 max-h-72 overflow-auto rounded-lg border border-line">
        <table className="table-soft w-full min-w-[48rem] text-xs">
          <thead className="sticky top-0 z-10 bg-surface-sunken">
            <tr className="border-b border-line text-left text-slate-550">
              <th className="px-2 py-2">#</th>
              <th className="px-2 py-2">Name</th>
              <th className="px-2 py-2">Gender</th>
              <th className="px-2 py-2">Phone</th>
              <th className="px-2 py-2">{t("contacts.industry")}</th>
              <th className="px-2 py-2">Email</th>
              <th className="px-2 py-2">WhatsApp</th>
              <th className="px-2 py-2">Issues</th>
            </tr>
          </thead>
          <tbody>
            {rows.slice(0, IMPORT_PREVIEW).map((r, i) => {
              const c = checks[i]!;
              const bad = c.errors.length > 0;
              const issues = [...c.errors, ...(c.duplicate ? ["Duplicate number"] : []), ...(c.phone && savedNotes[c.phone] ? [savedNotes[c.phone]!.skip ?? "Already in this list: not added again"] : []), ...c.warnings];
              return (
                <tr
                  key={i}
                  className={`border-b border-line-subtle last:border-0 ${bad ? "bg-crit-soft" : c.duplicate ? "bg-warn-soft" : ""}`}
                >
                  <td className="px-2 py-1.5 text-slate-550">{i + 1}</td>
                  <td className="px-2 py-1.5">{r.customerName || "—"}</td>
                  <td className="px-2 py-1.5">
                    {bad ? r.gender || "—" : <ImportGenderCell name={r.customerName} given={r.gender} picked={genders[i]} guesses={guesses} disabled={doImport.isPending} onPick={(g) => pickGender(i, g)} />}
                  </td>
                  <td className={`px-2 py-1.5 font-mono ${c.errors.some((e) => e.includes("phone")) || c.duplicate ? "text-crit" : ""}`}>
                    {c.phone ? formatPhoneDisplay(c.phone) : r.phone || "—"}
                  </td>
                  <td className="px-2 py-1.5">{industryText(r)}</td>
                  <td className={`px-2 py-1.5 ${c.errors.includes("Invalid email") ? "text-crit" : ""}`}>{r.email || "—"}</td>
                  <td className="px-2 py-1.5">{r.whatsappOptIn ? "Yes" : "—"}</td>
                  <td className={`px-2 py-1.5 ${bad || c.duplicate ? "text-crit" : "text-warn"}`}>{issues.join("; ")}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      {rows.length > IMPORT_PREVIEW && (
        <p className="-mt-2 mb-4 text-xs text-slate-550">Showing the first {IMPORT_PREVIEW} rows; every valid row is imported.</p>
      )}
      <GenderGuessNote guesses={guesses} />
      {!mapping.customer_name && !mapping.last_name && (
        <p role="note" className="mb-3 text-sm text-warn">No name column was found. Pick it above, or import without names.</p>
      )}
      {!mapping.phone && <p className="mb-3 text-sm text-warn">Map the Phone column to continue.</p>}
      {isAdmin && offered.length > 1 && (
        <div className="mb-3">
          <LanguageChecks label="Also import into other languages" current={language} offered={offered} value={also} onChange={setAlso} />
        </div>
      )}
      {doImport.error && <ErrorNote error={doImport.error} />}
      <div className="mt-4 flex justify-end gap-2">
        <button type="button" className="btn-ghost" onClick={onClose}>
          Cancel
        </button>
        <button
          className="btn-primary"
          disabled={!mapping.phone || validRows.length === 0 || doImport.isPending}
          onClick={() => (filterStep.enabled ? setFiltering(true) : doImport.mutate())}
        >
          {filterStep.enabled
            ? `Next: filter ${validRows.length} valid row${validRows.length === 1 ? "" : "s"}`
            : doImport.isPending
              ? "Importing…"
              : `Import ${validRows.length} valid row${validRows.length === 1 ? "" : "s"}`}
        </button>
      </div>
    </div>
  );
}

/* ------------------------------------------------------------------ several language lists (admins) */

/** Language lists to use: this page's list (when given) ticked and locked, the others (switched on in Settings) to pick. */
function LanguageChecks({
  label,
  current,
  offered,
  value,
  onChange,
}: {
  label: string;
  current?: AiCallLanguage;
  offered: AiCallLanguage[];
  value: AiCallLanguage[];
  onChange: (v: AiCallLanguage[]) => void;
}) {
  return (
    <fieldset>
      <legend className="label">{label}</legend>
      <div className="flex flex-wrap gap-x-4 gap-y-1 text-sm">
        {offered.map((l) => (
          <label key={l} className="flex items-center gap-1.5">
            <input
              type="checkbox"
              checked={l === current || value.includes(l)}
              disabled={l === current}
              onChange={(e) => onChange(e.target.checked ? [...value, l] : value.filter((x) => x !== l))}
            />
            {AI_CALL_LANGUAGE_NAMES[l]}
            {l === current && <span className="text-xs text-slate-550">(this list)</span>}
          </label>
        ))}
      </div>
    </fieldset>
  );
}

const ADD_STATUS: Record<AddToLanguageResult["status"], [string, BadgeTone]> = {
  added: ["Added", "ok"],
  exists: ["Already in this list", "warn"],
  failed: ["Failed", "crit"],
};

function AddResults({
  results,
  restoredIds,
  restoring,
  onRestore,
}: {
  results: AddToLanguageResult[];
  /** Archived customers restored from here (shown as Restored). */
  restoredIds: Set<string>;
  restoring: boolean;
  onRestore: (customerId: string) => void;
}) {
  return (
    <ul className="space-y-2 text-sm">
      {results.map((r) => {
        const archivedId = r.archivedCustomerId;
        const restored = !!archivedId && restoredIds.has(archivedId);
        return (
          <li key={r.language} className="flex flex-wrap items-center gap-2">
            <span className="w-20 font-medium">{AI_CALL_LANGUAGE_NAMES[r.language]}</span>
            {restored ? <Badge tone="ok">Restored</Badge> : <Badge tone={ADD_STATUS[r.status][1]}>{ADD_STATUS[r.status][0]}</Badge>}
            {restored ? (
              <span className="text-xs text-slate-550">Back in the list with its saved details, in the stage it had</span>
            ) : archivedId ? (
              <>
                <span className="text-xs text-slate-550">In this language's Call completed list</span>
                <button
                  type="button"
                  className="text-xs font-medium text-accent-ink hover:underline disabled:opacity-50"
                  disabled={restoring}
                  onClick={() => onRestore(archivedId)}
                >
                  Restore this customer
                </button>
              </>
            ) : (
              r.message && <span className="text-xs text-slate-550">{r.message}</span>
            )}
          </li>
        );
      })}
    </ul>
  );
}

/**
 * Copy ticked customers into other language lists: pick the lists, see what would happen (will add /
 * already there / do-not-call), then copy. The ticked customers are never changed; no call history,
 * follow-ups or recordings are copied.
 */
function CopyToLanguagesModal({ ids, onClose }: { ids: string[] | null; onClose: (copied: boolean) => void }) {
  const qc = useQueryClient();
  const language = useAiCallLanguage();
  const targetsOffered = openLanguages(useAiCallsConfig().data?.languages, language).slice(1);
  const [targets, setTargets] = useState<AiCallLanguage[]>([]);
  const [preview, setPreview] = useState<CopyToLanguageResult[] | null>(null);
  const [done, setDone] = useState<CopyToLanguageResult[] | null>(null);
  const run = useMutation({
    mutationFn: (dryRun: boolean) =>
      api<{ customers: number; results: CopyToLanguageResult[] }>("/api/ai-call-customers/copy-to-languages", {
        method: "POST",
        json: { ids, targets, dryRun },
        notify: false,
      }),
    onSuccess: (r, dryRun) => {
      if (dryRun) return setPreview(r.results);
      setDone(r.results);
      void qc.invalidateQueries({ queryKey: ["ai-call-customers"] });
    },
  });
  const n = ids?.length ?? 0;
  const willAdd = (preview ?? []).reduce((s, r) => s + r.added, 0);
  const shown = done ?? preview;

  return (
    <Modal open={ids !== null} onClose={() => onClose(!!done)} title={`Copy ${n} customer${n === 1 ? "" : "s"} to other languages`}>
      <div className="space-y-3 text-sm">
        <p className="text-slate-550">
          {t("contacts.copied")}
        </p>
        {!done && (
          <LanguageChecks
            label="Copy into"
            offered={targetsOffered}
            value={targets}
            onChange={(v) => {
              setTargets(v);
              setPreview(null);
            }}
          />
        )}
        {shown && (
          <Table head={["Language", done ? "Added" : "Will add", "Already in that list", "Do not call (skipped)", ...(done ? ["Failed"] : [])]}>
            {shown.map((r) => (
              <tr key={r.language} className="border-b border-line-subtle last:border-0">
                <td className="px-4 py-2 font-medium">{AI_CALL_LANGUAGE_NAMES[r.language]}</td>
                <td className="px-4 py-2 font-mono">{r.added}</td>
                <td className="px-4 py-2 font-mono">{r.exists}</td>
                <td className="px-4 py-2 font-mono">{r.doNotCall}</td>
                {done && <td className={`px-4 py-2 font-mono ${r.failed ? "text-crit" : ""}`}>{r.failed}</td>}
              </tr>
            ))}
          </Table>
        )}
        {run.error && <ErrorNote error={run.error} />}
        <div className="flex justify-end gap-2 pt-1">
          {done ? (
            <button className="btn-primary" onClick={() => onClose(true)}>
              Done
            </button>
          ) : (
            <>
              <button className="btn-ghost" onClick={() => onClose(false)}>
                Cancel
              </button>
              {preview ? (
                <button className="btn-primary" disabled={willAdd === 0 || run.isPending} onClick={() => run.mutate(false)}>
                  {run.isPending ? "Copying…" : `Copy ${willAdd} customer${willAdd === 1 ? "" : "s"}`}
                </button>
              ) : (
                <button className="btn-primary" disabled={targets.length === 0 || run.isPending} onClick={() => run.mutate(true)}>
                  {run.isPending ? "Checking…" : "Preview"}
                </button>
              )}
            </>
          )}
        </div>
      </div>
    </Modal>
  );
}

/* ------------------------------------------------------------------ call detail + review */

/** Timeline: the message was the default one, and why. */
const defaultUsedText = (why: "missing" | "unclear") => t(`followups.default.used.${why}`);

/** Timeline: "Auto WhatsApp: Callback requested, Doctor template" (0067). The box that is OFF names the stage itself. */
const autoLine = (e: TimelineItem): string | null => {
  const detail = e.detail && (e.type.startsWith("auto_whatsapp") ? reasonText(e.detail) : e.detail);
  if (!e.callStage || e.skip?.code === "stage_off") return detail || null;
  return [t("stages.timeline.line", { stage: stageName(e.callStage) }), detail].filter(Boolean).join(", ");
};

const EVENT_LABEL: Record<string, string> = {
  created: "Added",
  edited: "Edited",
  deleted: "Deleted",
  call_queued: "Call queued",
  call_started: "Calling",
  call_cancelled: "Call cancelled before dialling",
  call_result: "Call result",
  no_answer_limit: "Moved to Not interested: no answer",
  business_learned: "Business learned on the call",
  archived: "Removed from the list (moved to Call completed)",
  restored: "Restored to the list",
  call_insights: "Call insights: sentiment and interest",
  do_not_call: "Do not call",
  do_not_call_removed: "Calls allowed again",
  stage_changed: "Stage changed",
  approved: "Approved",
  rejected: "Rejected",
  followup_created: "Follow-up created",
  followup_edited: "Follow-up edited",
  followup_approved: "Follow-up approved",
  followup_rejected: "Follow-up rejected",
  followup_cancelled: "Follow-up cancelled",
  followup_failed: "Follow-up failed",
  followup_handed_over: "Follow-up queued",
  followup_deleted: "Follow-up deleted from Send Queue",
  whatsapp_sent: "WhatsApp sent",
  whatsapp_failed: "WhatsApp not sent",
  replied: "Replied",
  auto_whatsapp_sent: "WhatsApp sent automatically",
  auto_whatsapp_queued: "WhatsApp queued automatically",
  auto_whatsapp_not_sent: "WhatsApp not sent automatically",
  auto_email_sent: "Email sent automatically",
  auto_email_queued: "Email queued automatically",
  auto_email_not_sent: "Email not sent automatically",
  get auto_whatsapp_waiting() {
    return t("stages.timeline.waiting");
  },
  get auto_whatsapp_cancelled() {
    return t("stages.timeline.cancelled");
  },
  get auto_whatsapp_held() {
    return t("followups.hold.timeline.whatsapp");
  },
  get auto_email_held() {
    return t("followups.hold.timeline.email");
  },
  get auto_late_result() {
    return t("followups.hold.timeline.late");
  },
};

function toLocalInput(d: Date): string {
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`;
}

/**
 * ADMIN "Allow calls again": lifts Do not call for this number in every language list, with a required reason and the
 * customer's consent. The API refuses a number opted out by email or WhatsApp (lifted only on that page).
 */
function AllowCallsAgainModal({ customerId, open, onClose, onDone }: { customerId: string; open: boolean; onClose: () => void; onDone: () => void }) {
  const [reason, setReason] = useState("");
  const [consent, setConsent] = useState(false);
  const allow = useMutation({
    mutationFn: () =>
      api(`/api/ai-call-customers/${customerId}/do-not-call/remove`, { method: "POST", json: { reason: reason.trim(), consent }, notify: false }),
    onSuccess: () => {
      onDone();
      onClose();
    },
  });
  const ok = reason.trim().length >= 3 && consent;
  return (
    <Modal open={open} onClose={onClose} title="Allow calls again?">
      <form
        className="space-y-3"
        onSubmit={(e) => {
          e.preventDefault();
          if (ok) allow.mutate();
        }}
      >
        <p className="rounded-lg border border-warn/40 bg-warn-soft px-3 py-2 text-sm text-warn">
          This number was put on the do-not-call list. Lifting it lets AI calls, schedules and “Call again” reach it from
          every language list. Only do this if the customer has asked to be called again.
        </p>
        <div>
          <label className="label" htmlFor="dnc-reason">
            Reason <span className="text-crit">*</span>
          </label>
          <textarea
            id="dnc-reason"
            className="input min-h-[4.5rem]"
            value={reason}
            maxLength={500}
            onChange={(e) => setReason(e.target.value)}
            placeholder="e.g. Customer called us on 17 Dec and asked for a call back"
          />
        </div>
        <label className="flex items-center gap-2 text-sm">
          <input type="checkbox" checked={consent} onChange={(e) => setConsent(e.target.checked)} />
          Customer has consented to be called again
        </label>
        {allow.error && <ErrorNote error={allow.error} />}
        <div className="flex justify-end gap-2 pt-1">
          <button type="button" className="btn-ghost" onClick={onClose}>
            Cancel
          </button>
          <button className="btn-primary" disabled={!ok || allow.isPending}>
            {allow.isPending ? "Saving…" : "Allow calls again"}
          </button>
        </div>
      </form>
    </Modal>
  );
}

function CustomerDetailModal({ id, onClose, onCallsAllowed }: { id: string | null; onClose: () => void; onCallsAllowed: (id: string) => void }) {
  const detail = useAiCallCustomerDetail(id);
  const title = detail.data ? `Call detail — ${detail.data.customer.customerName || formatPhoneDisplay(detail.data.customer.phone)}` : "Call detail";
  return (
    <Modal open={id !== null} onClose={onClose} title={title} wide>
      {detail.isLoading ? <Spinner /> : detail.error ? <ErrorNote error={detail.error} /> : detail.data ? <DetailBody id={id!} onClose={onClose} onCallsAllowed={() => onCallsAllowed(id!)} /> : null}
    </Modal>
  );
}

function DetailBody({ id, onClose, onCallsAllowed }: { id: string; onClose: () => void; onCallsAllowed: () => void }) {
  const qc = useQueryClient();
  const confirm = useConfirm();
  const detail = useAiCallCustomerDetail(id);
  const language = useAiCallLanguage(); // this page's language list: "Open the AI agent" goes to its agents
  const recordings = useRecordingStatuses(detail.data?.calls.map((l) => l.id) ?? []); // admins only
  const received = useCustomerReceived(id);
  const d = detail.data!;
  const c = d.customer;
  const [pick, setPick] = useState<AiCallStage>(c.stage === "QUEUED" || c.stage === "CALLING" ? "FOLLOW_UP_NEEDED" : c.stage);
  const [fuChannel, setFuChannel] = useState<"WHATSAPP" | "CALL">("CALL");
  const [fuWhen, setFuWhen] = useState(() => toLocalInput(new Date(Date.now() + 24 * 3600_000)));
  // "Allow calls again" (admins only; the API refuses anyone else).
  const isAdmin = useAuth().user?.role === "ADMIN";
  const [allowOpen, setAllowOpen] = useState(false);

  const refresh = () => {
    void qc.invalidateQueries({ queryKey: ["ai-call-customer", id] });
    void qc.invalidateQueries({ queryKey: ["ai-call-customers"] });
    void qc.invalidateQueries({ queryKey: ["ai-call-followups"] });
  };
  const stage = useMutation({
    mutationFn: (s: AiCallStage) =>
      api(`/api/ai-call-customers/${id}/stage`, { method: "POST", json: { stage: s }, notify: `Stage set to ${AI_CALL_STAGE_LABELS[s]}` }),
    onSuccess: refresh,
  });
  const addFollowup = useMutation({
    mutationFn: () =>
      api(`/api/ai-call-customers/${id}/followups`, {
        method: "POST",
        json: { channel: fuChannel, ...(fuChannel === "CALL" ? { scheduledAt: new Date(fuWhen).toISOString() } : {}) },
        notify: "Follow-up added — approve it in Send Queue",
      }),
    onSuccess: refresh,
  });

  // "Not sent because: …" is about the last call that ended.
  const lastCall = d.calls.find((l) => ["COMPLETED", "NO_ANSWER", "BUSY", "FAILED"].includes(l.status))?.id;

  const locked = c.doNotCall || !!c.deletedAt;
  const busy = stage.isPending;

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="text-sm">
          <div className="font-mono">{formatPhoneDisplay(c.phone)}</div>
          <div className="text-slate-550">
            {[displayIndustry(c), genderLabel(c.gender), c.email, c.whatsappOptIn ? "WhatsApp opt-in" : null]
              .filter(Boolean)
              .join(" · ") || "—"}
          </div>
          {c.followUpDetail && <div className="mt-1 text-slate-550">Follow-up: {c.followUpDetail}</div>}
          {received && (
            <div className="mt-1.5">
              <ReceivedBadge received={received} />
            </div>
          )}
        </div>
        <div className="text-right">
          <StageBadge stage={c.stage} noAnswerCount={c.noAnswerCount} noAnswerMax={d.noAnswerMax} />
          <NoAnswerLimitNote stage={c.stage} noAnswerCount={c.noAnswerCount} noAnswerMax={d.noAnswerMax} />
          {c.needsReview && <div className="mt-1 text-xs text-warn">Suggested from the call — please review</div>}
          {c.doNotCall && <div className="mt-1 text-xs text-crit">Permanently blocked from calls</div>}
          {c.doNotCall && isAdmin && !c.deletedAt && (
            <button className="mt-1 text-xs font-medium text-accent-ink hover:underline" onClick={() => setAllowOpen(true)}>
              Allow calls again
            </button>
          )}
          {c.deletedAt && <div className="mt-1 text-xs text-slate-550">Deleted</div>}
        </div>
      </div>
      <AllowCallsAgainModal
        key={allowOpen ? "open" : "closed"}
        customerId={id}
        open={allowOpen}
        onClose={() => setAllowOpen(false)}
        onDone={() => {
          refresh();
          onCallsAllowed();
        }}
      />

      {!locked && (
        <div className="flex flex-wrap items-center gap-2 rounded-lg bg-surface-muted px-3 py-2.5">
          <button className="btn-primary py-1.5" disabled={busy} onClick={() => stage.mutate("APPROVED")}>
            <Icon name="check" size={14} />
            Approve
          </button>
          <button className="btn-ghost py-1.5" disabled={busy} onClick={() => stage.mutate("REJECTED")}>
            Reject
          </button>
          <span className="mx-1 h-5 w-px bg-line" />
          <select className="input w-auto py-1.5" aria-label="Change stage" value={pick} onChange={(e) => setPick(e.target.value as AiCallStage)}>
            {AI_CALL_MANUAL_STAGES.filter((s) => s !== "DO_NOT_CALL").map((s) => (
              <option key={s} value={s}>
                {AI_CALL_STAGE_LABELS[s]}
              </option>
            ))}
          </select>
          <button className="btn-ghost py-1.5" disabled={busy || pick === c.stage} onClick={() => stage.mutate(pick)}>
            Set stage
          </button>
          <button
            className="ml-auto text-xs text-crit hover:underline"
            disabled={busy}
            onClick={async () => {
              const ok = await confirm({
                title: "Mark as Do not call?",
                body: "This number will never be called again, from any language list. Only an admin can lift it, with the customer's consent.",
                confirmText: "Do not call",
                tone: "danger",
              });
              if (ok) stage.mutate("DO_NOT_CALL");
            }}
          >
            Mark Do not call
          </button>
        </div>
      )}
      {stage.error && <ErrorNote error={stage.error} />}

      <section>
        <h3 className="mb-2 text-sm font-semibold">Calls</h3>
        {d.calls.length === 0 ? (
          <p className="text-sm text-slate-550">Not called yet.</p>
        ) : (
          <div className="space-y-2">
            {d.calls.map((l) => (
              <div key={l.id} className="rounded-lg border border-line px-3 py-2 text-sm">
                <div className="flex flex-wrap items-center gap-2">
                  <Badge tone={l.status === "COMPLETED" ? "ok" : l.status === "FAILED" ? "crit" : "neutral"}>{l.status.toLowerCase().replace(/_/g, " ")}</Badge>
                  {l.outcome && <span className="font-medium">{l.outcome.replace(/_/g, " ")}</span>}
                  {l.durationSec != null && <span className="text-xs text-slate-550">{l.durationSec}s</span>}
                  <RecordingBadge status={recordings[l.id]} />
                  <span className="ml-auto text-xs text-slate-550">{formatDateTime(l.startedAt ?? l.createdAt)}</span>
                </div>
                {l.summary && <p className="mt-1 text-slate-550">{l.summary}</p>}
                <CallInsightsLine insights={l.insights} />
                {l.error && <p className="mt-1 text-crit">{l.error}</p>}
                {l.id === lastCall && <NotSentLine callLogId={l.id} channels={["whatsapp", "email"]} className="mt-1.5" />}
                <FailureHelpBox input={{ channel: "call", status: l.status, outcome: l.outcome, summary: l.summary, error: l.error }} language={language} />
                {l.transcript && (
                  <details className="mt-1">
                    <summary className="cursor-pointer text-xs text-accent-ink">Transcript</summary>
                    <pre className="mt-1 max-h-60 overflow-auto whitespace-pre-wrap font-sans text-xs text-slate-550">{l.transcript}</pre>
                    <TrainingFromCallButton logId={l.id} />
                  </details>
                )}
                <CallRecording logId={l.id} status={recordings[l.id]} />
              </div>
            ))}
          </div>
        )}
      </section>

      <section>
        <h3 className="mb-2 text-sm font-semibold">Follow-ups</h3>
        {d.followups.length === 0 ? (
          <p className="mb-2 text-sm text-slate-550">None yet.</p>
        ) : (
          <ul className="mb-2 space-y-1 text-sm">
            {d.followups.map((f) => (
              <li key={f.id} className="flex flex-wrap items-center gap-2">
                <Badge tone={f.status === "PENDING_APPROVAL" ? "warn" : f.status === "APPROVED" ? "ok" : f.status === "FAILED" ? "crit" : "neutral"}>
                  {f.status.toLowerCase().replace(/_/g, " ")}
                </Badge>
                <span>{f.channel === "WHATSAPP" ? "WhatsApp message" : `Call again${f.scheduledAt ? ` · ${formatDateTime(f.scheduledAt)}` : ""}`}</span>
                {f.reason && <span className="text-xs text-slate-550">({f.reason})</span>}
                {f.delivery && <span className="text-xs text-slate-550">→ {f.delivery.status.toLowerCase().replace(/_/g, " ")}</span>}
                {f.error && <span className="text-xs text-crit">{f.error}</span>}
              </li>
            ))}
          </ul>
        )}
        {!locked && (
          <div className="flex flex-wrap items-center gap-2 text-sm">
            <select className="input w-auto py-1.5" aria-label="Follow-up channel" value={fuChannel} onChange={(e) => setFuChannel(e.target.value as "WHATSAPP" | "CALL")}>
              <option value="CALL">Call again</option>
              <option value="WHATSAPP" disabled={!c.whatsappOptIn}>
                WhatsApp message{c.whatsappOptIn ? "" : " (needs opt-in)"}
              </option>
            </select>
            {fuChannel === "CALL" && (
              <input type="datetime-local" className="input w-auto py-1.5" aria-label="Call again at" value={fuWhen} onChange={(e) => setFuWhen(e.target.value)} />
            )}
            <button className="btn-ghost py-1.5" disabled={addFollowup.isPending || (fuChannel === "CALL" && !fuWhen)} onClick={() => addFollowup.mutate()}>
              Add follow-up
            </button>
            <span className="basis-full text-xs text-slate-550">{t("followups.auto.addFollowUpNote")}</span>
          </div>
        )}
        {addFollowup.error && <ErrorNote error={addFollowup.error} />}
      </section>

      <section>
        <h3 className="mb-2 text-sm font-semibold">Timeline</h3>
        <ol className="max-h-72 space-y-2 overflow-auto border-l border-line pl-4">
          {d.timeline.map((t, i) => ({ t, line: autoLine(t), i })).map(({ t, line, i }) => (
            <li key={i} className="relative text-sm">
              <span className="absolute -left-[21px] top-1.5 h-2 w-2 rounded-full bg-line-strong" />
              <div className="flex flex-wrap items-center gap-2">
                <span className="font-medium">{EVENT_LABEL[t.type] ?? t.type.replace(/_/g, " ")}</span>
                {t.stage && t.type !== "call_queued" && <StageBadge stage={t.stage} />}
                <span className="text-xs text-slate-550">{formatDateTime(t.at)}</span>
                {t.actor && <span className="text-xs text-slate-400">{t.actor}</span>}
              </div>
              {t.defaultUsed && <div className="text-xs text-slate-550">{defaultUsedText(t.defaultUsed)}</div>}
              {line && <div className="text-xs text-slate-550">{line}</div>}
              {t.sendAt && <div className="text-xs text-slate-550">{willSendText(t.sendAt)}</div>}
              {t.skip && <div className="text-xs text-slate-550">{autoSkipText(t.type.startsWith("auto_email") ? "email" : "whatsapp", t.skip)}</div>}
              {t.earlier && <div className="text-xs text-slate-550">{earlierNoteText(t.earlier)}</div>}
            </li>
          ))}
        </ol>
      </section>

      <div className="flex justify-end">
        <button className="btn-primary" onClick={onClose}>
          Close
        </button>
      </div>
    </div>
  );
}

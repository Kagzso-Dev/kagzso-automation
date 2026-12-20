import { useEffect, useRef, useState } from "react";
import { BrandIcon } from "../components/automation/BrandIcons";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "../lib/api";
import { MessageCircle, PhoneCall, Plus, Send, Trash2, Upload } from "lucide-react";
import { FILTER_ROW, FILTER_SELECT, PageHeader, ROW_ACTIONS_CELL, TABLE_ROW } from "../components/PageHeader";
import { ListSearch, NoSearchResults, useListSearch } from "../components/ListSearch";
import { BulkActionBar } from "../components/BulkActionBar";
import { Badge, ErrorNote, Modal, Spinner, Table } from "../components/ui";
import { SectionHardStopButton, SectionHardStopStatus } from "../components/HardStopButton";
import { SendScheduleCard } from "../components/SendScheduleCard"; // renders nothing unless ENABLE_SEND_SCHEDULE
// Total / pending / sent today / next run: email contacts only (GET /api/contacts/stats?channel=email).
import { ContactStatsBar } from "../components/ContactStatsBar";
import { useConfirm } from "../components/confirm";
import { useToast } from "../components/toast";
import { useRestoredRows } from "../components/restoredRows";
import { SendWhatsApp } from "../components/SendWhatsApp";
import { useWhatsAppConfig, WHATSAPP_NOT_CONFIGURED_HINT } from "../lib/whatsapp";
import { AiCallModal } from "../components/AiCallModal";
import { useAiCallsConfig } from "../lib/aiCalls";
import { archiveReasonLabel, formatPhoneDisplay, type ImportColumns, type ImportGenders, type SkippedRow } from "@dispatch/shared";
import { PhoneInput, phoneInputOk } from "../components/PhoneInput";
import { importForm, ImportPreview, SkippedRowsList } from "../components/ImportPreview";
import { GenderCell, type GenderValue } from "../components/Gender";
import { ImportCountsSummary, ImportSummaryCard } from "../components/ImportSummary";
import { fullNumber } from "../lib/numberFormat";

interface Contact extends GenderValue {
  id: string;
  email: string;
  firstName?: string | null;
  lastName?: string | null;
  phone?: string | null;
  businessName?: string | null;
  status: string;
  createdAt: string;
  /** Archived by the schedule's "Remove contact from list after send" (migration 0048); listed only under "Archived". */
  archivedAt?: string | null;
  archiveReason?: string | null;
}
interface Page {
  items: Contact[];
  total: number;
  page: number;
  pageSize: number;
}

interface Template {
  id: string;
  name: string;
}

const statusTone: Record<string, "ok" | "warn" | "crit" | "neutral"> = {
  ACTIVE: "ok",
  UNSUBSCRIBED: "warn",
  BOUNCED: "crit",
  COMPLAINED: "crit",
};

/**
 * WhatsApp and AI Call entry points are not offered on Email Contacts (they live on
 * the WhatsApp Contacts and Voicecall Contact pages). The code stays; it just isn't rendered here.
 */
const SHOW_WHATSAPP = false;
const SHOW_AI_CALL = false;

/** Phone is optional; when given it must be valid for its country (shared PhoneInput rules). */
const phoneOk = (s: string) => phoneInputOk(s, false);
/** Indian numbers are stored as 10 digits, other countries as +code…; show both with their code. */
const showPhone = (p: string | null | undefined) => (p ? formatPhoneDisplay(p.startsWith("+") ? p : p.length === 10 ? `+91${p}` : `+${p}`) : "—");

export function ContactsPage() {
  const qc = useQueryClient();
  const confirm = useConfirm();
  const whatsAppConfig = useWhatsAppConfig();
  const [waSendOpen, setWaSendOpen] = useState(false);
  const aiCallsConfig = useAiCallsConfig();
  const [aiCallOpen, setAiCallOpen] = useState(false);
  // Shown when a send button is clicked with nothing usable selected — the
  // buttons themselves stay enabled (a click always does something).
  const [sendHint, setSendHint] = useState<string | null>(null);
  const [status, setStatus] = useState("");
  const [page, setPage] = useState(1);
  // The search box: name, business, email or phone, over every contact (the API searches); a new search → page 1.
  const search = useListSearch(() => setPage(1));
  const term = search.term;
  const [showAdd, setShowAdd] = useState(false);
  const [sendTargets, setSendTargets] = useState<Contact[] | null>(null);
  const [editContact, setEditContact] = useState<Contact | null>(null);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const fileRef = useRef<HTMLInputElement>(null);

  const query = useQuery({
    queryKey: ["contacts", term, status, page],
    queryFn: () => {
      const p = new URLSearchParams({ page: String(page), pageSize: "25" });
      if (term) p.set("search", term);
      if (status) p.set("status", status);
      return api<Page>(`/api/contacts?${p}`);
    },
  });

  // Selection is scoped to the visible page, so reset it whenever the page or
  // filters change to keep the count and the actual send in sync.
  useEffect(() => {
    setSelectedIds(new Set());
  }, [term, status, page]);

  const items = query.data?.items ?? [];
  // Only ACTIVE contacts are eligible for a send; the rest are filtered out by
  // suppression on the server anyway.
  // Archived contacts (the "Archived" filter) are never sent to from here: Restore them first.
  const selectableIds = items.filter((c) => c.status === "ACTIVE" && !c.archivedAt).map((c) => c.id);
  const selectedOnPage = selectableIds.filter((id) => selectedIds.has(id));
  const allSelected = selectableIds.length > 0 && selectedOnPage.length === selectableIds.length;

  function toggleOne(id: string, on: boolean) {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (on) next.add(id);
      else next.delete(id);
      return next;
    });
  }
  function toggleAll(on: boolean) {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      for (const id of selectableIds) {
        if (on) next.add(id);
        else next.delete(id);
      }
      return next;
    });
  }
  // Clear the "nothing selected" hint as soon as the selection changes.
  useEffect(() => {
    setSendHint(null);
  }, [selectedIds]);

  // WhatsApp bulk send — a fully separate code path. Eligible = selected contacts
  // that have a phone number; the rest are shown as skipped.
  const waConfigured = whatsAppConfig.data?.configured ?? false;
  const waEligible = items.filter((c) => selectedIds.has(c.id) && c.status === "ACTIVE" && !c.archivedAt && c.phone);
  const waSkippedNoPhone = selectedIds.size - waEligible.length;
  const waRecipients =
    waSendOpen && waEligible.length
      ? waEligible.map((c) => ({
          id: c.id,
          phone: c.phone,
          firstName: c.firstName,
          lastName: c.lastName,
          businessName: c.businessName,
        }))
      : null;

  function openBulkSend() {
    const selected = items.filter((c) => selectedIds.has(c.id) && c.status === "ACTIVE" && !c.archivedAt);
    if (!selected.length) {
      setSendHint("Select at least one active contact to send to, or use “Select all”.");
      return;
    }
    setSendHint(null);
    setSendTargets(selected);
  }

  function openWaSend() {
    if (waEligible.length) {
      setSendHint(null);
      setWaSendOpen(true);
      return;
    }
    setSendHint(
      selectedIds.size === 0
        ? "Select at least one active contact to send to, or use “Select all”."
        : "None of the selected contacts have a phone number — WhatsApp needs one.",
    );
  }

  const del = useMutation({
    mutationFn: (id: string) => api(`/api/contacts/${id}`, { method: "DELETE" }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["contacts"] }),
  });

  // Restore an archived contact to the main list (its send history stays, so the schedule never re-sends the same template).
  // It goes back first in the list, so the page goes there (from the Restore filter) and marks it.
  const restored = useRestoredRows(["contacts"]);
  const showList = () => {
    setStatus("");
    setPage(1);
  };
  const restore = useMutation({
    mutationFn: (id: string) => api(`/api/contacts/${id}/restore`, { method: "POST", notify: false }),
    onSuccess: (_r, id) => void restored.show([id], showList),
    onError: restored.failed,
  });

  // Bulk "Delete (N)": the same checkbox selection as "Send email (N)", limited to
  // rows visible under the current search/status filter and page.
  const toast = useToast();
  const bulkDeleteIds = items.filter((c) => selectedIds.has(c.id)).map((c) => c.id);
  const bulkDel = useMutation({
    mutationFn: (ids: string[]) =>
      api<{ deleted: number }>("/api/contacts/bulk", { method: "DELETE", json: { ids }, notify: false }),
    onSuccess: (r, ids) => {
      const gone = new Set(ids);
      qc.setQueriesData<Page>({ queryKey: ["contacts"] }, (old) =>
        old?.items ? { ...old, items: old.items.filter((c) => !gone.has(c.id)) } : old,
      );
      setSelectedIds(new Set());
      toast.success(`${r.deleted} contact${r.deleted === 1 ? "" : "s"} deleted`);
      return qc.invalidateQueries({ queryKey: ["contacts"] });
    },
    onError: (err) => toast.fromError(err, "Couldn't delete the selected contacts"),
  });

  async function deleteSelected() {
    const ids = bulkDeleteIds;
    if (!ids.length) return;
    const ok = await confirm({
      title: `Delete ${ids.length} contact(s)?`,
      body: "This cannot be undone.",
      confirmText: "Delete",
      tone: "danger",
    });
    if (ok) bulkDel.mutate(ids);
  }

  // The import runs as a queued job; ContactImportStatus follows it and shows the summary.
  const [importJob, setImportJob] = useState<{ jobId: string; filename: string } | null>(null);
  const importMut = useMutation({
    mutationFn: async ({ file, columns, genders }: { file: File; columns: ImportColumns; genders: ImportGenders }) => {
      const { jobId } = await api<{ jobId: string }>("/api/contacts/import", { method: "POST", body: importForm(file, columns, genders) });
      return { jobId, filename: file.name };
    },
    onMutate: () => setImportJob(null),
    onSuccess: (job) => {
      setPreviewFile(null);
      setImportJob(job);
    },
  });
  // Every file opens in the preview first: columns, names and the rows that will be skipped.
  const [previewFile, setPreviewFile] = useState<File | null>(null);

  return (
    <div>
      <PageHeader
        title="Contacts"
        logo={<BrandIcon brand="mail" size={30} />}
        dangerAction={<SectionHardStopButton section="EMAIL" />}
        secondaryActions={[
          SHOW_AI_CALL &&
            aiCallsConfig.data?.enabled && {
              label: "AI Call",
              icon: PhoneCall,
              disabled: !aiCallsConfig.data.configured || !aiCallsConfig.data.canStart,
              title: !aiCallsConfig.data.canStart
                ? "Only admins can start AI calls"
                : !aiCallsConfig.data.configured
                  ? "Set VOICE_BACKEND_URL and VOICE_BACKEND_API_KEY to enable AI calls"
                  : "Call customers from an Excel / CSV file with the AI voice agent",
              onClick: () => setAiCallOpen(true),
            },
          { label: "Import file", icon: Upload, onClick: () => fileRef.current?.click() },
        ]}
        primaryAction={{ label: "Add contact", icon: Plus, onClick: () => setShowAdd(true) }}
        helper={
          <>
            Import a <b>.csv</b> or <b>.xlsx</b> file with an <code>email</code> column (plus optional{" "}
            <code>name</code>, or <code>first name</code> and <code>last name</code>, <code>phone</code>, <code>business name</code>), or a{" "}
            <b>.pdf</b> to pull every email address out of its text. Rows whose domain is not on the approved sending list
            (Settings) are skipped.
          </>
        }
      />
      <input
        ref={fileRef}
        type="file"
        accept=".csv,.xlsx,.pdf"
        hidden
        onChange={(e) => {
          const f = e.target.files?.[0];
          if (f) {
            importMut.reset();
            setPreviewFile(f);
          }
          e.target.value = "";
        }}
      />
      <SectionHardStopStatus section="EMAIL" />
      <SendScheduleCard channel="email" />
      <ContactStatsBar channel="email" listKey="contacts" />

      <ImportPreview
        kind="email"
        file={previewFile}
        title="Import contacts"
        onClose={() => setPreviewFile(null)}
        pending={importMut.isPending}
        error={importMut.error}
        onConfirm={(file, columns, genders) => importMut.mutate({ file, columns, genders })}
      />
      {importJob && (
        <ContactImportStatus key={importJob.jobId} {...importJob} onDismiss={() => setImportJob(null)} />
      )}
      {del.error && (
        <div className="mb-3">
          <ErrorNote error={del.error} />
        </div>
      )}
      {SHOW_WHATSAPP && waConfigured && selectedIds.size > 0 && waSkippedNoPhone > 0 && (
        <div className="mb-3 text-xs text-warn">
          {waSkippedNoPhone} contact{waSkippedNoPhone === 1 ? "" : "s"} skipped for WhatsApp — no
          phone number.
        </div>
      )}

      {sendHint && (
        <div className="mb-3 flex flex-wrap items-center gap-x-3 gap-y-1 rounded-lg bg-surface-muted px-3 py-2 text-sm">
          <span className="text-ink">{sendHint}</span>
          {selectableIds.length > 0 && (
            <button
              className="text-xs font-medium text-accent-ink hover:underline"
              onClick={() => {
                toggleAll(true);
                setSendHint(null);
              }}
            >
              Select all on this page
            </button>
          )}
          <button
            className="ml-auto text-xs text-slate-550 hover:underline"
            onClick={() => setSendHint(null)}
          >
            Dismiss
          </button>
        </div>
      )}

      <div className={FILTER_ROW}>
        <select
          className={FILTER_SELECT}
          aria-label="Status filter"
          value={status}
          onChange={(e) => {
            setStatus(e.target.value);
            setPage(1);
          }}
        >
          <option value="">All statuses</option>
          {["ACTIVE", "UNSUBSCRIBED", "BOUNCED", "COMPLAINED"].map((s) => (
            <option key={s}>{s}</option>
          ))}
          <option value="ARCHIVED">Restore</option>
        </select>
        <ListSearch
          value={search.text}
          onChange={search.setText}
          label="Search contacts"
          placeholder="Search name, business, email or phone"
        />
      </div>

      {/* Actions on the ticked contacts (shown only while some are ticked). */}
      <BulkActionBar
        count={selectedIds.size}
        onClear={() => setSelectedIds(new Set())}
        actions={[
          {
            label: `Send email (${selectedIds.size})`,
            icon: Send,
            title: "Send a template to the selected active contacts",
            onClick: openBulkSend,
          },
          SHOW_WHATSAPP && {
            label: `Send WhatsApp${waEligible.length > 0 ? ` (${waEligible.length})` : ""}`,
            icon: MessageCircle,
            disabled: !waConfigured,
            title: waConfigured
              ? "Send a WhatsApp template to the selected contacts that have a phone number"
              : WHATSAPP_NOT_CONFIGURED_HINT,
            onClick: openWaSend,
          },
          bulkDeleteIds.length > 0 && {
            label: `Delete (${bulkDeleteIds.length})`,
            icon: Trash2,
            tone: "danger",
            disabled: bulkDel.isPending,
            title: "Delete the selected contacts",
            onClick: () => void deleteSelected(),
          },
        ]}
      />

      {query.isLoading ? (
        <Spinner />
      ) : query.error ? (
        <ErrorNote error={query.error} />
      ) : items.length === 0 && term ? (
        <NoSearchResults card term={term} onClear={() => search.setText("")}>
          {status ? " with this status." : "."}
        </NoSearchResults>
      ) : (
        <>
          <Table
            head={[
              <input
                key="all"
                type="checkbox"
                className="align-middle"
                aria-label="Select all active contacts on this page"
                checked={allSelected}
                ref={(el) => {
                  if (el) el.indeterminate = selectedOnPage.length > 0 && !allSelected;
                }}
                disabled={selectableIds.length === 0}
                onChange={(e) => toggleAll(e.target.checked)}
              />,
              "Email",
              "Name",
              "Gender",
              "Business",
              "Phone",
              "Status",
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
                    aria-label={`Select ${c.email}`}
                    checked={selectedIds.has(c.id)}
                    disabled={c.status !== "ACTIVE" || !!c.archivedAt}
                    title={c.archivedAt ? "In Restore: restore it first" : c.status === "ACTIVE" ? undefined : "Contact is not active"}
                    onChange={(e) => toggleOne(c.id, e.target.checked)}
                  />
                </td>
                <td className="px-4 py-2.5 font-mono text-xs">{c.email}</td>
                <td className="px-4 py-2.5">
                  {[c.firstName, c.lastName].filter(Boolean).join(" ") || "—"}
                </td>
                <td className="px-4 py-2.5">
                  <GenderCell list="email" contact={c} name={[c.firstName, c.lastName].filter(Boolean).join(" ")} queryKey={["contacts"]} />
                </td>
                <td className="px-4 py-2.5">{c.businessName || "—"}</td>
                <td className="whitespace-nowrap px-4 py-2.5">{showPhone(c.phone)}</td>
                <td className="px-4 py-2.5">
                  <Badge tone={statusTone[c.status] ?? "neutral"}>{c.status}</Badge>
                  {c.archivedAt && (
                    <span className="ml-1.5" title={`Moved to Restore ${new Date(c.archivedAt).toLocaleString()}`}>
                      <Badge tone="neutral">Restore · {archiveReasonLabel(c.archiveReason)}</Badge>
                    </span>
                  )}
                </td>
                <td className="px-4 py-2.5 text-slate-550">
                  {new Date(c.createdAt).toLocaleDateString()}
                </td>
                <td className={ROW_ACTIONS_CELL}>
                  <div className="flex items-center justify-end gap-3">
                    {c.archivedAt && (
                      <button
                        className="text-xs font-medium text-accent-ink hover:underline disabled:opacity-50"
                        disabled={restore.isPending}
                        title="Bring this contact back to the main list"
                        onClick={() => restore.mutate(c.id)}
                      >
                        Restore
                      </button>
                    )}
                    <button
                      className="text-xs text-accent-ink hover:underline"
                      title="Edit this contact"
                      onClick={() => setEditContact(c)}
                    >
                      Edit
                    </button>
                    <button
                      className="text-xs text-crit hover:underline disabled:opacity-50"
                      disabled={del.isPending}
                      title="Delete this contact"
                      onClick={async () => {
                        const ok = await confirm({
                          title: `Delete ${c.email}?`,
                          body: "This removes the contact and its email history.",
                          confirmText: "Delete",
                          tone: "danger",
                        });
                        if (ok) del.mutate(c.id);
                      }}
                    >
                      Delete
                    </button>
                  </div>
                </td>
              </tr>
            ))}
          </Table>
          <Pagination
            page={query.data!.page}
            pageSize={query.data!.pageSize}
            total={query.data!.total}
            onChange={setPage}
          />
        </>
      )}

      {SHOW_WHATSAPP && (
        <SendWhatsApp
          recipients={waRecipients}
          source="contacts"
          onClose={() => setWaSendOpen(false)}
          onSelectionConsumed={() => setSelectedIds(new Set())}
        />
      )}

      {SHOW_AI_CALL && aiCallsConfig.data?.enabled && (
        <AiCallModal open={aiCallOpen} onClose={() => setAiCallOpen(false)} config={aiCallsConfig.data} />
      )}

      <AddContactModal open={showAdd} onClose={() => setShowAdd(false)} />
      <EditContactModal contact={editContact} onClose={() => setEditContact(null)} />
      <SendEmailModal
        contacts={sendTargets}
        onClose={() => setSendTargets(null)}
        onSent={() => setSelectedIds(new Set())}
      />
    </div>
  );
}

/** A Contacts import job's result (apps/api queue/contactImport.ts). created + updated + duplicates + failed = selectedRows. */
interface ContactImportResult {
  totalRows: number;
  maxRows: number;
  selectedRows: number;
  skippedOverLimit: number;
  created: number;
  updated: number;
  /** The same email again later in the file: applied to that contact. */
  duplicates: number;
  /** The email belongs to an archived contact (0048): skipped, not re-added. Absent from older workers. */
  alreadyArchived?: number;
  /** No usable email address. */
  skipped: number;
  /** Email domain not on the approved sending list (domainMode BLOCKLIST: on the blocked list). */
  rejectedDomain: number;
  failed: number;
  /** Only set when Settings → "Email all domains except blocked ones" was on for this import. */
  domainMode?: "BLOCKLIST";
  /** Only set when a Stop all (ENABLE_HARD_STOP) ended this import: the rows after the batch being written. */
  hardStop?: { reason: string; notImported: number };
  /** Rows without a usable email, with the reason (the first 200). */
  skippedRows?: SkippedRow[];
}

interface ContactImportJobView {
  jobId: string;
  state: "PENDING" | "ACTIVE" | "COMPLETED" | "FAILED" | "DEAD";
  result: ContactImportResult | null;
  failedReason: string | null;
}

const IMPORT_FINISHED = new Set<ContactImportJobView["state"]>(["COMPLETED", "FAILED", "DEAD"]);

/** Follows a queued Contacts import until it finishes, then shows its summary. */
export function ContactImportStatus({ jobId, filename, onDismiss }: { jobId: string; filename: string; onDismiss: () => void }) {
  const qc = useQueryClient();
  const job = useQuery({
    queryKey: ["contact-import", jobId],
    queryFn: () => api<ContactImportJobView>(`/api/contacts/import/${encodeURIComponent(jobId)}`),
    refetchInterval: (q) => (q.state.data && IMPORT_FINISHED.has(q.state.data.state) ? false : 1500),
  });
  const state = job.data?.state;
  useEffect(() => {
    if (state === "COMPLETED") void qc.invalidateQueries({ queryKey: ["contacts"] });
  }, [state, qc]);

  if (job.error) {
    return (
      <div className="mb-3">
        <ErrorNote error={job.error} />
      </div>
    );
  }
  if (!job.data || !IMPORT_FINISHED.has(job.data.state)) {
    return (
      <div className="mb-3 text-sm text-slate-550" role="status">
        Importing {filename}…
      </div>
    );
  }
  const r = job.data.result;
  if (job.data.state !== "COMPLETED" || !r) {
    return (
      <div className="mb-3">
        <ErrorNote error={new Error(`Import of ${filename} failed: ${job.data.failedReason ?? "unknown error"}`)} />
      </div>
    );
  }
  const n = (v: number) => fullNumber.format(v);
  const blocklist = r.domainMode === "BLOCKLIST";
  const details = [
    `Imported: ${n(r.created)} new, ${n(r.updated)} already saved (updated)`,
    r.skipped ? `${n(r.skipped)} without ${blocklist ? "a valid" : "an"} email address` : null,
    r.rejectedDomain
      ? blocklist
        ? `${n(r.rejectedDomain)} skipped: blocked domain`
        : `${n(r.rejectedDomain)} with an email domain not on the approved list (Settings)`
      : null,
    r.duplicates ? `${n(r.duplicates)} repeating an email from an earlier row (applied to that contact)` : null,
    r.alreadyArchived ? `${n(r.alreadyArchived)} already in Restore (skipped, not re-added; bring them back from the Restore filter)` : null,
    r.hardStop
      ? `Stopped: ${n(r.hardStop.notImported)} not imported (${r.hardStop.reason}; download them from Send Queue → Stop all running sends)`
      : null,
  ]
    .filter(Boolean)
    .join(" · ");
  return (
    <ImportSummaryCard title={`Import summary: ${filename}`} onDismiss={onDismiss}>
      {typeof r.totalRows === "number" ? (
        <ImportCountsSummary
          counts={{
            totalRows: r.totalRows,
            maxRows: r.maxRows,
            selectedRows: r.selectedRows,
            imported: r.created + r.updated,
            failed: r.failed,
            duplicates: r.duplicates,
            skippedOverLimit: r.skippedOverLimit,
          }}
          extra={r.alreadyArchived ? [{ label: "Already in Restore", value: r.alreadyArchived, tone: "warn" }] : []}
          details={details}
        />
      ) : (
        // A job finished by a worker from before the import limit: only its own counts.
        <p className="text-sm">
          Import finished: {n(r.created)} new, {n(r.updated)} updated.
        </p>
      )}
      <SkippedRowsList rows={r.skippedRows} total={r.skipped} />
    </ImportSummaryCard>
  );
}

function useTemplateOptions(enabled: boolean) {
  return useQuery({
    queryKey: ["templates"],
    queryFn: () => api<{ items: Template[] }>("/api/templates"),
    enabled,
  });
}

function TemplateSelect({
  value,
  onChange,
  disabled,
}: {
  value: string;
  onChange: (v: string) => void;
  disabled?: boolean;
}) {
  const templates = useTemplateOptions(true);
  return (
    <>
      <label className="label">Template</label>
      <select
        className="input mb-3"
        value={value}
        onChange={(e) => onChange(e.target.value)}
        disabled={disabled}
        required
      >
        <option value="">Select…</option>
        {templates.data?.items.map((t) => (
          <option key={t.id} value={t.id}>
            {t.name}
          </option>
        ))}
      </select>
    </>
  );
}

/**
 * "Send email" for one or more selected contacts. Confirming creates a
 * server-side paced drip batch (one send at a time with a random gap — see
 * Settings → Bulk send pacing) and hands off immediately: the modal closes, the
 * selection clears, and progress is tracked on the Send Queue page. Even a single
 * recipient goes through a batch so every send shows up there.
 */
function SendEmailModal({
  contacts,
  onClose,
  onSent,
}: {
  contacts: Contact[] | null;
  onClose: () => void;
  /** The send has been kicked off — clear the selection. */
  onSent: () => void;
}) {
  const open = !!contacts && contacts.length > 0;
  const count = contacts?.length ?? 0;
  const only = count === 1 ? contacts?.[0] : undefined;

  return (
    <Modal
      open={open}
      onClose={onClose}
      title={only ? `Send email to ${only.email}` : `Send email to ${count} contacts`}
    >
      {open ? (
        <SendEmailBody
          key={contacts!.map((c) => c.id).join(",")}
          contacts={contacts!}
          onClose={onClose}
          onSent={onSent}
        />
      ) : null}
    </Modal>
  );
}

function SendEmailBody({
  contacts,
  onClose,
  onSent,
}: {
  contacts: Contact[];
  onClose: () => void;
  onSent: () => void;
}) {
  const toast = useToast();
  const [templateId, setTemplateId] = useState("");
  const [purgeAfter, setPurgeAfter] = useState(false);

  const start = useMutation({
    mutationFn: () =>
      api<{ batchId: string }>("/api/contacts/send", {
        method: "POST",
        json: { templateId, contactIds: contacts.map((c) => c.id), purgeAfter },
        notify: false,
      }),
    onSuccess: () => {
      toast.success("Send started", [
        "Track progress on the Send Queue page (Email tab).",
        ...(purgeAfter ? ["Contacts emailed successfully will be deleted once the batch finishes. Failed ones are kept."] : []),
      ]);
      onSent();
      onClose();
    },
  });

  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        start.mutate();
      }}
    >
      <p className="mb-3 text-sm text-slate-550">
        Sends the selected template to all <b>{contacts.length}</b> selected contact
        {contacts.length === 1 ? "" : "s"}, one at a time with a random gap between each (Settings →
        Bulk send pacing). Contacts that are unsubscribed, bounced or whose domain isn't on the
        approved sending list are skipped. Once you start, this window closes — follow the batch on
        the <b>Send Queue</b> page.
      </p>
      <TemplateSelect value={templateId} onChange={setTemplateId} disabled={start.isPending} />
      <label className="mb-3 flex items-start gap-2 text-sm">
        <input
          type="checkbox"
          className="mt-0.5"
          checked={purgeAfter}
          disabled={start.isPending}
          onChange={(e) => setPurgeAfter(e.target.checked)}
        />
        <span>
          Remove contacts emailed successfully
          <span className="block text-xs text-slate-550">
            For lead-generation blasts — once every send is done, deletes the recipients whose email
            was sent (and their email history). Failed or skipped recipients are never deleted.
          </span>
        </span>
      </label>
      {start.error && <ErrorNote error={start.error} />}
      <div className="mt-4 flex justify-end gap-2">
        <button type="button" className="btn-ghost" onClick={onClose}>
          Cancel
        </button>
        <button className="btn-primary" disabled={start.isPending || !templateId}>
          {start.isPending ? "Starting…" : `Start sending (${contacts.length})`}
        </button>
      </div>
    </form>
  );
}

function Pagination({
  page,
  pageSize,
  total,
  onChange,
}: {
  page: number;
  pageSize: number;
  total: number;
  onChange: (p: number) => void;
}) {
  const pages = Math.max(1, Math.ceil(total / pageSize));
  return (
    <div className="mt-3 flex items-center justify-between text-sm text-slate-550">
      <span>{total} contacts</span>
      <div className="flex gap-2">
        <button className="btn-ghost" disabled={page <= 1} onClick={() => onChange(page - 1)}>
          Prev
        </button>
        <span className="px-2 py-2">
          {page} / {pages}
        </span>
        <button className="btn-ghost" disabled={page >= pages} onClick={() => onChange(page + 1)}>
          Next
        </button>
      </div>
    </div>
  );
}

function AddContactModal({ open, onClose }: { open: boolean; onClose: () => void }) {
  const qc = useQueryClient();
  const [email, setEmail] = useState("");
  const [firstName, setFirst] = useState("");
  const [lastName, setLast] = useState("");
  const [phone, setPhone] = useState("");
  const [businessName, setBusiness] = useState("");
  const mut = useMutation({
    mutationFn: () =>
      api("/api/contacts", {
        method: "POST",
        json: {
          email,
          firstName: firstName || undefined,
          lastName: lastName || undefined,
          phone: phone || undefined,
          businessName: businessName || undefined,
        },
      }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["contacts"] });
      setEmail("");
      setFirst("");
      setLast("");
      setPhone("");
      setBusiness("");
      onClose();
    },
  });

  return (
    <Modal open={open} onClose={onClose} title="Add contact">
      <form
        onSubmit={(e) => {
          e.preventDefault();
          mut.mutate();
        }}
      >
        <label className="label">Email</label>
        <input className="input mb-3" type="email" value={email} onChange={(e) => setEmail(e.target.value)} required />
        <div className="mb-3 grid grid-cols-1 gap-3 sm:grid-cols-2">
          <div>
            <label className="label">First name</label>
            <input className="input" value={firstName} onChange={(e) => setFirst(e.target.value)} />
          </div>
          <div>
            <label className="label">Last name</label>
            <input className="input" value={lastName} onChange={(e) => setLast(e.target.value)} />
          </div>
        </div>
        <div className="mb-3 grid grid-cols-1 gap-3 sm:grid-cols-2">
          <div className="sm:col-span-2">
            <label className="label">Phone number <span className="text-slate-550">(optional)</span></label>
            <PhoneInput value={phone} onChange={setPhone} />
          </div>
          <div>
            <label className="label">Business name <span className="text-slate-550">(optional)</span></label>
            <input
              className="input"
              value={businessName}
              onChange={(e) => setBusiness(e.target.value)}
            />
          </div>
        </div>
        {mut.error && <ErrorNote error={mut.error} />}
        <div className="mt-4 flex justify-end gap-2">
          <button type="button" className="btn-ghost" onClick={onClose}>
            Cancel
          </button>
          <button className="btn-primary" disabled={mut.isPending || !phoneOk(phone)}>
            Add
          </button>
        </div>
      </form>
    </Modal>
  );
}

const CONTACT_STATUSES = ["ACTIVE", "UNSUBSCRIBED", "BOUNCED", "COMPLAINED"];

function EditContactModal({ contact, onClose }: { contact: Contact | null; onClose: () => void }) {
  return (
    <Modal open={!!contact} onClose={onClose} title={`Edit ${contact?.email ?? "contact"}`}>
      {contact ? <EditContactForm key={contact.id} contact={contact} onClose={onClose} /> : null}
    </Modal>
  );
}

function EditContactForm({ contact, onClose }: { contact: Contact; onClose: () => void }) {
  const qc = useQueryClient();
  const [form, setForm] = useState({
    email: contact.email,
    firstName: contact.firstName ?? "",
    lastName: contact.lastName ?? "",
    phone: contact.phone ?? "",
    businessName: contact.businessName ?? "",
    status: contact.status,
  });
  const mut = useMutation({
    mutationFn: () =>
      api(`/api/contacts/${contact.id}`, {
        method: "PUT",
        json: {
          email: form.email,
          firstName: form.firstName || null,
          lastName: form.lastName || null,
          phone: form.phone || null,
          businessName: form.businessName || null,
          status: form.status,
        },
      }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["contacts"] });
      onClose();
    },
  });

  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        mut.mutate();
      }}
    >
      <label className="label">Email</label>
      <input
        className="input mb-3"
        type="email"
        value={form.email}
        onChange={(e) => setForm({ ...form, email: e.target.value })}
        required
      />
      <div className="mb-3 grid grid-cols-1 gap-3 sm:grid-cols-2">
        <div>
          <label className="label">First name</label>
          <input
            className="input"
            value={form.firstName}
            onChange={(e) => setForm({ ...form, firstName: e.target.value })}
          />
        </div>
        <div>
          <label className="label">Last name</label>
          <input
            className="input"
            value={form.lastName}
            onChange={(e) => setForm({ ...form, lastName: e.target.value })}
          />
        </div>
      </div>
      <div className="mb-3 grid grid-cols-1 gap-3 sm:grid-cols-2">
        <div className="sm:col-span-2">
          <label className="label">Phone number <span className="text-slate-550">(optional)</span></label>
          <PhoneInput value={form.phone} onChange={(phone) => setForm({ ...form, phone })} />
        </div>
        <div>
          <label className="label">Business name <span className="text-slate-550">(optional)</span></label>
          <input
            className="input"
            value={form.businessName}
            onChange={(e) => setForm({ ...form, businessName: e.target.value })}
          />
        </div>
      </div>
      <label className="label">Status</label>
      <select
        className="input mb-3"
        value={form.status}
        onChange={(e) => setForm({ ...form, status: e.target.value })}
      >
        {CONTACT_STATUSES.map((s) => (
          <option key={s}>{s}</option>
        ))}
      </select>
      {mut.error && <ErrorNote error={mut.error} />}
      <div className="mt-4 flex justify-end gap-2">
        <button type="button" className="btn-ghost" onClick={onClose}>
          Cancel
        </button>
        <button
          className="btn-primary"
          // An unchanged stored number is kept as is, even if it predates the stricter check.
          disabled={mut.isPending || (form.phone !== (contact.phone ?? "") && !phoneOk(form.phone))}
        >
          {mut.isPending ? "Saving…" : "Save changes"}
        </button>
      </div>
    </form>
  );
}

import { useEffect, useRef, useState } from "react";
import { BrandIcon } from "../components/automation/BrandIcons";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api, apiResponse } from "../lib/api";
import { Download, Pause, Play, Plus, Send, Trash2, Upload } from "lucide-react";
import { FILTER_ROW, FILTER_SELECT, PageHeader, ROW_ACTIONS_CELL, TABLE_ROW } from "../components/PageHeader";
import { ListSearch, NoSearchResults, useListSearch } from "../components/ListSearch";
import { BulkActionBar } from "../components/BulkActionBar";
import { Badge, EmptyState, ErrorNote, Modal, Skeleton, Table, type BadgeTone } from "../components/ui";
import { SectionHardStopButton, SectionHardStopStatus } from "../components/HardStopButton";
// The card renders nothing unless ENABLE_WHATSAPP_SCHEDULE; useScheduleOn adds the schedule columns and Pause / Resume.
import { SendScheduleCard, useScheduleOn } from "../components/SendScheduleCard";
// Total / pending / sent today / next run: WhatsApp contacts only (GET /api/contacts/stats?channel=whatsapp).
import { ContactStatsBar } from "../components/ContactStatsBar";
import { useConfirm } from "../components/confirm";
import { useToast } from "../components/toast";
import { useRestoredRows } from "../components/restoredRows";
import { SendWhatsApp, type WhatsAppRecipient } from "../components/SendWhatsApp";
import { useWhatsAppConfig, WHATSAPP_NOT_CONFIGURED_HINT } from "../lib/whatsapp";
import { archiveReasonLabel, formatPhoneDisplay, type ImportColumns, type ImportGenders, type SkippedRow } from "@dispatch/shared";
import { PhoneInput, phoneInputOk } from "../components/PhoneInput";
import { ImportCountsSummary, ImportSummaryCard } from "../components/ImportSummary";
import { fullNumber } from "../lib/numberFormat";
import { importFilterStepOn } from "../lib/importFilter";
import { WhatsAppImportFilter } from "../components/ImportFilterFlows";
import { GenderCell, type GenderValue } from "../components/Gender";
import { importForm, ImportPreview, SkippedRowsList } from "../components/ImportPreview";
import { ContactTagBadges, ContactTagFilter } from "../components/interestedLeads/ContactTags";
import type { ContactTag } from "../lib/interestedLeads";

/** POST /api/whatsapp/contacts/import. created + updated + duplicates + failed = selectedRows. */
interface WhatsAppImportResult {
  totalRows: number;
  maxRows: number;
  selectedRows: number;
  skippedOverLimit: number;
  created: number;
  updated: number;
  /** The same number again later in the file: applied to that contact. */
  duplicates: number;
  /** The number belongs to an archived contact (0048): skipped, not re-added. */
  alreadyArchived?: number;
  /** No usable phone number. */
  failed: number;
  /** Of `updated`: nothing in the file was different. Absent from an older API. */
  unchanged?: number;
  /** Of `unchanged`: the name in our own export was only the WhatsApp profile name, so it was not saved. */
  profileNameOnly?: number;
  skippedRows?: SkippedRow[];
}

interface WContact extends GenderValue {
  id: string;
  phone: string;
  firstName?: string | null;
  lastName?: string | null;
  businessName?: string | null;
  status: string;
  createdAt: string;
  /** Archived by the schedule's "Remove contact from list after send" (migration 0048); listed only under "Archived". */
  archivedAt?: string | null;
  archiveReason?: string | null;
  /** Display only: the latest WhatsApp send to this number (never hides the contact or blocks a send). */
  lastResult?: { status: string; errorCode: string | null; at: string; cooldownUntil: string | null; duplicate?: boolean } | null;
  /** Scheduled sending on: this contact's state for the saved template (null = not tried yet). */
  scheduleStatus?: { status: string; sentAt: string | null; error: string | null } | null;
  /** Scheduled sending on: when anything was last sent to this number. */
  lastSentAt?: string | null;
  /** Interested leads (0054): "Interested: <field>" tags; absent when the contact has none. */
  tags?: ContactTag[];
}
interface Page {
  items: WContact[];
  total: number;
  page: number;
  pageSize: number;
}

const RESULT_TONE: Record<string, "ok" | "warn" | "crit" | "neutral"> = {
  READ: "ok",
  DELIVERED: "ok",
  SENT: "neutral",
  QUEUED: "neutral",
  SENDING: "neutral",
  SKIPPED: "warn",
  FAILED: "crit",
};

/** "Failed · 131049", with the cooldown end when one applies. */
function LastResult({ r }: { r: WContact["lastResult"] }) {
  if (!r) return <span className="text-slate-400">—</span>;
  const label = r.duplicate
    ? "Skipped (duplicate)"
    : `${r.status.charAt(0)}${r.status.slice(1).toLowerCase()}${r.errorCode ? ` · ${r.errorCode}` : ""}`;
  return (
    <span title={`Latest WhatsApp send: ${new Date(r.at).toLocaleString()}`}>
      <Badge tone={RESULT_TONE[r.status] ?? "neutral"}>{label}</Badge>
      {r.cooldownUntil && (
        <span className="mt-0.5 block text-[11px] text-slate-550">
          Marketing templates skipped until {new Date(r.cooldownUntil).toLocaleString()}
        </span>
      )}
    </span>
  );
}

const BASE_STATUSES = ["ACTIVE", "UNSUBSCRIBED", "BLOCKED"];
/** PAUSED ("Pause contact", migration 0047) is offered only while scheduled sending is on. */
const statusesFor = (scheduleOn: boolean) => (scheduleOn ? [...BASE_STATUSES, "PAUSED"] : BASE_STATUSES);
const statusTone: Record<string, "ok" | "warn" | "crit" | "neutral"> = {
  ACTIVE: "ok",
  UNSUBSCRIBED: "warn",
  BLOCKED: "crit",
  PAUSED: "neutral",
};
const statusLabel = (s: string) => `${s.charAt(0)}${s.slice(1).toLowerCase()}`;

/** The contact's state for the scheduled template: Sent / Failed / Skipped / Sending / Pending. */
function ScheduleState({ c }: { c: WContact }) {
  const s = c.scheduleStatus;
  if (s === undefined) {
    return (
      <span className="text-slate-400" title="Save a schedule (with a template) first">
        —
      </span>
    );
  }
  if (c.lastResult?.duplicate) return <Badge tone="warn">Skipped (duplicate)</Badge>;
  if (!s) {
    return c.status === "ACTIVE" ? (
      <Badge tone="accent">Pending</Badge>
    ) : (
      <span className="text-slate-400" title="Only active contacts are sent to">
        —
      </span>
    );
  }
  const map: Record<string, { label: string; tone: BadgeTone }> = {
    sent: { label: "Sent", tone: "ok" },
    failed: { label: "Failed", tone: "crit" },
    skipped: { label: "Skipped", tone: "warn" },
    sending: { label: "Sending", tone: "accent" },
  };
  const m = map[s.status] ?? { label: s.status, tone: "neutral" as BadgeTone };
  const title = s.status === "sent" && s.sentAt ? `Sent ${new Date(s.sentAt).toLocaleString()}` : (s.error ?? undefined);
  return (
    <span title={title}>
      <Badge tone={m.tone}>{m.label}</Badge>
    </span>
  );
}

/** Loading rows shaped like the table (checkbox, phone, name, …). */
function TableSkeleton({ cols }: { cols: number }) {
  return (
    <div className="rounded-xl border border-line/70 bg-surface shadow-card" role="status" aria-label="Loading contacts">
      {Array.from({ length: 6 }).map((_, r) => (
        <div key={r} className="flex h-14 items-center gap-4 border-b border-line-subtle px-4 last:border-0">
          {Array.from({ length: cols }).map((__, c) => (
            <Skeleton key={c} className={c === 0 ? "h-4 w-4" : "h-3.5 flex-1"} />
          ))}
        </div>
      ))}
    </div>
  );
}

/** Required, and valid for its country (shared PhoneInput rules; +91 = 10-digit mobile). */
const phoneOk = (s: string) => phoneInputOk(s, true);
/** Stored as digits with country code (919876543210) → "+91 98765 43210". */
const showPhone = (digits: string) => formatPhoneDisplay(`+${digits}`);

export function WhatsAppContactsPage() {
  const qc = useQueryClient();
  const confirm = useConfirm();
  const config = useWhatsAppConfig();
  const scheduleOn = useScheduleOn("whatsapp");
  const STATUSES = statusesFor(scheduleOn);
  const [status, setStatus] = useState("");
  const [tag, setTag] = useState(""); // Interested leads tag filter (shown only when tags exist)
  const [page, setPage] = useState(1);
  // The search box: name, business or phone (with or without +91), over every contact; a new search → page 1.
  const search = useListSearch(() => setPage(1));
  const term = search.term;
  const [showAdd, setShowAdd] = useState(false);
  const [editContact, setEditContact] = useState<WContact | null>(null);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [sendOpen, setSendOpen] = useState(false);
  // Shown when the send button is clicked with nothing selected — the button
  // itself stays enabled (unless WhatsApp isn't configured).
  const [sendHint, setSendHint] = useState<string | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);

  const query = useQuery({
    queryKey: ["whatsapp-contacts", term, status, page, tag],
    queryFn: () => {
      const p = new URLSearchParams({ page: String(page), pageSize: "25" });
      if (term) p.set("search", term);
      if (status) p.set("status", status);
      if (tag) p.set("tag", tag);
      return api<Page>(`/api/whatsapp/contacts?${p}`);
    },
  });

  useEffect(() => {
    setSelectedIds(new Set());
  }, [term, status, page, tag]);

  useEffect(() => {
    setSendHint(null);
  }, [selectedIds]);

  const items = query.data?.items ?? [];
  // Active contacts can be sent to or paused; paused ones can be resumed (or deleted).
  // Archived contacts (the "Archived" filter) are never sent to from here: Restore them first.
  const selectableIds = items.filter((c) => (c.status === "ACTIVE" || c.status === "PAUSED") && !c.archivedAt).map((c) => c.id);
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

  const del = useMutation({
    mutationFn: (id: string) => api(`/api/whatsapp/contacts/${id}`, { method: "DELETE" }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["whatsapp-contacts"] }),
  });

  // Restore an archived contact to the main list (its send history stays, so the schedule never re-sends the same template).
  // It goes back first in the list, so the page goes there (from the Restore filter) and marks it.
  const restored = useRestoredRows(["whatsapp-contacts"]);
  const showList = () => {
    setStatus("");
    setPage(1);
  };
  const restore = useMutation({
    mutationFn: (id: string) => api(`/api/whatsapp/contacts/${id}/restore`, { method: "POST", notify: false }),
    onSuccess: (_r, id) => void restored.show([id], showList),
    onError: restored.failed,
  });

  // Bulk "Delete (N)": the same checkbox selection as "Send message (N)", limited to
  // rows visible under the current search/status filter and page.
  const toast = useToast();
  const bulkDeleteIds = items.filter((c) => selectedIds.has(c.id)).map((c) => c.id);
  const bulkDel = useMutation({
    mutationFn: (ids: string[]) =>
      api<{ deleted: number }>("/api/whatsapp/contacts/bulk", { method: "DELETE", json: { ids }, notify: false }),
    onSuccess: (r, ids) => {
      const gone = new Set(ids);
      qc.setQueriesData<Page>({ queryKey: ["whatsapp-contacts"] }, (old) =>
        old?.items ? { ...old, items: old.items.filter((c) => !gone.has(c.id)) } : old,
      );
      setSelectedIds(new Set());
      toast.success(`${r.deleted} contact${r.deleted === 1 ? "" : "s"} deleted`);
      return qc.invalidateQueries({ queryKey: ["whatsapp-contacts"] });
    },
    onError: (err) => toast.fromError(err, "Couldn't delete the selected contacts"),
  });

  // "Pause contact" / "Resume" (scheduled sending on): ACTIVE ↔ PAUSED for the ticked rows on this page.
  const pauseIds = items.filter((c) => selectedIds.has(c.id) && c.status === "ACTIVE").map((c) => c.id);
  const resumeIds = items.filter((c) => selectedIds.has(c.id) && c.status === "PAUSED").map((c) => c.id);
  const bulkPause = useMutation({
    mutationFn: ({ ids, paused }: { ids: string[]; paused: boolean }) =>
      api<{ updated: number }>("/api/whatsapp/contacts/bulk-pause", { method: "POST", json: { ids, paused }, notify: false }),
    onSuccess: (r, { paused }) => {
      setSelectedIds(new Set());
      toast.success(`${r.updated} contact${r.updated === 1 ? "" : "s"} ${paused ? "paused" : "resumed"}`);
      void qc.invalidateQueries({ queryKey: ["send-schedule", "whatsapp"] });
      return qc.invalidateQueries({ queryKey: ["whatsapp-contacts"] });
    },
    onError: (err) => toast.fromError(err, "Couldn't change the selected contacts"),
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

  // The summary card below replaces the old "Contacts imported" toast: it also says what wasn't imported.
  const [importResult, setImportResult] = useState<{ filename: string; result: WhatsAppImportResult } | null>(null);
  const importMut = useMutation({
    mutationFn: async ({ file, columns, genders }: { file: File; columns: ImportColumns; genders: ImportGenders }) => {
      const result = await api<WhatsAppImportResult>("/api/whatsapp/contacts/import", {
        method: "POST",
        body: importForm(file, columns, genders),
        notify: false,
      });
      return { filename: file.name, result };
    },
    onMutate: () => setImportResult(null),
    onSuccess: (r) => {
      setPreviewFile(null);
      setImportResult(r);
      return qc.invalidateQueries({ queryKey: ["whatsapp-contacts"] });
    },
  });
  // Every file opens in a preview first (columns, names, skipped rows). ENABLE_IMPORT_FILTER_STEP on: the filter step is
  // that preview; the column choice opens before it when no name or phone column was found, or on "Change columns".
  const [previewFile, setPreviewFile] = useState<File | null>(null);
  const [filterNext, setFilterNext] = useState(false);
  const [filterFile, setFilterFile] = useState<{ file: File; columns: ImportColumns | null } | null>(null);
  const [pickedColumns, setPickedColumns] = useState<ImportColumns | null>(null);
  const [pickedGenders, setPickedGenders] = useState<ImportGenders>({}); // kept while going back and forth
  const startImport = async (f: File) => {
    const filter = await importFilterStepOn(qc);
    setFilterNext(filter);
    setPickedColumns(null);
    setPickedGenders({});
    importMut.reset();
    if (filter) setFilterFile({ file: f, columns: null });
    else setPreviewFile(f);
  };

  const exportMut = useMutation({
    mutationFn: async () => {
      const res = await apiResponse("/api/whatsapp/contacts/export");
      if (!res.ok) throw new Error("The contacts could not be exported. Try again.");
      return { blob: await res.blob(), name: /filename="([^"]+)"/.exec(res.headers.get("content-disposition") ?? "")?.[1] ?? "whatsapp-contacts.csv" };
    },
    onSuccess: ({ blob, name }) => {
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = name;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
    },
    onError: (err) => toast.fromError(err, "Export failed"),
  });

  const configured = config.data?.configured ?? false;
  const activeSelectedCount = items.filter(
    (c) => selectedIds.has(c.id) && c.status === "ACTIVE" && !c.archivedAt,
  ).length;

  function openSend() {
    if (activeSelectedCount > 0) {
      setSendHint(null);
      setSendOpen(true);
      return;
    }
    setSendHint("Select at least one active contact to send to, or use “Select all”.");
  }

  const sendTargets: WhatsAppRecipient[] | null = sendOpen
    ? items
        .filter((c) => selectedIds.has(c.id) && c.status === "ACTIVE" && !c.archivedAt)
        .map((c) => ({
          id: c.id,
          phone: c.phone,
          firstName: c.firstName,
          lastName: c.lastName,
          businessName: c.businessName,
        }))
    : null;

  return (
    <div>
      <PageHeader
        title="WhatsApp Contacts"
        logo={<BrandIcon brand="whatsapp" size={30} />}
        dangerAction={<SectionHardStopButton section="WHATSAPP" />}
        secondaryActions={[
          { label: "Import file", icon: Upload, onClick: () => fileRef.current?.click() },
          { label: exportMut.isPending ? "Exporting…" : "Export", icon: Download, disabled: exportMut.isPending, onClick: () => exportMut.mutate() },
        ]}
        primaryAction={{ label: "Add contact", icon: Plus, onClick: () => setShowAdd(true) }}
        helper={
          <>
            Import a <b>.csv</b> or <b>.xlsx</b> file with a <code>phone</code> column (plus optional{" "}
            <code>name</code>, or <code>first name</code> and <code>last name</code>, and <code>business name</code>). You see a
            preview before anything is saved.
          </>
        }
      />
      <input
        ref={fileRef}
        type="file"
        accept=".csv,.xlsx"
        hidden
        onChange={(e) => {
          const f = e.target.files?.[0];
          if (f) void startImport(f);
          e.target.value = "";
        }}
      />
      <SectionHardStopStatus section="WHATSAPP" />
      <SendScheduleCard channel="whatsapp" />
      <ContactStatsBar channel="whatsapp" listKey="whatsapp-contacts" />

      {importResult && (
        <ImportSummaryCard title={`Import summary: ${importResult.filename}`} onDismiss={() => setImportResult(null)}>
          <ImportCountsSummary
            counts={{ ...importResult.result, imported: importResult.result.created + importResult.result.updated }}
            extra={
              importResult.result.alreadyArchived
                ? [{ label: "Already in Restore", value: importResult.result.alreadyArchived, tone: "warn" }]
                : []
            }
            details={[
              `Imported: ${fullNumber.format(importResult.result.created)} new, ${fullNumber.format(importResult.result.updated)} already saved ${
                importResult.result.unchanged === undefined
                  ? "(updated)"
                  : `(${fullNumber.format(importResult.result.updated - importResult.result.unchanged)} changed, ${fullNumber.format(importResult.result.unchanged)} unchanged)`
              }`,
              importResult.result.failed ? `${fullNumber.format(importResult.result.failed)} without a usable phone number` : null,
              importResult.result.duplicates
                ? `${fullNumber.format(importResult.result.duplicates)} repeating a number from an earlier row (applied to that contact)`
                : null,
              importResult.result.alreadyArchived
                ? `${fullNumber.format(importResult.result.alreadyArchived)} already in Restore (skipped, not re-added; bring them back from the Restore filter)`
                : null,
              importResult.result.profileNameOnly
                ? `${fullNumber.format(importResult.result.profileNameOnly)} only had a WhatsApp profile name (not saved as the contact's name)`
                : null,
            ]
              .filter(Boolean)
              .join(" · ")}
          />
          <SkippedRowsList rows={importResult.result.skippedRows} total={importResult.result.failed} />
        </ImportSummaryCard>
      )}
      {del.error && (
        <div className="mb-3">
          <ErrorNote error={del.error} />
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
          {STATUSES.map((s) => (
            <option key={s}>{s}</option>
          ))}
          <option value="ARCHIVED">Restore</option>
        </select>
        <ContactTagFilter
          className={FILTER_SELECT}
          value={tag}
          onChange={(t) => {
            setTag(t);
            setPage(1);
          }}
        />
        <ListSearch value={search.text} onChange={search.setText} label="Search contacts" placeholder="Search name, business or phone" />
      </div>

      {/* Actions on the ticked contacts (shown only while some are ticked). */}
      <BulkActionBar
        count={selectedIds.size}
        onClear={() => setSelectedIds(new Set())}
        actions={[
          {
            label: `Send WhatsApp${activeSelectedCount > 0 ? ` (${activeSelectedCount})` : ""}`,
            icon: Send,
            disabled: !configured,
            title: configured ? "Send a template to the selected active contacts" : WHATSAPP_NOT_CONFIGURED_HINT,
            onClick: openSend,
          },
          scheduleOn &&
            pauseIds.length > 0 && {
              label: `Pause (${pauseIds.length})`,
              icon: Pause,
              disabled: bulkPause.isPending,
              title: "Pause the selected contacts: no WhatsApp message (scheduled or manual) until resumed",
              onClick: () => bulkPause.mutate({ ids: pauseIds, paused: true }),
            },
          scheduleOn &&
            resumeIds.length > 0 && {
              label: `Resume (${resumeIds.length})`,
              icon: Play,
              disabled: bulkPause.isPending,
              title: "Make the selected paused contacts active again",
              onClick: () => bulkPause.mutate({ ids: resumeIds, paused: false }),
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
        <TableSkeleton cols={scheduleOn ? 10 : 8} />
      ) : query.error ? (
        <ErrorNote error={query.error} />
      ) : items.length === 0 && term ? (
        <NoSearchResults card term={term} onClear={() => search.setText("")}>
          {status || tag ? " with these filters." : "."}
        </NoSearchResults>
      ) : items.length === 0 ? (
        <EmptyState title={status || tag ? "No contacts match" : "No WhatsApp contacts yet"}>
          {status || tag ? "Try another status." : "Import a .csv or .xlsx file, or add a contact by hand."}
        </EmptyState>
      ) : (
        <>
          <Table
            stickyHeader={scheduleOn}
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
              "Phone",
              "Name",
              "Gender",
              "Business",
              "Status",
              ...(scheduleOn ? ["Schedule"] : []),
              "Last result",
              ...(scheduleOn ? ["Last sent"] : []),
              "Added",
              "",
            ]}
          >
            {items.map((c) => (
              <tr key={c.id} className={`${TABLE_ROW}${selectedIds.has(c.id) ? " bg-accent-soft/40" : ""}`} {...restored.row(c.id)}>
                <td className="px-4 py-2.5">
                  <input
                    type="checkbox"
                    className="align-middle"
                    aria-label={`Select ${c.phone}`}
                    checked={selectedIds.has(c.id)}
                    disabled={(c.status !== "ACTIVE" && c.status !== "PAUSED") || !!c.archivedAt}
                    title={
                      c.archivedAt ? "In Restore: restore it first" : c.status === "ACTIVE" || c.status === "PAUSED" ? undefined : "Contact is not active"
                    }
                    onChange={(e) => toggleOne(c.id, e.target.checked)}
                  />
                </td>
                <td className="whitespace-nowrap px-4 py-2.5 font-mono text-xs">{showPhone(c.phone)}</td>
                <td className="px-4 py-2.5">
                  {[c.firstName, c.lastName].filter(Boolean).join(" ") || "—"}
                  <ContactTagBadges tags={c.tags} />
                </td>
                <td className="px-4 py-2.5">
                  <GenderCell list="whatsapp" contact={c} name={[c.firstName, c.lastName].filter(Boolean).join(" ")} queryKey={["whatsapp-contacts"]} />
                </td>
                <td className="px-4 py-2.5">{c.businessName || "—"}</td>
                <td className="px-4 py-2.5">
                  <Badge tone={statusTone[c.status] ?? "neutral"}>{scheduleOn ? statusLabel(c.status) : c.status}</Badge>
                  {c.archivedAt && (
                    <span className="ml-1.5" title={`Moved to Restore ${new Date(c.archivedAt).toLocaleString()}`}>
                      <Badge tone="neutral">Restore · {archiveReasonLabel(c.archiveReason)}</Badge>
                    </span>
                  )}
                </td>
                {scheduleOn && (
                  <td className="px-4 py-2.5">
                    <ScheduleState c={c} />
                  </td>
                )}
                <td className="px-4 py-2.5">
                  <LastResult r={c.lastResult} />
                </td>
                {scheduleOn && (
                  <td className="whitespace-nowrap px-4 py-2.5 text-slate-550">
                    {c.lastSentAt ? new Date(c.lastSentAt).toLocaleDateString() : "—"}
                  </td>
                )}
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
                          title: `Delete ${c.phone}?`,
                          body: "This removes the WhatsApp contact and its send history.",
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

      <AddContactModal open={showAdd} onClose={() => setShowAdd(false)} />
      <EditContactModal contact={editContact} onClose={() => setEditContact(null)} onOptOutLifted={(id) => void restored.show([id], showList)} />
      <ImportPreview
        kind="whatsapp"
        file={previewFile}
        title="Import WhatsApp contacts"
        onClose={() => setPreviewFile(null)}
        initialColumns={pickedColumns}
        initialGenders={pickedGenders}
        confirmLabel={filterNext ? "Next: filter" : "Import"}
        pending={importMut.isPending}
        error={importMut.error}
        onConfirm={(file, columns, genders) => {
          if (!filterNext) return importMut.mutate({ file, columns, genders });
          setPickedColumns(columns);
          setPickedGenders(genders);
          setPreviewFile(null);
          setFilterFile({ file, columns });
        }}
      />
      <WhatsAppImportFilter
        file={filterFile?.file ?? null}
        columns={filterFile?.columns ?? null}
        genders={pickedGenders}
        onGenders={setPickedGenders}
        onClose={() => setFilterFile(null)}
        onChangeColumns={() => {
          setPreviewFile(filterFile?.file ?? null);
          setFilterFile(null);
        }}
        onBack={() => {
          setFilterFile(null);
          fileRef.current?.click(); // back to choosing a file; nothing was imported
        }}
      />
      <SendWhatsApp
        recipients={sendTargets}
        source="whatsapp"
        onClose={() => setSendOpen(false)}
        onSelectionConsumed={() => setSelectedIds(new Set())}
      />
    </div>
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
  const [phone, setPhone] = useState("");
  const [firstName, setFirst] = useState("");
  const [lastName, setLast] = useState("");
  const [businessName, setBusiness] = useState("");
  const mut = useMutation({
    mutationFn: () =>
      api("/api/whatsapp/contacts", {
        method: "POST",
        json: {
          phone,
          firstName: firstName || undefined,
          lastName: lastName || undefined,
          businessName: businessName || undefined,
        },
      }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["whatsapp-contacts"] });
      setPhone("");
      setFirst("");
      setLast("");
      setBusiness("");
      onClose();
    },
  });

  return (
    <Modal open={open} onClose={onClose} title="Add WhatsApp contact">
      <form
        onSubmit={(e) => {
          e.preventDefault();
          mut.mutate();
        }}
      >
        <label className="label">Phone number</label>
        <PhoneInput value={phone} onChange={setPhone} required />
        <div className="mb-3 mt-3 grid grid-cols-1 gap-3 sm:grid-cols-2">
          <div>
            <label className="label">First name</label>
            <input className="input" value={firstName} onChange={(e) => setFirst(e.target.value)} />
          </div>
          <div>
            <label className="label">Last name</label>
            <input className="input" value={lastName} onChange={(e) => setLast(e.target.value)} />
          </div>
        </div>
        <div className="mb-3">
          <label className="label">
            Business name <span className="text-slate-550">(optional)</span>
          </label>
          <input className="input" value={businessName} onChange={(e) => setBusiness(e.target.value)} />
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

function EditContactModal({ contact, ...props }: { contact: WContact | null; onClose: () => void; onOptOutLifted: (id: string) => void }) {
  return (
    <Modal open={!!contact} onClose={props.onClose} title={`Edit ${contact ? showPhone(contact.phone) : "contact"}`}>
      {contact ? <EditContactForm key={contact.id} contact={contact} {...props} /> : null}
    </Modal>
  );
}

function EditContactForm({ contact, onClose, onOptOutLifted }: { contact: WContact; onClose: () => void; onOptOutLifted: (id: string) => void }) {
  const qc = useQueryClient();
  // PAUSED only while scheduled sending is on (or when this contact already is paused).
  const STATUSES = statusesFor(useScheduleOn("whatsapp") || contact.status === "PAUSED");
  const [form, setForm] = useState({
    phone: contact.phone,
    firstName: contact.firstName ?? "",
    lastName: contact.lastName ?? "",
    businessName: contact.businessName ?? "",
    status: contact.status,
  });
  // An opted-out contact made Active again is a restore: first in the list (the API's restoredByStatus).
  const optOutLifted = form.status === "ACTIVE" && !contact.archivedAt && (contact.status === "UNSUBSCRIBED" || contact.status === "BLOCKED");
  const mut = useMutation({
    mutationFn: () =>
      api(`/api/whatsapp/contacts/${contact.id}`, {
        method: "PUT",
        json: {
          phone: form.phone,
          firstName: form.firstName || null,
          lastName: form.lastName || null,
          businessName: form.businessName || null,
          status: form.status,
        },
        notify: optOutLifted ? false : undefined,
      }),
    onSuccess: () => {
      if (optOutLifted) onOptOutLifted(contact.id);
      else void qc.invalidateQueries({ queryKey: ["whatsapp-contacts"] });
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
      <label className="label">Phone number</label>
      <PhoneInput className="mb-3" value={form.phone} onChange={(phone) => setForm({ ...form, phone })} required />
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
      <div className="mb-3">
        <label className="label">
          Business name <span className="text-slate-550">(optional)</span>
        </label>
        <input
          className="input"
          value={form.businessName}
          onChange={(e) => setForm({ ...form, businessName: e.target.value })}
        />
      </div>
      <label className="label">Status</label>
      <select
        className="input mb-3"
        value={form.status}
        onChange={(e) => setForm({ ...form, status: e.target.value })}
      >
        {STATUSES.map((s) => (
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
          // An unchanged stored number is kept as is.
          disabled={mut.isPending || (form.phone !== contact.phone && !phoneOk(form.phone))}
        >
          {mut.isPending ? "Saving…" : "Save changes"}
        </button>
      </div>
    </form>
  );
}

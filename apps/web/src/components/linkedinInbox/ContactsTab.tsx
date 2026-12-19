// LinkedIn Inbox → Contacts: import (Connections.csv, or a CSV / XLSX with a LinkedIn URL column), filters (company,
// position keyword, connection status, message status, business tag), and actions on ticked rows: Add to queue,
// business tag, connection status (accepted requests release the waiting message), replied, delete.

import { useEffect, useRef, useState } from "react";
import { keepPreviousData, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { ImportColumns, ImportGenders } from "@dispatch/shared";
import { GenderCell } from "../Gender";
import { importForm, ImportPreview, SkippedRowsList } from "../ImportPreview";
import { api } from "../../lib/api";
import {
  CONNECTION_LABEL,
  contactName,
  LINKEDIN_INBOX_API,
  MESSAGE_LABEL,
  queueResultText,
  type ConnectionStatus,
  type ImportResult,
  type InboxContact,
  type LinkedInInboxConfig,
  type Page,
  type QueueResult,
} from "../../lib/linkedinInbox";
import { fullNumber } from "../../lib/numberFormat";
import { BulkActionBar } from "../BulkActionBar";
import { useConfirm } from "../confirm";
import { FILTER_ROW, FILTER_SELECT, SEARCH_INPUT, TABLE_ROW } from "../PageHeader";
import { useToast } from "../toast";
import { Badge, EmptyState, ErrorNote, Modal, Spinner, Table, type BadgeTone } from "../ui";
import { Field } from "./parts";
import { useTemplates } from "./TemplatesTab";

const PAGE_SIZE = 50;
const CONNECTION_TONE: Record<ConnectionStatus, BadgeTone> = { connected: "ok", not_connected: "neutral", request_pending: "warn", unknown: "neutral" };
const MESSAGE_TONE: Record<string, BadgeTone> = { queued: "accent", sent: "ok", skipped: "neutral", failed: "crit", replied: "ok" };

function useDebounced<T>(value: T, ms: number): T {
  const [settled, setSettled] = useState(value);
  useEffect(() => {
    const t = window.setTimeout(() => setSettled(value), ms);
    return () => window.clearTimeout(t);
  }, [value, ms]);
  return settled;
}

interface Filters {
  search: string;
  company: string;
  position: string;
  connectionStatus: string;
  messageStatus: string;
  business: string;
}
const NO_FILTERS: Filters = { search: "", company: "", position: "", connectionStatus: "", messageStatus: "", business: "" };

export function ContactsTab({ config, importOpen, onImportClose }: { config: LinkedInInboxConfig; importOpen: boolean; onImportClose: () => void }) {
  const qc = useQueryClient();
  const toast = useToast();
  const confirm = useConfirm();
  const [filters, setFilters] = useState<Filters>(NO_FILTERS);
  const f = useDebounced(filters, 300);
  const [page, setPage] = useState(1);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [queueOpen, setQueueOpen] = useState(false);
  useEffect(() => setPage(1), [f]);

  const params = new URLSearchParams({ page: String(page), pageSize: String(PAGE_SIZE) });
  for (const [k, v] of Object.entries(f)) if (v) params.set(k, v);
  const q = useQuery({
    queryKey: ["automation", "linkedin-inbox", "contacts", params.toString()],
    queryFn: () => api<Page<InboxContact>>(`${LINKEDIN_INBOX_API}/contacts?${params}`),
    placeholderData: keepPreviousData,
  });
  const refresh = () => void qc.invalidateQueries({ queryKey: ["automation", "linkedin-inbox"] });
  const ids = [...selected];

  const bulk = useMutation({
    mutationFn: ({ path, body, notify }: { path: string; body: unknown; notify: string }) => api(`${LINKEDIN_INBOX_API}/contacts/${path}`, { method: "POST", json: body, notify }),
    onSuccess: refresh,
  });

  async function selectAllMatching() {
    const body = Object.fromEntries(Object.entries(f).filter(([, v]) => v));
    const r = await api<{ ids: string[]; cap: number }>(`${LINKEDIN_INBOX_API}/contacts/ids`, { method: "POST", json: body, notify: false });
    setSelected(new Set(r.ids));
    if (r.ids.length >= r.cap) toast.show({ tone: "info", title: `Selected the first ${fullNumber.format(r.cap)} matching contacts (the most per action).` });
  }

  const items = q.data?.items ?? [];
  const allOnPage = items.length > 0 && items.every((c) => selected.has(c.id));
  const set = (patch: Partial<Filters>) => setFilters((x) => ({ ...x, ...patch }));

  return (
    <div>
      <div className={FILTER_ROW}>
        <input className={SEARCH_INPUT} placeholder="Search name, email or profile link" value={filters.search} onChange={(e) => set({ search: e.target.value })} aria-label="Search contacts" />
        <input className={FILTER_SELECT} placeholder="Company" value={filters.company} onChange={(e) => set({ company: e.target.value })} aria-label="Company" />
        <input className={FILTER_SELECT} placeholder="Position keyword" value={filters.position} onChange={(e) => set({ position: e.target.value })} aria-label="Position keyword" />
        <select className={FILTER_SELECT} value={filters.connectionStatus} onChange={(e) => set({ connectionStatus: e.target.value })} aria-label="Connection status">
          <option value="">Any connection</option>
          {(Object.keys(CONNECTION_LABEL) as ConnectionStatus[]).map((s) => (
            <option key={s} value={s}>
              {CONNECTION_LABEL[s]}
            </option>
          ))}
        </select>
        <select className={FILTER_SELECT} value={filters.messageStatus} onChange={(e) => set({ messageStatus: e.target.value })} aria-label="Message status">
          <option value="">Any message status</option>
          <option value="none">Not messaged</option>
          {Object.entries(MESSAGE_LABEL).map(([k, v]) => (
            <option key={k} value={k}>
              {v}
            </option>
          ))}
        </select>
        <select className={FILTER_SELECT} value={filters.business} onChange={(e) => set({ business: e.target.value })} aria-label="Business contacts">
          <option value="">All contacts</option>
          <option value="true">Business contacts</option>
          <option value="false">Not tagged business</option>
        </select>
      </div>

      <BulkActionBar
        count={selected.size}
        onClear={() => setSelected(new Set())}
        actions={[
          { label: `Add to queue (${selected.size})`, onClick: () => setQueueOpen(true) },
          { label: "Tag business", onClick: () => bulk.mutate({ path: "business", body: { ids, value: true }, notify: "Tagged as business contacts" }) },
          { label: "Untag business", onClick: () => bulk.mutate({ path: "business", body: { ids, value: false }, notify: "Business tag removed" }) },
          {
            label: "Request accepted",
            title: "They accepted: mark connected; a message waiting for them is queued",
            onClick: () => bulk.mutate({ path: "connection-status", body: { ids, status: "connected" }, notify: "Marked connected" }),
          },
          { label: "Not connected", onClick: () => bulk.mutate({ path: "connection-status", body: { ids, status: "not_connected" }, notify: "Marked not connected" }) },
          { label: "Replied", title: "They replied: nothing more is sent to them", onClick: () => bulk.mutate({ path: "replied", body: { ids }, notify: "Marked replied" }) },
          {
            label: `Delete (${selected.size})`,
            tone: "danger",
            onClick: async () => {
              const ok = await confirm({ title: `Delete ${selected.size} contact${selected.size === 1 ? "" : "s"}?`, body: "Their queued items go too. The log of what was already sent stays.", confirmText: "Delete", tone: "danger" });
              if (ok) bulk.mutate({ path: "delete", body: { ids }, notify: "Contacts deleted" }, { onSuccess: () => setSelected(new Set()) });
            },
          },
        ]}
      />

      {q.error ? (
        <ErrorNote error={q.error} />
      ) : q.isLoading ? (
        <Spinner />
      ) : items.length === 0 ? (
        <EmptyState title={Object.values(f).some(Boolean) ? "No contacts match" : "No contacts yet"}>
          Import LinkedIn's Connections.csv (LinkedIn → Settings → Data privacy → Get a copy of your data → Connections) or any CSV / XLSX with a LinkedIn URL column.
        </EmptyState>
      ) : (
        <>
          <div className="mb-2 flex items-center gap-3 text-sm text-slate-550">
            <span>{fullNumber.format(q.data!.total)} contacts</span>
            <button type="button" className="font-medium text-accent-ink hover:underline" onClick={() => void selectAllMatching()}>
              Select all matching
            </button>
          </div>
          <Table
            stickyHeader
            head={[
              <input
                key="all"
                type="checkbox"
                aria-label="Select all on this page"
                checked={allOnPage}
                onChange={() =>
                  setSelected((s) => {
                    const n = new Set(s);
                    for (const c of items) allOnPage ? n.delete(c.id) : n.add(c.id);
                    return n;
                  })
                }
              />,
              "Name",
              "Gender",
              "Company · Position",
              "Connection",
              "Message",
              "Last action",
            ]}
          >
            {items.map((c) => (
              <tr key={c.id} className={TABLE_ROW}>
                <td className="px-4 py-2.5">
                  <input
                    type="checkbox"
                    aria-label={`Select ${contactName(c)}`}
                    checked={selected.has(c.id)}
                    onChange={() =>
                      setSelected((s) => {
                        const n = new Set(s);
                        n.has(c.id) ? n.delete(c.id) : n.add(c.id);
                        return n;
                      })
                    }
                  />
                </td>
                <td className="px-4 py-2.5">
                  <a href={c.profileUrl} target="_blank" rel="noopener noreferrer" className="font-medium text-ink hover:text-accent-ink hover:underline">
                    {contactName(c)}
                  </a>
                  {c.isBusiness && (
                    <span className="ml-2">
                      <Badge tone="accent">Business</Badge>
                    </span>
                  )}
                  {c.email && <div className="text-xs text-slate-550">{c.email}</div>}
                </td>
                <td className="px-4 py-2.5">
                  <GenderCell list="linkedin_inbox" contact={c} name={[c.firstName, c.lastName].filter(Boolean).join(" ")} queryKey={["automation", "linkedin-inbox", "contacts"]} />
                </td>
                <td className="px-4 py-2.5 text-slate-600">
                  <div>{c.company ?? "—"}</div>
                  <div className="text-xs text-slate-550">{c.position ?? ""}</div>
                </td>
                <td className="px-4 py-2.5">
                  <Badge tone={CONNECTION_TONE[c.connectionStatus]}>{CONNECTION_LABEL[c.connectionStatus]}</Badge>
                </td>
                <td className="px-4 py-2.5">
                  {c.messageStatus ? <Badge tone={MESSAGE_TONE[c.messageStatus]}>{MESSAGE_LABEL[c.messageStatus]}</Badge> : <span className="text-slate-550">—</span>}
                  {c.lastError && (
                    <div className="max-w-[16rem] truncate text-xs text-crit" title={c.lastError}>
                      {c.lastError}
                    </div>
                  )}
                </td>
                <td className="whitespace-nowrap px-4 py-2.5 text-xs text-slate-550">{c.lastActionAt ? new Date(c.lastActionAt).toLocaleString() : "—"}</td>
              </tr>
            ))}
          </Table>
          <Pager page={page} total={q.data!.total} onPage={setPage} />
        </>
      )}

      {queueOpen && (
        <AddToQueueModal
          ids={ids}
          max={config.queueMaxContacts}
          onClose={() => setQueueOpen(false)}
          onDone={(r) => {
            toast.success(queueResultText(r));
            setQueueOpen(false);
            setSelected(new Set());
            refresh();
          }}
        />
      )}
      {importOpen && <ImportModal onClose={onImportClose} onDone={refresh} />}
    </div>
  );
}

function Pager({ page, total, onPage }: { page: number; total: number; onPage: (p: number) => void }) {
  const pages = Math.max(1, Math.ceil(total / PAGE_SIZE));
  if (pages <= 1) return null;
  return (
    <div className="mt-3 flex items-center justify-end gap-2 text-sm">
      <button type="button" className="btn-ghost" disabled={page <= 1} onClick={() => onPage(page - 1)}>
        Previous
      </button>
      <span className="text-slate-550">
        Page {page} of {pages}
      </span>
      <button type="button" className="btn-ghost" disabled={page >= pages} onClick={() => onPage(page + 1)}>
        Next
      </button>
    </div>
  );
}

function AddToQueueModal({ ids, max, onClose, onDone }: { ids: string[]; max: number; onClose: () => void; onDone: (r: QueueResult) => void }) {
  const templates = useTemplates();
  const [templateId, setTemplateId] = useState("");
  const add = useMutation({
    mutationFn: () => api<QueueResult>(`${LINKEDIN_INBOX_API}/queue`, { method: "POST", json: { templateId, contactIds: ids }, notify: false }),
    onSuccess: onDone,
  });
  const list = templates.data?.items ?? [];
  return (
    <Modal open onClose={onClose} title={`Add ${ids.length} contact${ids.length === 1 ? "" : "s"} to the queue`}>
      <p className="mb-4 text-sm text-slate-600">
        Connected people get the message with its images / video. Everyone else gets a connection request with the short note; their message is queued once they
        accept. Nobody gets the same template twice.
      </p>
      {ids.length > max && <p className="mb-3 text-sm text-crit">At most {max} contacts per action: only the first {max} are added.</p>}
      <Field label="Template" htmlFor="li-queue-template">
        <select id="li-queue-template" className="input" value={templateId} onChange={(e) => setTemplateId(e.target.value)}>
          <option value="">{templates.isLoading ? "Loading…" : list.length ? "Choose a template" : "Create a template first"}</option>
          {list.map((t) => (
            <option key={t.id} value={t.id}>
              {t.name}
              {t.media.length ? ` (${t.media.length} file${t.media.length === 1 ? "" : "s"})` : ""}
            </option>
          ))}
        </select>
      </Field>
      {add.error && (
        <div className="mt-3">
          <ErrorNote error={add.error} />
        </div>
      )}
      <div className="mt-5 flex justify-end gap-2">
        <button type="button" className="btn-ghost" onClick={onClose}>
          Cancel
        </button>
        <button type="button" className="btn-primary" disabled={!templateId || add.isPending} onClick={() => add.mutate()}>
          {add.isPending ? "Adding…" : "Add to queue"}
        </button>
      </div>
    </Modal>
  );
}

function ImportModal({ onClose, onDone }: { onClose: () => void; onDone: () => void }) {
  const [file, setFile] = useState<File | null>(null);
  const run = useMutation({
    mutationFn: (v: { file: File; columns: ImportColumns; genders: ImportGenders }) =>
      api<ImportResult>(`${LINKEDIN_INBOX_API}/contacts/import`, { method: "POST", body: importForm(v.file, v.columns, v.genders), notify: false }),
    onSuccess: onDone,
  });
  const r = run.data;
  const n = (v: number) => fullNumber.format(v);
  // Step 2: the preview (columns, names, skipped rows). Nothing is saved before "Import".
  if (file && !r) {
    return (
      <ImportPreview
        kind="linkedin_inbox"
        file={file}
        title="Import LinkedIn contacts"
        onClose={onClose}
        pending={run.isPending}
        error={run.error}
        onConfirm={(f, columns, genders) => run.mutate({ file: f, columns, genders })}
      />
    );
  }
  return (
    <Modal open onClose={onClose} title="Import LinkedIn contacts">
      {!r ? (
        <>
          <p className="mb-3 text-sm text-slate-600">
            LinkedIn's <strong>Connections.csv</strong> (everyone in it imports as connected), or any .csv / .xlsx with a LinkedIn profile URL column (“URL”, “LinkedIn URL”,
            “Profile URL”). Other columns read: First Name and Last Name (or Name), Email Address, Company, Position / Title, Connection status. Duplicates are merged by
            profile link; statuses never go backwards. You see a preview before anything is saved.
          </p>
          <input type="file" accept=".csv,.xlsx" aria-label="Contacts file" className="block w-full text-sm" onChange={(e) => setFile(e.target.files?.[0] ?? null)} />
          <div className="mt-5 flex justify-end gap-2">
            <button type="button" className="btn-ghost" onClick={onClose}>
              Cancel
            </button>
          </div>
        </>
      ) : (
        <>
          <dl className="grid grid-cols-2 gap-x-6 gap-y-2 text-sm" data-testid="li-import-summary">
            <dt className="text-slate-550">File type</dt>
            <dd className="text-ink">{r.source === "connections" ? "LinkedIn Connections.csv" : r.source.toUpperCase()}</dd>
            <dt className="text-slate-550">Rows read</dt>
            <dd className="tabular-nums text-ink">{n(r.totalRows)}</dd>
            <dt className="text-slate-550">New contacts</dt>
            <dd className="tabular-nums text-ink">{n(r.created)}</dd>
            <dt className="text-slate-550">Updated</dt>
            <dd className="tabular-nums text-ink">
              {n(r.updated)}
              {r.nowConnected ? ` (${n(r.nowConnected)} now connected)` : ""}
            </dd>
            <dt className="text-slate-550">Already there, unchanged</dt>
            <dd className="tabular-nums text-ink">{n(r.unchanged)}</dd>
            <dt className="text-slate-550">Duplicates in the file</dt>
            <dd className="tabular-nums text-ink">{n(r.duplicatesInFile)}</dd>
            <dt className="text-slate-550">No usable LinkedIn link</dt>
            <dd className="tabular-nums text-ink">{n(r.invalidUrl)}</dd>
            {r.skippedOverLimit > 0 && (
              <>
                <dt className="text-slate-550">Not read (over 5,000 rows)</dt>
                <dd className="tabular-nums text-crit">{n(r.skippedOverLimit)}</dd>
              </>
            )}
          </dl>
          <SkippedRowsList rows={r.skippedRows} total={r.invalidUrl + r.duplicatesInFile} />
          <div className="mt-5 flex justify-end">
            <button type="button" className="btn-primary" onClick={onClose}>
              Done
            </button>
          </div>
        </>
      )}
    </Modal>
  );
}

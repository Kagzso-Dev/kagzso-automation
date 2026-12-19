import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import type { ImportColumns, ImportGenders } from "@dispatch/shared";
import { GenderCell } from "../Gender";
import { importForm, ImportPreview } from "../ImportPreview";
import { api } from "../../lib/api";
import {
  LINKEDIN_ASSISTANT_API,
  STATUS_LABEL,
  type AddResult,
  type AssistantAction,
  type AssistantConfig,
  type AssistantContact,
  type AssistantTemplate,
  type ContactStatus,
} from "../../lib/linkedinAssistant";
import { useConfirm } from "../confirm";
import { useToast } from "../toast";
import { Badge, EmptyState, ErrorNote, Modal, Spinner, Table, type BadgeTone } from "../ui";
import { ActionButtons, CopyButton, DraftText, Field, missingReason, OpenProfile } from "./parts";

// Contacts: the outreach list (its own table; people are COPIED in from a CSV / XLSX / Connections.csv, from LinkedIn
// Inbox, or added by hand), with status, notes and template; each row opens a card with the drafts, the WhatsApp link
// and the buttons. Below: the do-not-contact list.

const KEY = ["automation", "linkedin-assistant"];
const TONE: Record<ContactStatus, BadgeTone> = { new: "neutral", sent: "accent", accepted: "accent", replied: "ok", whatsapp: "ok", not_interested: "crit", no_response: "neutral" };
/** Mirrors the server's rules (domain/linkedinAssistant/rules.ts ACTIONS); the server checks again. */
const FROM: Record<AssistantAction, ContactStatus[]> = {
  sent: ["new"],
  accepted: ["sent"],
  replied: ["sent", "accepted"],
  whatsapp: ["sent", "accepted", "replied"],
  not_interested: ["new", "sent", "accepted", "replied"],
  skip: ["new"],
  follow_up: ["accepted"],
  no_response: ["sent", "accepted"],
};
const resultLines = (r: AddResult & { invalidUrl?: number }) =>
  [
    r.alreadyListed ? `${r.alreadyListed} already on the list` : "",
    r.doNotContact ? `${r.doNotContact} on the do-not-contact list, not added` : "",
    r.invalidUrl ? `${r.invalidUrl} without a valid LinkedIn profile link` : "",
  ].filter(Boolean);

export function ContactsTab({ config }: { config: AssistantConfig }) {
  const [status, setStatus] = useState<"" | ContactStatus>("");
  const [search, setSearch] = useState("");
  const [page, setPage] = useState(1);
  const [open, setOpen] = useState<AssistantContact | null>(null);
  const [adding, setAdding] = useState<null | "manual" | "import" | "inbox">(null);
  const pageSize = 25;
  const templates = useQuery({ queryKey: [...KEY, "templates"], queryFn: () => api<{ items: AssistantTemplate[] }>(`${LINKEDIN_ASSISTANT_API}/templates`) });
  const q = useQuery({
    queryKey: [...KEY, "contacts", status, search, page],
    queryFn: () => api<{ total: number; items: AssistantContact[] }>(`${LINKEDIN_ASSISTANT_API}/contacts?${new URLSearchParams({ status, search, page: String(page), pageSize: String(pageSize) })}`),
  });
  const tpl = templates.data?.items ?? [];
  const current = open ? q.data?.items.find((c) => c.id === open.id) ?? open : null;

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-end gap-3">
        <Field label="Status" htmlFor="la-status">
          <select id="la-status" className="input" value={status} onChange={(e) => { setStatus(e.target.value as ContactStatus | ""); setPage(1); }}>
            <option value="">All</option>
            {config.statuses.map((s) => (
              <option key={s.key} value={s.key}>
                {s.label}
              </option>
            ))}
          </select>
        </Field>
        <Field label="Search" htmlFor="la-search">
          <input id="la-search" className="input" value={search} placeholder="Name, company, role" onChange={(e) => { setSearch(e.target.value); setPage(1); }} />
        </Field>
        <div className="ml-auto flex flex-wrap gap-2">
          <button type="button" className="btn-ghost" onClick={() => setAdding("manual")}>Add one</button>
          <button type="button" className="btn-ghost" onClick={() => setAdding("import")}>Import CSV / XLSX</button>
          <button type="button" className="btn-ghost" onClick={() => setAdding("inbox")}>Add from LinkedIn Inbox</button>
        </div>
      </div>

      {q.isLoading ? (
        <Spinner />
      ) : q.error ? (
        <ErrorNote error={q.error} />
      ) : !q.data!.items.length ? (
        <EmptyState title="No contacts">Import a CSV (or Connections.csv), copy people from LinkedIn Inbox, or add one by hand.</EmptyState>
      ) : (
        <>
          <Table head={["Name", "Gender", "Role · Company", "Status", "Template", "Note", ""]}>
            {q.data!.items.map((c) => (
              <tr key={c.id} className="border-b border-line/60">
                <td className="px-4 py-2 font-medium text-ink">{c.name}</td>
                <td className="px-4 py-2">
                  <GenderCell list="linkedin_assistant" contact={c} name={[c.firstName, c.lastName].filter(Boolean).join(" ")} queryKey={KEY} />
                </td>
                <td className="px-4 py-2 text-slate-600">{[c.role, c.company].filter(Boolean).join(" · ") || "—"}</td>
                <td className="px-4 py-2">
                  <Badge tone={TONE[c.status]}>{STATUS_LABEL[c.status]}</Badge>
                  {c.followUps ? <span className="ml-1 text-xs text-slate-550">+{c.followUps} follow-up{c.followUps > 1 ? "s" : ""}</span> : null}
                </td>
                <td className="px-4 py-2 text-slate-600">{c.draft.template?.name ?? <span className="text-crit">none</span>}</td>
                <td className="px-4 py-2 text-xs">
                  {!c.draft.note ? "—" : c.draft.note.missing.length ? <span className="text-crit">Missing {c.draft.note.missing.join(", ")}</span> : c.draft.note.tooLong ? <span className="text-crit">Too long</span> : <span className="text-slate-550">Ready</span>}
                </td>
                <td className="px-4 py-2 text-right">
                  <button type="button" className="btn-ghost" onClick={() => setOpen(c)}>Open</button>
                </td>
              </tr>
            ))}
          </Table>
          <div className="flex items-center justify-between text-xs text-slate-550">
            <span>{q.data!.total} contacts</span>
            <span className="flex gap-2">
              <button type="button" className="btn-ghost" disabled={page <= 1} onClick={() => setPage((p) => p - 1)}>Previous</button>
              <button type="button" className="btn-ghost" disabled={page * pageSize >= q.data!.total} onClick={() => setPage((p) => p + 1)}>Next</button>
            </span>
          </div>
        </>
      )}

      <DoNotContact />
      <ContactCard contact={current} config={config} templates={tpl} onClose={() => setOpen(null)} />
      <AddManual open={adding === "manual"} onClose={() => setAdding(null)} templates={tpl} />
      <ImportFile open={adding === "import"} onClose={() => setAdding(null)} templates={tpl} />
      <FromInbox open={adding === "inbox"} onClose={() => setAdding(null)} templates={tpl} />
    </div>
  );
}

function TemplateSelect({ id, value, onChange, templates }: { id: string; value: string; onChange: (v: string) => void; templates: AssistantTemplate[] }) {
  return (
    <select id={id} className="input" value={value} onChange={(e) => onChange(e.target.value)}>
      <option value="">— none —</option>
      {templates.map((t) => (
        <option key={t.id} value={t.id}>
          {t.name}
        </option>
      ))}
    </select>
  );
}

function ContactCard({ contact: c, config, templates, onClose }: { contact: AssistantContact | null; config: AssistantConfig; templates: AssistantTemplate[]; onClose: () => void }) {
  const qc = useQueryClient();
  const toast = useToast();
  const [edit, setEdit] = useState<Record<string, string> | null>(null);
  const save = useMutation({
    mutationFn: (body: Record<string, string | null>) => api(`${LINKEDIN_ASSISTANT_API}/contacts/${c!.id}`, { method: "PATCH", json: body, notify: "Saved" }),
    onSuccess: () => {
      setEdit(null);
      void qc.invalidateQueries({ queryKey: KEY });
    },
    onError: (err) => toast.fromError(err),
  });
  const reopen = useMutation({
    mutationFn: () => api(`${LINKEDIN_ASSISTANT_API}/contacts/${c!.id}/reopen`, { method: "POST", notify: "Back to New" }),
    onSettled: () => void qc.invalidateQueries({ queryKey: KEY }),
    onError: (err) => toast.fromError(err),
  });
  if (!c) return <Modal open={false} onClose={onClose} title="">{null}</Modal>;
  const actions = config.actions.filter((a) => FROM[a.key].includes(c.status) && (a.key !== "follow_up" || c.followUps < config.followUps.max));
  const fields = ["firstName", "lastName", "company", "role", "notes"] as const;
  const LABEL = { firstName: "First name", lastName: "Last name", company: "Company", role: "Role", notes: "Notes" };
  return (
    <Modal open onClose={() => { setEdit(null); onClose(); }} title={c.name} wide>
      <p className="text-sm text-slate-600">
        {[c.role, c.company].filter(Boolean).join(" · ") || "—"} · <Badge tone={TONE[c.status]}>{STATUS_LABEL[c.status]}</Badge>
      </p>
      {edit ? (
        <form
          className="mt-4 grid gap-3 sm:grid-cols-2"
          onSubmit={(e) => {
            e.preventDefault();
            save.mutate({ ...Object.fromEntries(fields.map((f) => [f, edit[f]?.trim() ? edit[f] : null])), templateId: edit.templateId || null });
          }}
        >
          {fields.map((f) => (
            <Field key={f} label={LABEL[f]} htmlFor={`la-edit-${f}`}>
              <input id={`la-edit-${f}`} className="input" value={edit[f] ?? ""} maxLength={f === "notes" ? config.limits.notesMax : 255} onChange={(e) => setEdit({ ...edit, [f]: e.target.value })} />
            </Field>
          ))}
          <Field label="Template" htmlFor="la-edit-template">
            <TemplateSelect id="la-edit-template" value={edit.templateId ?? ""} onChange={(v) => setEdit({ ...edit, templateId: v })} templates={templates} />
          </Field>
          <div className="flex gap-2 sm:col-span-2">
            <button type="submit" className="btn-primary" disabled={save.isPending}>Save</button>
            <button type="button" className="btn-ghost" onClick={() => setEdit(null)}>Cancel</button>
          </div>
        </form>
      ) : (
        <div className="mt-4 space-y-3">
          {c.notes ? <p className="text-xs text-slate-550">Notes: {c.notes}</p> : null}
          {c.draft.note ? (
            <DraftText title={`Connection note (${c.draft.template?.name})`} text={c.draft.note.text} missing={c.draft.note.missing} length={c.draft.note.length} max={config.limits.noteMax} warnAt={config.limits.noteWarn} />
          ) : (
            <p className="text-xs text-crit">No template yet: press Edit and pick one.</p>
          )}
          {c.draft.followUp && c.status === "accepted" ? <DraftText title={`Follow-up ${c.draft.followUp.number}`} text={c.draft.followUp.text} missing={c.draft.followUp.missing} /> : null}
          <div className="flex flex-wrap gap-2">
            <OpenProfile url={c.profileUrl} />
            {c.draft.note && c.status === "new" ? (
              <CopyButton text={c.draft.note.text} label="Copy note" done="Note copied" blockedBy={c.draft.note.tooLong ? "Too long" : missingReason(c.draft.note.missing)} />
            ) : null}
            {["sent", "accepted", "replied"].includes(c.status) ? (
              <CopyButton text={c.draft.whatsapp.link} label="Copy WhatsApp link" done="WhatsApp link copied — paste it in your LinkedIn message" blockedBy={missingReason(c.draft.whatsapp.missing)} />
            ) : null}
            <button type="button" className="btn-ghost" onClick={() => setEdit({ firstName: c.firstName ?? "", lastName: c.lastName ?? "", company: c.company ?? "", role: c.role ?? "", notes: c.notes ?? "", templateId: c.templateId ?? "" })}>
              Edit
            </button>
            {c.status === "not_interested" || c.status === "no_response" ? (
              <button type="button" className="btn-ghost" disabled={reopen.isPending} onClick={() => reopen.mutate()} title="Not interested: take them off the do-not-contact list first">
                Reopen
              </button>
            ) : null}
          </div>
          {["sent", "accepted", "replied"].includes(c.status) ? (
            <p className="text-xs text-slate-550">
              “Copy WhatsApp link” copies a wa.me link with a prefilled message. Paste it into your LinkedIn message yourself; when they move to WhatsApp, press “Moved to WhatsApp”.
            </p>
          ) : null}
          {actions.length ? <ActionButtons contact={c} actions={actions} /> : null}
        </div>
      )}
    </Modal>
  );
}

function AddManual({ open, onClose, templates }: { open: boolean; onClose: () => void; templates: AssistantTemplate[] }) {
  const qc = useQueryClient();
  const toast = useToast();
  const empty = { profileUrl: "", firstName: "", lastName: "", company: "", role: "", notes: "", templateId: "" };
  const [f, setF] = useState(empty);
  const add = useMutation({
    mutationFn: () => api<AddResult>(`${LINKEDIN_ASSISTANT_API}/contacts`, { method: "POST", json: { ...f, templateId: f.templateId || null }, notify: false }),
    onSuccess: (r) => {
      if (r.added) toast.success("Added");
      else toast.error("Not added", resultLines(r));
      setF(empty);
      onClose();
      void qc.invalidateQueries({ queryKey: KEY });
    },
    onError: (err) => toast.fromError(err),
  });
  const set = (k: keyof typeof empty) => (e: { target: { value: string } }) => setF({ ...f, [k]: e.target.value });
  return (
    <Modal open={open} onClose={onClose} title="Add a contact">
      <form className="grid gap-3" onSubmit={(e) => { e.preventDefault(); add.mutate(); }}>
        <Field label="LinkedIn profile link" htmlFor="la-add-url">
          <input id="la-add-url" className="input" required value={f.profileUrl} onChange={set("profileUrl")} placeholder="https://www.linkedin.com/in/…" />
        </Field>
        <div className="grid gap-3 sm:grid-cols-2">
          <Field label="First name" htmlFor="la-add-first"><input id="la-add-first" className="input" value={f.firstName} onChange={set("firstName")} /></Field>
          <Field label="Last name" htmlFor="la-add-last"><input id="la-add-last" className="input" value={f.lastName} onChange={set("lastName")} /></Field>
          <Field label="Company" htmlFor="la-add-company"><input id="la-add-company" className="input" value={f.company} onChange={set("company")} /></Field>
          <Field label="Role" htmlFor="la-add-role"><input id="la-add-role" className="input" value={f.role} onChange={set("role")} /></Field>
        </div>
        <Field label="Notes" htmlFor="la-add-notes"><input id="la-add-notes" className="input" value={f.notes} onChange={set("notes")} /></Field>
        <Field label="Template" htmlFor="la-add-template"><TemplateSelect id="la-add-template" value={f.templateId} onChange={(v) => setF({ ...f, templateId: v })} templates={templates} /></Field>
        <div className="flex gap-2">
          <button type="submit" className="btn-primary" disabled={add.isPending}>Add</button>
          <button type="button" className="btn-ghost" onClick={onClose}>Cancel</button>
        </div>
      </form>
    </Modal>
  );
}

function ImportFile({ open, onClose, templates }: { open: boolean; onClose: () => void; templates: AssistantTemplate[] }) {
  const qc = useQueryClient();
  const toast = useToast();
  const [file, setFile] = useState<File | null>(null);
  const [templateId, setTemplateId] = useState("");
  const run = useMutation({
    mutationFn: ({ columns, genders }: { columns: ImportColumns; genders: ImportGenders }) => {
      const fd = importForm(file!, columns, genders);
      if (templateId) fd.append("templateId", templateId);
      return api<AddResult & { totalRows: number }>(`${LINKEDIN_ASSISTANT_API}/contacts/import`, { method: "POST", body: fd, notify: false });
    },
    onSuccess: (r) => {
      toast.success(`${r.added} added from ${r.totalRows} rows`, resultLines(r));
      setFile(null);
      onClose();
      void qc.invalidateQueries({ queryKey: KEY });
    },
    onError: (err) => toast.fromError(err),
  });
  return (
    <>
      <Modal open={open && !file} onClose={onClose} title="Import contacts">
        <div className="grid gap-3">
          <p className="text-sm text-slate-600">
            LinkedIn's Connections.csv, or any CSV / XLSX with a LinkedIn profile URL column (name, company and position are read when present). People on the
            do-not-contact list are skipped. You see a preview before anything is saved.
          </p>
          <Field label="File" htmlFor="la-import-file">
            <input id="la-import-file" type="file" accept=".csv,.xlsx" onChange={(e) => setFile(e.target.files?.[0] ?? null)} />
          </Field>
          <div className="flex gap-2">
            <button type="button" className="btn-ghost" onClick={onClose}>Cancel</button>
          </div>
        </div>
      </Modal>
      <ImportPreview
        kind="linkedin_assistant"
        file={open ? file : null}
        title="Import contacts"
        onClose={() => {
          setFile(null);
          onClose();
        }}
        pending={run.isPending}
        onConfirm={(_file, columns, genders) => run.mutate({ columns, genders })}
      >
        <Field label="Template for these people" htmlFor="la-import-template">
          <TemplateSelect id="la-import-template" value={templateId} onChange={setTemplateId} templates={templates} />
        </Field>
      </ImportPreview>
    </>
  );
}

type InboxRow = { id: string; profileUrl: string; firstName: string | null; lastName: string | null; company: string | null; role: string | null; listed: boolean; doNotContact: boolean };

function FromInbox({ open, onClose, templates }: { open: boolean; onClose: () => void; templates: AssistantTemplate[] }) {
  const qc = useQueryClient();
  const toast = useToast();
  const [search, setSearch] = useState("");
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [templateId, setTemplateId] = useState("");
  const q = useQuery({
    queryKey: [...KEY, "inbox-contacts", search],
    queryFn: () => api<{ total: number; items: InboxRow[] }>(`${LINKEDIN_ASSISTANT_API}/inbox-contacts?${new URLSearchParams({ search, pageSize: "100" })}`),
    enabled: open,
  });
  const add = useMutation({
    mutationFn: () => api<AddResult>(`${LINKEDIN_ASSISTANT_API}/contacts/from-inbox`, { method: "POST", json: { ids: [...picked], templateId: templateId || null }, notify: false }),
    onSuccess: (r) => {
      toast.success(`${r.added} added`, resultLines(r));
      setPicked(new Set());
      onClose();
      void qc.invalidateQueries({ queryKey: KEY });
    },
    onError: (err) => toast.fromError(err),
  });
  const toggle = (id: string) => setPicked((s) => { const n = new Set(s); if (n.has(id)) n.delete(id); else n.add(id); return n; });
  return (
    <Modal open={open} onClose={onClose} title="Add from LinkedIn Inbox" wide>
      <div className="grid gap-3">
        <p className="text-sm text-slate-600">Copies people from LinkedIn Inbox's contacts into this list. LinkedIn Inbox itself is not changed.</p>
        <Field label="Search" htmlFor="la-inbox-search">
          <input id="la-inbox-search" className="input" value={search} onChange={(e) => setSearch(e.target.value)} />
        </Field>
        {q.error ? <ErrorNote error={q.error} /> : !q.data ? <Spinner /> : !q.data.items.length ? <p className="text-sm text-slate-550">No LinkedIn Inbox contacts.</p> : (
          <ul className="scroll-thin max-h-72 divide-y divide-line/60 overflow-y-auto rounded-lg border border-line/70">
            {q.data!.items.map((r) => {
              const blocked = r.listed || r.doNotContact;
              return (
                <li key={r.id} className="flex items-center gap-2 px-3 py-2 text-sm">
                  <input type="checkbox" aria-label={`Pick ${[r.firstName, r.lastName].filter(Boolean).join(" ") || r.profileUrl}`} disabled={blocked} checked={picked.has(r.id)} onChange={() => toggle(r.id)} />
                  <span className="font-medium text-ink">{[r.firstName, r.lastName].filter(Boolean).join(" ") || r.profileUrl}</span>
                  <span className="text-slate-550">{[r.role, r.company].filter(Boolean).join(" · ")}</span>
                  {r.listed ? <Badge>On the list</Badge> : r.doNotContact ? <Badge tone="crit">Do not contact</Badge> : null}
                </li>
              );
            })}
          </ul>
        )}
        <Field label="Template for these people" htmlFor="la-inbox-template">
          <TemplateSelect id="la-inbox-template" value={templateId} onChange={setTemplateId} templates={templates} />
        </Field>
        <div className="flex gap-2">
          <button type="button" className="btn-primary" disabled={!picked.size || add.isPending} onClick={() => add.mutate()}>Add {picked.size || ""}</button>
          <button type="button" className="btn-ghost" onClick={onClose}>Cancel</button>
        </div>
      </div>
    </Modal>
  );
}

type DncRow = { id: string; profileUrl: string; name: string | null; reason: string; addedByEmail: string; createdAt: string };

function DoNotContact() {
  const qc = useQueryClient();
  const confirm = useConfirm();
  const toast = useToast();
  const q = useQuery({ queryKey: [...KEY, "dnc"], queryFn: () => api<{ total: number; items: DncRow[] }>(`${LINKEDIN_ASSISTANT_API}/do-not-contact?pageSize=100`) });
  const remove = useMutation({
    mutationFn: (id: string) => api(`${LINKEDIN_ASSISTANT_API}/do-not-contact/${id}`, { method: "DELETE", notify: "Taken off the list" }),
    onSettled: () => void qc.invalidateQueries({ queryKey: KEY }),
    onError: (err) => toast.fromError(err),
  });
  if (q.isLoading || q.error || !q.data?.items.length) return null;
  return (
    <section aria-label="Do not contact" className="rounded-xl border border-line/70 bg-surface p-4 shadow-card">
      <h3 className="text-sm font-semibold text-ink">Do not contact ({q.data.total})</h3>
      <p className="text-xs text-slate-550">Never put in the daily to-do again, and skipped by every import.</p>
      <ul className="mt-2 divide-y divide-line/60 text-sm">
        {q.data.items.map((d) => (
          <li key={d.id} className="flex items-center justify-between gap-2 py-1.5">
            <span>
              <span className="font-medium text-ink">{d.name ?? d.profileUrl}</span> <span className="text-xs text-slate-550">· {d.reason} · {new Date(d.createdAt).toLocaleDateString()}</span>
            </span>
            <button
              type="button"
              className="btn-ghost"
              onClick={async () => {
                if (await confirm({ title: `Take ${d.name ?? "them"} off the do-not-contact list?`, body: "They can then be reopened and contacted again. This is logged.", confirmText: "Take off" })) remove.mutate(d.id);
              }}
            >
              Take off
            </button>
          </li>
        ))}
      </ul>
    </section>
  );
}

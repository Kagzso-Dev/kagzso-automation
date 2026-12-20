// WhatsApp follow-ups → Templates (Call follow-ups Phase A, migration 0055). Admins edit, editors look.
//   Industries   the ONE list of interest fields ("Interested: Restaurant"), each with its keywords. Expandable tree:
//                Industry → Clients (with their AI agents) → Listings, with counts and add / edit / delete.
//   Template copies  company or industry copies of an approved WhatsApp template, for this page's language: the Meta
//                name, language, placeholders, header type and approval (when copied, and the latest re-check), plus
//                the industry / client / listing and the placeholder mapping. A copy never changes the WhatsApp
//                template it came from, and its message text can't be edited here.

import { useState, type ReactNode } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { api } from "../../lib/api";
import {
  APPROVAL_LABEL,
  CALL_FOLLOWUPS_API,
  CALL_FOLLOWUPS_KEY,
  sourcesForScope,
  splitList,
  useCatalog,
  useSourceTemplates,
  useTemplateCopies,
  type Catalog,
  type Client,
  type CopyKind,
  type Industry,
  type Listing,
  type PlaceholderSource,
  type TemplateCopy,
} from "../../lib/callFollowups";
import { INTERESTED_LEADS_KEY } from "../../lib/interestedLeads";
import { useConfirm } from "../confirm";
import { DefaultMessageSection } from "../followups/DefaultMessage";
import { useToast } from "../toast";
import { Badge, EmptyState, ErrorNote, Modal, Spinner, Table } from "../ui";
import { ListSearch, NoSearchResults, useListSearch } from "../ListSearch";
import { matchesListSearch } from "@dispatch/shared";

type Editing =
  | { kind: "industry"; industry: Industry | null }
  | { kind: "client"; industry: Industry; client: Client | null }
  | { kind: "listing"; client: Client; listing: Listing | null }
  | { kind: "copy"; copy: TemplateCopy | null };

/** One save / delete call; refreshes the catalogue, the copies and Interested leads' settings (the industry list). */
function useCatalogWrite() {
  const qc = useQueryClient();
  const toast = useToast();
  return useMutation({
    mutationFn: (v: { path: string; method: "POST" | "PATCH" | "DELETE"; json?: unknown; done: string }) =>
      api(`${CALL_FOLLOWUPS_API}${v.path}`, { method: v.method, ...(v.json === undefined ? {} : { json: v.json }), notify: false }).then(() => v.done),
    onSuccess: (done) => toast.success(done),
    onSettled: () => {
      void qc.invalidateQueries({ queryKey: CALL_FOLLOWUPS_KEY });
      void qc.invalidateQueries({ queryKey: INTERESTED_LEADS_KEY });
    },
  });
}

export function TemplatesTab({ language, languageName, canEdit }: { language: string; languageName: string; canEdit: boolean }) {
  const catalog = useCatalog();
  const copies = useTemplateCopies(language);
  const [editing, setEditing] = useState<Editing | null>(null);
  const write = useCatalogWrite();
  const confirm = useConfirm();
  const toast = useToast();
  const remove = async (title: string, body: string, path: string, done: string) => {
    if (!(await confirm({ title, body, confirmText: "Delete", tone: "danger" }))) return;
    write.mutate({ path, method: "DELETE", done }, { onError: (err) => toast.fromError(err) });
  };
  if (catalog.isLoading) return <Spinner />;
  if (catalog.error) return <ErrorNote error={catalog.error} />;
  const c = catalog.data!;
  const close = () => setEditing(null);
  return (
    <div className="space-y-8">
      <section aria-labelledby="cf-industries" className="space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h2 id="cf-industries" className="text-base font-semibold text-ink">
              Industries
            </h2>
            <p className="text-sm text-slate-600">
              The interest fields: a lead is tagged “Interested: &lt;industry&gt;”. Under each industry: its clients (and their AI agents) and their listings.
            </p>
          </div>
          {canEdit ? (
            <button type="button" className="btn-primary" onClick={() => setEditing({ kind: "industry", industry: null })}>
              Add industry
            </button>
          ) : null}
        </div>
        {!c.industries.length ? (
          <EmptyState title="No industries yet">{canEdit ? "Add the industries your AI calls sell to (Restaurant, Real estate, …)." : "An admin adds them."}</EmptyState>
        ) : (
          <ul className="space-y-2" data-testid="cf-tree">
            {c.industries.map((ind) => (
              <IndustryNode
                key={ind.id}
                industry={ind}
                canEdit={canEdit}
                onEdit={setEditing}
                onDelete={remove}
              />
            ))}
          </ul>
        )}
      </section>

      <DefaultMessageSection channel="whatsapp" language={language} canEdit={canEdit} />

      <CopiesSection
        language={language}
        languageName={languageName}
        catalog={c}
        canEdit={canEdit}
        copies={copies.data?.items ?? []}
        loading={copies.isLoading}
        error={copies.error}
        onEdit={(copy) => setEditing({ kind: "copy", copy })}
        onDelete={remove}
      />

      {editing?.kind === "industry" ? <IndustryModal industry={editing.industry} onClose={close} /> : null}
      {editing?.kind === "client" ? <ClientModal industry={editing.industry} client={editing.client} agents={c.agents} onClose={close} /> : null}
      {editing?.kind === "listing" ? <ListingModal client={editing.client} listing={editing.listing} onClose={close} /> : null}
      {editing?.kind === "copy" ? (
        <CopyModal copy={editing.copy} language={language} catalog={c} sources={copies.data?.sources ?? []} onClose={close} />
      ) : null}
    </div>
  );
}

/* ================================================================== Full auto's switch per industry (Phase D, 0061) */

function AutoSendSwitch({ industry }: { industry: Industry }) {
  const write = useCatalogWrite();
  const confirm = useConfirm();
  const on = industry.autoSend === true;
  return (
    <label className="inline-flex items-center gap-2 text-xs text-ink" data-testid="cf-auto-send">
      <input
        type="checkbox"
        checked={on}
        disabled={write.isPending}
        onChange={async (e) => {
          const next = e.target.checked;
          if (
            next &&
            !(await confirm({
              title: `Let Full auto send ${industry.name} leads?`,
              body: "When Interested leads is in Full auto, qualified leads of this industry are sent WITHOUT a person's click (only the allowlist while test mode is on). Every other rule still applies.",
              confirmText: "Turn auto-send on",
            }))
          )
            return;
          write.mutate({ path: `/industries/${industry.id}`, method: "PATCH", json: { autoSend: next }, done: `${industry.name}: auto-send ${next ? "on" : "off"}` });
        }}
      />
      Auto-send: Full auto may send this industry's leads (off by default)
    </label>
  );
}

/* ================================================================== the tree */

type Remove = (title: string, body: string, path: string, done: string) => void;
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

function IndustryNode({ industry, canEdit, onEdit, onDelete }: { industry: Industry; canEdit: boolean; onEdit: (e: Editing) => void; onDelete: Remove }) {
  const n = industry.counts;
  return (
    <li className="rounded-lg border border-line/70 bg-surface">
      <details>
        <summary className="flex cursor-pointer flex-wrap items-center gap-2 px-4 py-2">
          <span className="font-medium text-ink">{industry.name}</span>
          <span className="text-xs text-slate-550" data-testid="cf-industry-counts">
            {plural(n.clients, "client")} · {plural(n.listings, "listing")} · {plural(n.templates, "template")}
          </span>
          {industry.autoSend ? <span className="rounded bg-accent-soft px-2 py-0.5 text-xs font-semibold text-accent-ink">Auto-send on</span> : null}
          {canEdit ? (
            <span className="ml-auto flex gap-1">
              <button type="button" className="btn-ghost" onClick={(e) => (e.preventDefault(), onEdit({ kind: "client", industry, client: null }))}>
                Add client
              </button>
              <button type="button" className="btn-ghost" onClick={(e) => (e.preventDefault(), onEdit({ kind: "industry", industry }))}>
                Edit
              </button>
              <button
                type="button"
                className="btn-ghost text-crit"
                onClick={(e) => {
                  e.preventDefault();
                  onDelete(
                    `Delete the industry ${industry.name}?`,
                    `Its ${plural(n.clients, "client")} and ${plural(n.listings, "listing")} are deleted too. Existing leads and their “Interested: ${industry.name}” tags stay as they are.`,
                    `/industries/${industry.id}`,
                    `${industry.name} deleted`,
                  );
                }}
              >
                Delete
              </button>
            </span>
          ) : null}
        </summary>
        <div className="space-y-2 border-t border-line/60 px-4 py-3">
          <p className="text-xs text-slate-600">
            Keywords: {industry.keywords.length ? industry.keywords.join(", ") : <span className="text-slate-550">none yet</span>}
          </p>
          {industry.autoSend !== undefined && canEdit ? <AutoSendSwitch industry={industry} /> : null}
          {!industry.clients.length ? <p className="text-xs text-slate-550">No clients yet.</p> : null}
          <ul className="space-y-2">
            {industry.clients.map((cl) => (
              <ClientNode key={cl.id} industry={industry} client={cl} canEdit={canEdit} onEdit={onEdit} onDelete={onDelete} />
            ))}
          </ul>
        </div>
      </details>
    </li>
  );
}

function ClientNode({ industry, client, canEdit, onEdit, onDelete }: { industry: Industry; client: Client; canEdit: boolean; onEdit: (e: Editing) => void; onDelete: Remove }) {
  return (
    <li className="rounded-md border border-line/60 bg-surface-muted">
      <details>
        <summary className="flex cursor-pointer flex-wrap items-center gap-2 px-3 py-1.5 text-sm">
          <span className="font-medium text-ink">{client.name}</span>
          <span className="text-xs text-slate-550">
            {plural(client.counts.listings, "listing")} ({client.counts.activeListings} active) · AI agents: {client.agents.length ? client.agents.map((a) => a.name).join(", ") : "none"}
          </span>
          {canEdit ? (
            <span className="ml-auto flex gap-1">
              <button type="button" className="btn-ghost" onClick={(e) => (e.preventDefault(), onEdit({ kind: "listing", client, listing: null }))}>
                Add listing
              </button>
              <button type="button" className="btn-ghost" onClick={(e) => (e.preventDefault(), onEdit({ kind: "client", industry, client }))}>
                Edit
              </button>
              <button
                type="button"
                className="btn-ghost text-crit"
                onClick={(e) => {
                  e.preventDefault();
                  onDelete(`Delete the client ${client.name}?`, `Its ${plural(client.counts.listings, "listing")} are deleted too.`, `/clients/${client.id}`, `${client.name} deleted`);
                }}
              >
                Delete
              </button>
            </span>
          ) : null}
        </summary>
        <ul className="space-y-1 border-t border-line/60 px-3 py-2">
          {!client.listings.length ? <li className="text-xs text-slate-550">No listings yet.</li> : null}
          {client.listings.map((l) => (
            <li key={l.id} className="flex flex-wrap items-start gap-2 text-xs">
              <div className="min-w-0 flex-1">
                <span className="font-medium text-ink">{l.title}</span> {l.active ? null : <Badge tone="neutral">Inactive</Badge>}
                <div className="text-slate-550">
                  {[l.area, l.location, l.price].filter(Boolean).join(" · ") || "—"}
                  {l.photoUrls.length ? ` · ${plural(l.photoUrls.length, "photo")}` : ""}
                </div>
                {l.details ? <div className="text-slate-600">{l.details}</div> : null}
              </div>
              {canEdit ? (
                <span className="flex gap-1">
                  <button type="button" className="btn-ghost" onClick={() => onEdit({ kind: "listing", client, listing: l })}>
                    Edit
                  </button>
                  <button type="button" className="btn-ghost text-crit" onClick={() => onDelete(`Delete the listing ${l.title}?`, "It can't be undone.", `/listings/${l.id}`, `${l.title} deleted`)}>
                    Delete
                  </button>
                </span>
              ) : null}
            </li>
          ))}
        </ul>
      </details>
    </li>
  );
}

/* ================================================================== template copies */

function CopiesSection(p: {
  language: string;
  languageName: string;
  catalog: Catalog;
  canEdit: boolean;
  copies: TemplateCopy[];
  loading: boolean;
  error: unknown;
  onEdit: (copy: TemplateCopy | null) => void;
  onDelete: Remove;
}) {
  const write = useCatalogWrite();
  const toast = useToast();
  const scope = (t: TemplateCopy) => {
    if (t.kind === "company") return "Generic"; // the fallback of every industry (0063)
    const ind = p.catalog.industries.find((i) => i.id === t.industryId);
    const cl = ind?.clients.find((c) => c.id === t.clientId);
    const li = cl?.listings.find((l) => l.id === t.listingId);
    return [ind?.name ?? "(industry)", cl?.name, li?.title].filter(Boolean).join(" → ");
  };
  // The search box: copy name, original / Meta template, industry, client or listing. Every copy is already loaded (no
  // pages), so the search looks through all of them here, with the shared rules (listSearch.ts).
  const search = useListSearch();
  const listed = p.copies.filter((t) => matchesListSearch(search.term, [t.name, t.sourceTemplateName, t.metaTemplateName, scope(t)]));
  return (
    <section aria-labelledby="cf-copies" className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h2 id="cf-copies" className="text-base font-semibold text-ink">
            Template copies · {p.languageName}
          </h2>
          <p className="text-sm text-slate-600">
            Generic templates ({p.catalog.companyTemplates}; used when an industry has none of its own) and industry templates. A copy holds the industry, client, listing and placeholder mapping; the message text is the
            approved WhatsApp template's and can't be changed here. Editing or deleting a copy never changes the original.
          </p>
        </div>
        {p.canEdit ? (
          <button type="button" className="btn-primary" onClick={() => p.onEdit(null)}>
            Copy a WhatsApp template
          </button>
        ) : null}
      </div>
      {p.copies.length ? (
        <div className="flex">
          <ListSearch value={search.text} onChange={search.setText} label="Search template copies" placeholder="Search copy, template or industry" />
        </div>
      ) : null}
      {p.loading ? <Spinner /> : p.error ? <ErrorNote error={p.error} /> : !p.copies.length ? (
        <EmptyState title="No template copies yet">{p.canEdit ? "Copy an approved WhatsApp template and map its placeholders." : "An admin adds them."}</EmptyState>
      ) : !listed.length ? (
        <NoSearchResults card term={search.term} onClear={() => search.setText("")} />
      ) : (
        <Table head={["Copy", "For", "Meta template", "Approval", "Placeholders", ""]}>
          {listed.map((t) => (
            <tr key={t.id} className="border-b border-line/60 align-top" data-testid="cf-copy-row">
              <td className="px-4 py-2">
                <div className="font-medium text-ink">{t.name}</div>
                <div className="text-xs text-slate-550">From {t.sourceTemplateName ?? "(deleted template)"}</div>
              </td>
              <td className="px-4 py-2 text-xs">{scope(t)}</td>
              <td className="px-4 py-2 text-xs">
                <div>{t.metaTemplateName}</div>
                <div className="text-slate-550">
                  {t.metaLanguageCode}
                  {t.headerType ? ` · ${t.headerType} header` : ""}
                </div>
              </td>
              <td className="px-4 py-2 text-xs">
                <Badge tone={t.approvalStatus === "approved" ? "ok" : t.approvalStatus === "unchecked" ? "neutral" : "crit"}>{APPROVAL_LABEL[t.approvalStatus]}</Badge>
                <div className="mt-1 text-slate-550">When copied: {APPROVAL_LABEL[t.approvalAtCopy]}</div>
                {t.approvalCheckedAt ? <div className="text-slate-550">Checked {new Date(t.approvalCheckedAt).toLocaleString()}</div> : null}
              </td>
              <td className="max-w-sm px-4 py-2 text-xs">
                {t.placeholders.length ? (
                  <ul>
                    {t.placeholders.map((ph) => (
                      <li key={ph}>
                        {`{{${ph}}}`} → {t.placeholderMap[ph] ?? <span className="text-crit">not mapped</span>}
                      </li>
                    ))}
                  </ul>
                ) : (
                  <span className="text-slate-550">None</span>
                )}
                {t.problems.length ? (
                  <ul className="mt-1 list-disc pl-4 text-crit" data-testid="cf-copy-problems">
                    {t.problems.map((x) => (
                      <li key={x}>{x}</li>
                    ))}
                  </ul>
                ) : (
                  <div className="mt-1 text-ok">Ready</div>
                )}
              </td>
              <td className="whitespace-nowrap px-4 py-2 text-right">
                {p.canEdit ? (
                  <>
                    <button
                      type="button"
                      className="btn-ghost"
                      disabled={write.isPending}
                      onClick={() => write.mutate({ path: `/templates/${t.id}/recheck`, method: "POST", done: `${t.name}: status re-checked` }, { onError: (err) => toast.fromError(err) })}
                    >
                      Re-check status
                    </button>
                    <button type="button" className="btn-ghost ml-1" onClick={() => p.onEdit(t)}>
                      Edit
                    </button>
                    <button
                      type="button"
                      className="btn-ghost ml-1 text-crit"
                      onClick={() => p.onDelete(`Delete the copy ${t.name}?`, "The WhatsApp template it came from is not changed.", `/templates/${t.id}`, `${t.name} deleted`)}
                    >
                      Delete
                    </button>
                  </>
                ) : null}
              </td>
            </tr>
          ))}
        </Table>
      )}
    </section>
  );
}

/* ================================================================== forms */

function Field({ label, id, children, hint }: { label: string; id: string; children: ReactNode; hint?: string }) {
  return (
    <div>
      <label className="label" htmlFor={id}>
        {label}
      </label>
      {children}
      {hint ? <p className="mt-0.5 text-xs text-slate-550">{hint}</p> : null}
    </div>
  );
}

function FormModal({ title, onClose, onSave, saving, error, canSave = true, children }: { title: string; onClose: () => void; onSave: () => void; saving: boolean; error: unknown; canSave?: boolean; children: ReactNode }) {
  return (
    <Modal open onClose={onClose} title={title}>
      <form
        className="space-y-3 text-sm"
        onSubmit={(e) => {
          e.preventDefault();
          onSave();
        }}
      >
        {children}
        {error ? <ErrorNote error={error} /> : null}
        <div className="flex justify-end gap-2">
          <button type="button" className="btn-ghost" onClick={onClose}>
            Cancel
          </button>
          <button type="submit" className="btn-primary" disabled={!canSave || saving}>
            Save
          </button>
        </div>
      </form>
    </Modal>
  );
}

function IndustryModal({ industry, onClose }: { industry: Industry | null; onClose: () => void }) {
  const write = useCatalogWrite();
  const [name, setName] = useState(industry?.name ?? "");
  const [keywords, setKeywords] = useState((industry?.keywords ?? []).join("\n"));
  const save = () =>
    write.mutate(
      industry
        ? { path: `/industries/${industry.id}`, method: "PATCH", json: { name, keywords: splitList(keywords) }, done: `${name.trim()} saved` }
        : { path: "/industries", method: "POST", json: { name, keywords: splitList(keywords) }, done: `${name.trim()} added` },
      { onSuccess: onClose },
    );
  return (
    <FormModal title={industry ? `Edit ${industry.name}` : "Add an industry"} onClose={onClose} onSave={save} saving={write.isPending} error={write.error} canSave={!!name.trim()}>
      <Field label="Name" id="cf-ind-name" hint={industry ? "Renaming keeps Settings' template per industry in step. Existing leads and tags keep the old name." : "Leads are tagged “Interested: <name>”."}>
        <input id="cf-ind-name" className="input" maxLength={60} value={name} onChange={(e) => setName(e.target.value)} />
      </Field>
      <Field label="Keywords" id="cf-ind-keywords" hint="One per line (or comma separated). A keyword belongs to one industry only.">
        <textarea id="cf-ind-keywords" className="input min-h-24" value={keywords} onChange={(e) => setKeywords(e.target.value)} />
      </Field>
    </FormModal>
  );
}

function ClientModal({ industry, client, agents, onClose }: { industry: Industry; client: Client | null; agents: Catalog["agents"]; onClose: () => void }) {
  const write = useCatalogWrite();
  const [name, setName] = useState(client?.name ?? "");
  const [agentIds, setAgentIds] = useState<string[]>(client?.agentIds ?? []);
  const save = () =>
    write.mutate(
      client
        ? { path: `/clients/${client.id}`, method: "PATCH", json: { name, agentIds }, done: `${name.trim()} saved` }
        : { path: `/industries/${industry.id}/clients`, method: "POST", json: { name, agentIds }, done: `${name.trim()} added` },
      { onSuccess: onClose },
    );
  return (
    <FormModal title={client ? `Edit ${client.name}` : `Add a client to ${industry.name}`} onClose={onClose} onSave={save} saving={write.isPending} error={write.error} canSave={!!name.trim()}>
      <Field label="Client name" id="cf-client-name">
        <input id="cf-client-name" className="input" maxLength={160} value={name} onChange={(e) => setName(e.target.value)} />
      </Field>
      <fieldset>
        <legend className="label">AI agents for this client</legend>
        {!agents.length ? <p className="text-xs text-slate-550">No AI agents yet.</p> : null}
        <div className="max-h-48 space-y-1 overflow-y-auto">
          {agents.map((a) => (
            <label key={a.id} className="flex items-center gap-2 text-sm">
              <input type="checkbox" checked={agentIds.includes(a.id)} onChange={(e) => setAgentIds((ids) => (e.target.checked ? [...ids, a.id] : ids.filter((x) => x !== a.id)))} />
              {a.name} <span className="text-xs text-slate-550">({a.language})</span>
            </label>
          ))}
        </div>
      </fieldset>
    </FormModal>
  );
}

function ListingModal({ client, listing, onClose }: { client: Client; listing: Listing | null; onClose: () => void }) {
  const write = useCatalogWrite();
  const [f, setF] = useState({
    title: listing?.title ?? "",
    area: listing?.area ?? "",
    location: listing?.location ?? "",
    price: listing?.price ?? "",
    details: listing?.details ?? "",
    photos: (listing?.photoUrls ?? []).join("\n"),
    active: listing?.active ?? true,
  });
  const set = (p: Partial<typeof f>) => setF((x) => ({ ...x, ...p }));
  const body = { title: f.title, area: f.area || null, location: f.location || null, price: f.price || null, details: f.details || null, photoUrls: splitList(f.photos), active: f.active };
  const save = () =>
    write.mutate(
      listing
        ? { path: `/listings/${listing.id}`, method: "PATCH", json: body, done: `${f.title.trim()} saved` }
        : { path: `/clients/${client.id}/listings`, method: "POST", json: body, done: `${f.title.trim()} added` },
      { onSuccess: onClose },
    );
  return (
    <FormModal title={listing ? `Edit ${listing.title}` : `Add a listing for ${client.name}`} onClose={onClose} onSave={save} saving={write.isPending} error={write.error} canSave={!!f.title.trim()}>
      <Field label="Title" id="cf-li-title">
        <input id="cf-li-title" className="input" maxLength={160} value={f.title} onChange={(e) => set({ title: e.target.value })} />
      </Field>
      <div className="grid gap-3 sm:grid-cols-3">
        <Field label="Area" id="cf-li-area">
          <input id="cf-li-area" className="input" maxLength={80} value={f.area} onChange={(e) => set({ area: e.target.value })} />
        </Field>
        <Field label="Location" id="cf-li-location">
          <input id="cf-li-location" className="input" maxLength={160} value={f.location} onChange={(e) => set({ location: e.target.value })} />
        </Field>
        <Field label="Price" id="cf-li-price">
          <input id="cf-li-price" className="input" maxLength={60} value={f.price} onChange={(e) => set({ price: e.target.value })} />
        </Field>
      </div>
      <Field label="Details" id="cf-li-details">
        <textarea id="cf-li-details" className="input min-h-20" maxLength={1000} value={f.details} onChange={(e) => set({ details: e.target.value })} />
      </Field>
      <Field label="Photo links" id="cf-li-photos" hint="https links, one per line. A template sends the first as a link in its text (a body placeholder), not as an image header.">
        <textarea id="cf-li-photos" className="input min-h-16" value={f.photos} onChange={(e) => set({ photos: e.target.value })} />
      </Field>
      <label className="flex items-center gap-2 text-sm">
        <input type="checkbox" checked={f.active} onChange={(e) => set({ active: e.target.checked })} /> Active
      </label>
    </FormModal>
  );
}

function CopyModal({ copy, language, catalog, sources, onClose }: { copy: TemplateCopy | null; language: string; catalog: Catalog; sources: PlaceholderSource[]; onClose: () => void }) {
  const write = useCatalogWrite();
  const templates = useSourceTemplates(!copy);
  const [sourceId, setSourceId] = useState(copy?.sourceTemplateId ?? "");
  const [name, setName] = useState(copy?.name ?? "");
  const [kind, setKind] = useState<CopyKind>(copy?.kind ?? "industry");
  const [industryId, setIndustryId] = useState(copy?.industryId ?? "");
  const [clientId, setClientId] = useState(copy?.clientId ?? "");
  const [listingId, setListingId] = useState(copy?.listingId ?? "");
  const [map, setMap] = useState<Record<string, string>>(copy?.placeholderMap ?? {});
  const source = templates.data?.items.find((t) => t.id === sourceId);
  const placeholders = copy?.placeholders ?? source?.variables ?? [];
  const industry = catalog.industries.find((i) => i.id === industryId);
  const client = industry?.clients.find((c) => c.id === clientId);
  const scoped = kind === "industry";
  // Phase C: an industry copy may use listing / client values without a fixed one — the listing picked when sending and
  // the client matched from the call's AI agent fill them (an empty one blocks that send).
  const options = sourcesForScope(sources, { industry: scoped && !!industryId, client: scoped, listing: scoped });
  const unmapped = placeholders.filter((ph) => map[ph] && !options.some((o) => o.value === map[ph]));
  const scope = scoped ? { kind, industryId: industryId || null, clientId: clientId || null, listingId: listingId || null } : { kind, industryId: null, clientId: null, listingId: null };
  // Placeholders left on "automatic" get the API's default mapping (first_name, business_name, … by name).
  const placeholderMap = Object.fromEntries(Object.entries(map).filter(([k, v]) => v && placeholders.includes(k)));
  const save = () =>
    write.mutate(
      copy
        ? { path: `/templates/${copy.id}`, method: "PATCH", json: { name, ...scope, placeholderMap }, done: `${name.trim()} saved` }
        : { path: "/templates", method: "POST", json: { sourceTemplateId: sourceId, name: name || undefined, language, ...scope, placeholderMap }, done: "Template copied" },
      { onSuccess: onClose },
    );
  const sourcesHere = (templates.data?.items ?? []).filter((t) => !t.callLanguage || t.callLanguage === language);
  return (
    <FormModal
      title={copy ? `Edit ${copy.name}` : "Copy a WhatsApp template"}
      onClose={onClose}
      onSave={save}
      saving={write.isPending}
      error={write.error}
      canSave={(copy ? !!name.trim() : !!sourceId) && (!scoped || !!industryId) && unmapped.length === 0}
    >
      {copy ? (
        <p className="text-xs text-slate-600">
          Copied from {copy.sourceTemplateName ?? "a deleted template"} ({copy.metaTemplateName}, {copy.metaLanguageCode}). The text can't be changed here.
        </p>
      ) : (
        <Field label="WhatsApp template" id="cf-copy-source" hint="Only templates with a Meta name. The copy keeps its text, placeholders and header; approval is checked when copied.">
          {templates.isLoading ? <Spinner /> : templates.error ? <ErrorNote error={templates.error} /> : null}
          <select id="cf-copy-source" className="input" value={sourceId} onChange={(e) => (setSourceId(e.target.value), setMap({}))}>
            <option value="">Choose…</option>
            {sourcesHere.map((t) => (
              <option key={t.id} value={t.id}>
                {t.name} ({t.languageCode})
              </option>
            ))}
          </select>
        </Field>
      )}
      <Field label="Copy name" id="cf-copy-name" hint={copy ? undefined : "Blank: the template's name."}>
        <input id="cf-copy-name" className="input" maxLength={120} value={name} onChange={(e) => setName(e.target.value)} />
      </Field>
      <Field label="Kind" id="cf-copy-kind">
        <select id="cf-copy-kind" className="input" value={kind} onChange={(e) => setKind(e.target.value as CopyKind)}>
          <option value="industry">Industry template</option>
          <option value="company">Generic template (any industry)</option>
        </select>
      </Field>
      {scoped ? (
        <div className="grid gap-3 sm:grid-cols-3">
          <Field label="Industry" id="cf-copy-industry">
            <select id="cf-copy-industry" className="input" value={industryId} onChange={(e) => (setIndustryId(e.target.value), setClientId(""), setListingId(""))}>
              <option value="">Choose…</option>
              {catalog.industries.map((i) => (
                <option key={i.id} value={i.id}>
                  {i.name}
                </option>
              ))}
            </select>
          </Field>
          <Field label="Client (optional)" id="cf-copy-client">
            <select id="cf-copy-client" className="input" value={clientId} disabled={!industry} onChange={(e) => (setClientId(e.target.value), setListingId(""))}>
              <option value="">Any</option>
              {(industry?.clients ?? []).map((c) => (
                <option key={c.id} value={c.id}>
                  {c.name}
                </option>
              ))}
            </select>
          </Field>
          <Field label="Listing (optional)" id="cf-copy-listing">
            <select id="cf-copy-listing" className="input" value={listingId} disabled={!client} onChange={(e) => setListingId(e.target.value)}>
              <option value="">None</option>
              {(client?.listings ?? []).map((l) => (
                <option key={l.id} value={l.id}>
                  {l.title}
                </option>
              ))}
            </select>
          </Field>
        </div>
      ) : null}
      {copy?.body ? <p className="whitespace-pre-wrap rounded-md bg-surface-muted px-3 py-2 text-xs text-slate-600">{copy?.body}</p> : null}
      {placeholders.length ? (
        <fieldset className="space-y-2">
          <legend className="label">Placeholders</legend>
          {placeholders.map((ph) => (
            <div key={ph} className="flex items-center gap-2">
              <label htmlFor={`cf-map-${ph}`} className="w-32 shrink-0 font-mono text-xs">{`{{${ph}}}`}</label>
              <select id={`cf-map-${ph}`} className="input" value={map[ph] ?? ""} onChange={(e) => setMap((m) => ({ ...m, [ph]: e.target.value }))}>
                <option value="">{copy ? "Choose…" : "Automatic (by name)"}</option>
                {options.map((o) => (
                  <option key={o.value} value={o.value}>
                    {o.label}
                  </option>
                ))}
              </select>
            </div>
          ))}
          {unmapped.length ? <p className="text-xs text-crit">Pick an industry, client or listing for: {unmapped.map((x) => `{{${x}}}`).join(", ")}.</p> : null}
        </fieldset>
      ) : sourceId || copy ? (
        <p className="text-xs text-slate-550">This template has no placeholders.</p>
      ) : null}
    </FormModal>
  );
}

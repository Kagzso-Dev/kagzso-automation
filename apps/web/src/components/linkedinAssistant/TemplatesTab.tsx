import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { linkedInCharCount } from "@dispatch/shared";
import { api, ApiError } from "../../lib/api";
import { LINKEDIN_ASSISTANT_API, type AssistantConfig, type AssistantTemplate } from "../../lib/linkedinAssistant";
import { useConfirm } from "../confirm";
import { useToast } from "../toast";
import { Badge, EmptyState, ErrorNote, Modal, SkeletonCards } from "../ui";
import { Field } from "./parts";

// Templates: a connection note (hard limit 300 characters once the names are filled in, a warning above 200) and up to
// two follow-up messages. Variables: {{first_name}}, {{last_name}}, {{company}}, {{role}}. Two neutral samples are
// added once; they make no claims and name no prices.

const KEY = ["automation", "linkedin-assistant"];
type Form = { name: string; note: string; followUp1: string; followUp2: string };

export function TemplatesTab({ config }: { config: AssistantConfig }) {
  const qc = useQueryClient();
  const confirm = useConfirm();
  const toast = useToast();
  const [editing, setEditing] = useState<{ id: string | null; form: Form } | null>(null);
  const q = useQuery({ queryKey: [...KEY, "templates"], queryFn: () => api<{ items: AssistantTemplate[] }>(`${LINKEDIN_ASSISTANT_API}/templates`) });
  const remove = useMutation({
    mutationFn: (id: string) => api(`${LINKEDIN_ASSISTANT_API}/templates/${id}`, { method: "DELETE", notify: "Template deleted" }),
    onSettled: () => void qc.invalidateQueries({ queryKey: KEY }),
    onError: (err) => toast.fromError(err),
  });
  if (q.isLoading) return <SkeletonCards count={2} />;
  if (q.error) return <ErrorNote error={q.error} />;
  const items = q.data!.items;
  const open = (t?: AssistantTemplate) => setEditing({ id: t?.id ?? null, form: { name: t?.name ?? "", note: t?.note ?? "", followUp1: t?.followUp1 ?? "", followUp2: t?.followUp2 ?? "" } });
  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between gap-3">
        <p className="text-xs text-slate-550">Variables: {config.variables.map((v) => `{{${v}}}`).join(" ")}. A missing value is flagged on the contact, never left blank.</p>
        <button type="button" className="btn-primary" onClick={() => open()}>New template</button>
      </div>
      {!items.length ? (
        <EmptyState title="No templates">Create one to start.</EmptyState>
      ) : (
        items.map((t) => (
          <section key={t.id} aria-label={t.name} className="rounded-xl border border-line/70 bg-surface p-4 shadow-card">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h3 className="font-semibold text-ink">
                {t.name} {t.isSample ? <Badge>Sample</Badge> : null}
              </h3>
              <div className="flex gap-2">
                <button type="button" className="btn-ghost" onClick={() => open(t)}>Edit</button>
                <button
                  type="button"
                  className="btn-ghost"
                  onClick={async () => {
                    if (await confirm({ title: `Delete “${t.name}”?`, body: "Only possible while no contact uses it.", confirmText: "Delete", tone: "danger" })) remove.mutate(t.id);
                  }}
                >
                  Delete
                </button>
              </div>
            </div>
            <p className="mt-2 whitespace-pre-wrap text-sm text-slate-600">{t.note}</p>
            {t.followUp1 ? <p className="mt-2 whitespace-pre-wrap text-xs text-slate-550">Follow-up 1: {t.followUp1}</p> : null}
            {t.followUp2 ? <p className="mt-1 whitespace-pre-wrap text-xs text-slate-550">Follow-up 2: {t.followUp2}</p> : null}
          </section>
        ))
      )}
      {editing ? <Editor key={editing.id ?? "new"} id={editing.id} initial={editing.form} config={config} onClose={() => setEditing(null)} /> : null}
    </div>
  );
}

function Editor({ id, initial, config, onClose }: { id: string | null; initial: Form; config: AssistantConfig; onClose: () => void }) {
  const qc = useQueryClient();
  const toast = useToast();
  const [f, setF] = useState(initial);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const save = useMutation({
    mutationFn: () =>
      api(id ? `${LINKEDIN_ASSISTANT_API}/templates/${id}` : `${LINKEDIN_ASSISTANT_API}/templates`, {
        method: id ? "PUT" : "POST",
        json: { name: f.name, note: f.note, followUp1: f.followUp1 || null, followUp2: f.followUp2 || null },
        notify: "Template saved",
      }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: KEY });
      onClose();
    },
    onError: (err) => {
      const fields = err instanceof ApiError ? (err.details as { fields?: Record<string, string> } | undefined)?.fields : undefined;
      if (fields) setErrors(fields);
      else toast.fromError(err);
    },
  });
  const n = linkedInCharCount(f.note);
  const { noteMax, noteWarn } = config.limits;
  const set = (k: keyof Form) => (e: { target: { value: string } }) => setF({ ...f, [k]: e.target.value });
  return (
    <Modal open onClose={onClose} title={id ? "Edit template" : "New template"} wide>
      <form className="grid gap-3" onSubmit={(e) => { e.preventDefault(); setErrors({}); save.mutate(); }}>
        <Field label="Name" htmlFor="la-t-name" error={errors.name}>
          <input id="la-t-name" className="input" required maxLength={config.limits.nameMax} value={f.name} onChange={set("name")} />
        </Field>
        <Field
          label="Connection note"
          htmlFor="la-t-note"
          error={errors.note}
          hint={
            <span className={n > noteMax ? "font-semibold text-crit" : n > noteWarn ? "text-warn" : undefined}>
              {n} / {noteMax} as written{n > noteMax ? " — too long" : n > noteWarn ? ` — over ${noteWarn}; LinkedIn may cut it on some accounts` : ""}. Names count at their real length; it is checked with long names on save.
            </span>
          }
        >
          <textarea id="la-t-note" className="input min-h-24" required value={f.note} onChange={set("note")} />
        </Field>
        <Field label="Follow-up 1 (optional)" htmlFor="la-t-f1" error={errors.followUp1}>
          <textarea id="la-t-f1" className="input min-h-20" maxLength={config.limits.messageMax} value={f.followUp1} onChange={set("followUp1")} />
        </Field>
        <Field label="Follow-up 2 (optional)" htmlFor="la-t-f2" error={errors.followUp2} hint="Empty: follow-up 1 is suggested again.">
          <textarea id="la-t-f2" className="input min-h-20" maxLength={config.limits.messageMax} value={f.followUp2} onChange={set("followUp2")} />
        </Field>
        <div className="flex gap-2">
          <button type="submit" className="btn-primary" disabled={save.isPending || n > noteMax}>Save</button>
          <button type="button" className="btn-ghost" onClick={onClose}>Cancel</button>
        </div>
      </form>
    </Modal>
  );
}

// LinkedIn Inbox → Templates: the compose space. Name, message with {{first_name}} {{last_name}} {{company}}
// {{position}} and a live preview, images (jpg / png / webp) and one mp4 video with thumbnails, and the short
// connection request note (max 200 characters, no media) with a counter.

import { useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { linkedInCharCount, linkedInUnknownVariables, renderLinkedInTemplate } from "@dispatch/shared";
import { api } from "../../lib/api";
import { LINKEDIN_INBOX_API, mb, type InboxTemplate, type LinkedInInboxConfig } from "../../lib/linkedinInbox";
import { useConfirm } from "../confirm";
import { useToast } from "../toast";
import { EmptyState, ErrorNote, Modal, SkeletonCards } from "../ui";
import { Field, MediaThumb } from "./parts";

const SAMPLE = { firstName: "Priya", lastName: "Raman", company: "Acme Pvt Ltd", position: "Head of Operations" };
export const TEMPLATES_KEY = ["automation", "linkedin-inbox", "templates"] as const;

export function useTemplates() {
  return useQuery({ queryKey: TEMPLATES_KEY, queryFn: () => api<{ items: InboxTemplate[] }>(`${LINKEDIN_INBOX_API}/templates`) });
}

export function TemplatesTab({ config }: { config: LinkedInInboxConfig }) {
  const q = useTemplates();
  const [editing, setEditing] = useState<InboxTemplate | "new" | null>(null);
  const qc = useQueryClient();
  const confirm = useConfirm();
  const remove = useMutation({
    mutationFn: (id: string) => api<{ skipped: number }>(`${LINKEDIN_INBOX_API}/templates/${id}`, { method: "DELETE", notify: "Template deleted" }),
    onSettled: () => void qc.invalidateQueries({ queryKey: ["automation", "linkedin-inbox"] }),
  });

  return (
    <div>
      <div className="mb-4 flex items-center justify-between gap-3">
        <p className="text-sm text-slate-550">
          Variables: {config.variables.map((v) => `{{${v}}}`).join(" ")}. A connection request carries only the short note; the message and its media follow once
          the request is accepted.
        </p>
        <button type="button" className="btn-primary shrink-0" onClick={() => setEditing("new")}>
          New template
        </button>
      </div>
      {q.isLoading ? (
        <SkeletonCards count={2} />
      ) : q.error ? (
        <ErrorNote error={q.error} />
      ) : !q.data?.items.length ? (
        <EmptyState title="No templates yet">Write the message once; each contact gets their own name, company and position filled in.</EmptyState>
      ) : (
        <div className="grid gap-4 lg:grid-cols-2">
          {q.data.items.map((t) => (
            <article key={t.id} className="rounded-xl border border-line/70 bg-surface p-4 shadow-card">
              <div className="flex items-start justify-between gap-3">
                <h3 className="font-semibold text-ink">{t.name}</h3>
                <div className="flex shrink-0 gap-3 text-sm">
                  <button type="button" className="font-medium text-accent-ink hover:underline" onClick={() => setEditing(t)}>
                    Edit
                  </button>
                  <button
                    type="button"
                    className="font-medium text-crit hover:underline"
                    onClick={async () => {
                      const ok = await confirm({
                        title: `Delete "${t.name}"?`,
                        body: "Its files are deleted. Queued items for it are skipped; the log of what was already sent stays.",
                        confirmText: "Delete",
                        tone: "danger",
                      });
                      if (ok) remove.mutate(t.id);
                    }}
                  >
                    Delete
                  </button>
                </div>
              </div>
              <p className="mt-2 line-clamp-3 whitespace-pre-line text-sm text-slate-600">{renderLinkedInTemplate(t.body, SAMPLE).text}</p>
              {t.connectionNote && <p className="mt-2 text-xs text-slate-550">Note: {renderLinkedInTemplate(t.connectionNote, SAMPLE).text}</p>}
              {t.media.length > 0 && (
                <div className="mt-3 flex gap-2 overflow-x-auto">
                  {t.media.map((m) => (
                    <MediaThumb key={m.id} media={m} />
                  ))}
                </div>
              )}
            </article>
          ))}
        </div>
      )}
      {editing && <TemplateEditor config={config} template={editing === "new" ? null : editing} onClose={() => setEditing(null)} />}
    </div>
  );
}

function TemplateEditor({ config, template, onClose }: { config: LinkedInInboxConfig; template: InboxTemplate | null; onClose: () => void }) {
  const qc = useQueryClient();
  const toast = useToast();
  const [name, setName] = useState(template?.name ?? "");
  const [body, setBody] = useState(template?.body ?? "Hi {{first_name}},\n\n");
  const [note, setNote] = useState(template?.connectionNote ?? "");
  const [saved, setSaved] = useState<InboxTemplate | null>(template);
  const [uploading, setUploading] = useState(false);
  const fileInput = useRef<HTMLInputElement>(null);
  const bodyRef = useRef<HTMLTextAreaElement>(null);

  const noteCount = linkedInCharCount(note);
  const noteTooLong = noteCount > config.noteMax;
  const unknown = [...linkedInUnknownVariables(body), ...linkedInUnknownVariables(note)];
  const preview = renderLinkedInTemplate(body, SAMPLE);
  const notePreview = renderLinkedInTemplate(note, SAMPLE);
  const canSave = name.trim() && body.trim() && !noteTooLong && unknown.length === 0;

  const save = useMutation({
    mutationFn: () =>
      api<InboxTemplate>(saved ? `${LINKEDIN_INBOX_API}/templates/${saved.id}` : `${LINKEDIN_INBOX_API}/templates`, {
        method: saved ? "PUT" : "POST",
        json: { name: name.trim(), body, connectionNote: note.trim() || null },
        notify: "Template saved",
      }),
    onSuccess: (t) => {
      setSaved(t);
      void qc.invalidateQueries({ queryKey: TEMPLATES_KEY });
    },
  });

  const removeMedia = useMutation({
    mutationFn: (mediaId: string) => api(`${LINKEDIN_INBOX_API}/templates/${saved!.id}/media/${mediaId}`, { method: "DELETE", notify: "File removed" }),
    onSuccess: (_r, mediaId) => {
      setSaved((t) => (t ? { ...t, media: t.media.filter((m) => m.id !== mediaId) } : t));
      void qc.invalidateQueries({ queryKey: TEMPLATES_KEY });
    },
  });

  async function upload(files: FileList | null) {
    if (!files?.length || !saved) return;
    setUploading(true);
    try {
      for (const file of Array.from(files)) {
        const video = file.type === "video/mp4";
        const image = config.media.image.types.includes(file.type);
        const max = video ? config.media.video.maxBytes : config.media.image.maxBytes;
        if (!video && !image) {
          toast.error(`${file.name}: only JPG, PNG or WebP images and MP4 videos`);
          continue;
        }
        if (file.size > max) {
          toast.error(`${file.name} is ${mb(file.size)}: ${video ? "videos" : "images"} can be at most ${mb(max)}`);
          continue;
        }
        const fd = new FormData();
        fd.append("file", file);
        try {
          const m = await api<InboxTemplate["media"][number]>(`${LINKEDIN_INBOX_API}/templates/${saved.id}/media`, { method: "POST", body: fd, notify: false });
          setSaved((t) => (t ? { ...t, media: [...t.media, m] } : t));
        } catch (err) {
          toast.fromError(err, `${file.name}: upload failed`);
        }
      }
      void qc.invalidateQueries({ queryKey: TEMPLATES_KEY });
    } finally {
      setUploading(false);
      if (fileInput.current) fileInput.current.value = "";
    }
  }

  const insertVar = (v: string) => {
    const el = bodyRef.current;
    const token = `{{${v}}}`;
    if (!el) return setBody((b) => b + token);
    const start = el.selectionStart ?? body.length;
    const end = el.selectionEnd ?? body.length;
    setBody(body.slice(0, start) + token + body.slice(end));
    requestAnimationFrame(() => {
      el.focus();
      el.setSelectionRange(start + token.length, start + token.length);
    });
  };

  return (
    <Modal open onClose={onClose} title={template ? "Edit template" : "New template"} wide>
      <div className="grid gap-5 lg:grid-cols-2">
        <div className="space-y-4">
          <Field label="Template name" htmlFor="li-tpl-name">
            <input id="li-tpl-name" className="input" maxLength={120} value={name} onChange={(e) => setName(e.target.value)} />
          </Field>
          <Field label="Message (connected people)" htmlFor="li-tpl-body" error={unknown.length ? `Unknown variable: ${unknown.map((v) => `{{${v}}}`).join(", ")}` : null}>
            <div className="mb-1.5 flex flex-wrap gap-1.5">
              {config.variables.map((v) => (
                <button key={v} type="button" className="rounded-md border border-line-strong px-2 py-0.5 text-xs text-slate-600 hover:bg-tint" onClick={() => insertVar(v)}>
                  {`{{${v}}}`}
                </button>
              ))}
            </div>
            <textarea id="li-tpl-body" ref={bodyRef} className="input min-h-[10rem]" maxLength={8000} value={body} onChange={(e) => setBody(e.target.value)} />
          </Field>
          <Field
            label="Connection request note (not connected people)"
            htmlFor="li-tpl-note"
            error={noteTooLong ? `${noteCount} / ${config.noteMax} characters: LinkedIn allows at most ${config.noteMax}.` : null}
            hint={`${noteCount} / ${config.noteMax} characters. No media. Optional (an invitation can go without a note).`}
          >
            <textarea id="li-tpl-note" className="input min-h-[4.5rem]" value={note} onChange={(e) => setNote(e.target.value)} aria-invalid={noteTooLong || undefined} />
          </Field>
        </div>

        <div className="space-y-4">
          <div>
            <span className="label">Live preview</span>
            <div className="rounded-xl border border-line/70 bg-surface-muted p-4 text-sm">
              <p className="mb-2 text-xs text-slate-550">
                For {SAMPLE.firstName} {SAMPLE.lastName}, {SAMPLE.position} at {SAMPLE.company}
              </p>
              <p className="whitespace-pre-line text-ink" data-testid="li-preview">
                {preview.text || <span className="text-slate-550">The message appears here.</span>}
              </p>
              {notePreview.text && (
                <p className="mt-3 border-t border-line/70 pt-2 text-xs text-slate-600" data-testid="li-note-preview">
                  Note: {notePreview.text}
                </p>
              )}
            </div>
          </div>
          <div>
            <span className="label">Images and video</span>
            {!saved ? (
              <p className="text-sm text-slate-550">Save the template first, then attach files.</p>
            ) : (
              <>
                <div className="flex flex-wrap gap-2">
                  {saved.media.map((m) => (
                    <MediaThumb key={m.id} media={m} onRemove={() => removeMedia.mutate(m.id)} />
                  ))}
                </div>
                <input
                  ref={fileInput}
                  type="file"
                  className="sr-only"
                  id="li-tpl-file"
                  accept="image/jpeg,image/png,image/webp,video/mp4"
                  multiple
                  onChange={(e) => void upload(e.target.files)}
                />
                <label htmlFor="li-tpl-file" className={`btn-ghost mt-2 inline-flex cursor-pointer ${uploading || saved.media.length >= config.maxMediaPerTemplate ? "pointer-events-none opacity-50" : ""}`}>
                  {uploading ? "Uploading…" : "Attach image or video"}
                </label>
                <p className="mt-1 text-xs text-slate-550">
                  JPG, PNG or WebP up to {mb(config.media.image.maxBytes)}; one MP4 up to {mb(config.media.video.maxBytes)}; at most {config.maxMediaPerTemplate} files. Sent with the
                  message only.
                </p>
              </>
            )}
          </div>
        </div>
      </div>
      {save.error && (
        <div className="mt-4">
          <ErrorNote error={save.error} />
        </div>
      )}
      <div className="mt-5 flex justify-end gap-2">
        <button type="button" className="btn-ghost" onClick={onClose}>
          Close
        </button>
        <button type="button" className="btn-primary" disabled={!canSave || save.isPending} onClick={() => save.mutate()}>
          {save.isPending ? "Saving…" : saved ? "Save" : "Save and add files"}
        </button>
      </div>
    </Modal>
  );
}

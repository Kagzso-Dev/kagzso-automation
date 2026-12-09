// LinkedIn Inbox — small shared pieces: a labelled field (same look as the Scheduled sending card), a stat card (same
// as the Contacts stats bar), and a thumbnail for a private template file (loaded with the sign-in, like call
// recordings, because an <img src> can't send the access token).

import { useEffect, useState, type ReactNode } from "react";
import { apiResponse } from "../../lib/api";
import { LINKEDIN_INBOX_API, mb, type InboxMedia } from "../../lib/linkedinInbox";

export function Field({ label, htmlFor, children, error, hint }: { label: string; htmlFor?: string; children: ReactNode; error?: string | null; hint?: ReactNode }) {
  return (
    <div>
      {htmlFor ? (
        <label className="label" htmlFor={htmlFor}>
          {label}
        </label>
      ) : (
        <span className="label">{label}</span>
      )}
      {children}
      {error ? (
        <p className="mt-1 text-xs text-crit" role="alert">
          {error}
        </p>
      ) : hint ? (
        <p className="mt-1 text-xs text-slate-550">{hint}</p>
      ) : null}
    </div>
  );
}

export function StatCard({ label, value, sub }: { label: string; value: ReactNode; sub?: ReactNode }) {
  return (
    <div className="rounded-xl border border-line/70 bg-surface p-4 shadow-card">
      <div className="text-[11px] font-semibold uppercase tracking-[0.06em] text-slate-550">{label}</div>
      <div className="mt-1 text-2xl font-semibold tabular-nums text-ink">{value}</div>
      {sub ? <div className="mt-0.5 text-xs text-slate-550">{sub}</div> : null}
    </div>
  );
}

/** Object URL of a private file, revoked when the component goes away. */
function useMediaUrl(id: string): string | null {
  const [url, setUrl] = useState<string | null>(null);
  useEffect(() => {
    let objectUrl: string | null = null;
    let cancelled = false;
    void apiResponse(`${LINKEDIN_INBOX_API}/media/${id}/file`)
      .then(async (res) => {
        if (!res.ok || cancelled || typeof URL.createObjectURL !== "function") return;
        objectUrl = URL.createObjectURL(await res.blob());
        if (!cancelled) setUrl(objectUrl);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [id]);
  return url;
}

export function MediaThumb({ media, onRemove, download = false }: { media: InboxMedia; onRemove?: () => void; download?: boolean }) {
  const url = useMediaUrl(media.id);
  return (
    <figure className="relative w-28 shrink-0 overflow-hidden rounded-lg border border-line/70 bg-surface-muted">
      <div className="grid h-20 place-items-center">
        {url && media.kind === "image" ? (
          <img src={url} alt={media.filename} className="h-20 w-full object-cover" />
        ) : url && media.kind === "video" ? (
          <video src={url} className="h-20 w-full object-cover" muted preload="metadata" aria-label={media.filename} />
        ) : (
          <span className="text-xs text-slate-550">{media.kind === "video" ? "Video" : "Image"}</span>
        )}
      </div>
      <figcaption className="truncate px-1.5 py-1 text-[11px] text-slate-550" title={`${media.filename} · ${mb(media.sizeBytes)}`}>
        {media.filename}
      </figcaption>
      {download && url && (
        <a href={url} download={media.filename} className="block border-t border-line/70 px-1.5 py-1 text-center text-[11px] font-medium text-accent-ink hover:underline">
          Download
        </a>
      )}
      {onRemove && (
        <button
          type="button"
          onClick={onRemove}
          aria-label={`Remove ${media.filename}`}
          className="absolute right-1 top-1 grid h-6 w-6 place-items-center rounded-full bg-ink/60 text-xs text-white hover:bg-ink/80"
        >
          ×
        </button>
      )}
    </figure>
  );
}

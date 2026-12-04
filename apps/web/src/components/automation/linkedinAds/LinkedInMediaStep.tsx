import { useCallback, useEffect, useRef, useState } from "react";
import { api } from "../../../lib/api";
import { LI_ADS_API, liKindOf, liShapeWarnings, mb, readLiDimensions, uploadLiInChunks, type LiAdsConfig, type LiMediaKind } from "../../../lib/linkedinAds";
import { Badge, type BadgeTone } from "../../ui";

// Step 3 of LinkedIn "Create ad": one image or one video, uploaded as soon as it is chosen (in ≤ 8 MB pieces), with
// progress; then "Processing" until LinkedIn says it's ready. Or: use an existing company-page post instead (its URN or
// link) — needed when the token can't create posts (w_organization_social) or the ad account has no company page.
// The upload state lives in useLiMedia (held by the wizard), so moving between steps never stops an upload.

export type LiMediaState = "uploading" | "processing" | "ready" | "error";

export interface LiMediaEntry {
  name: string;
  kind: LiMediaKind;
  size: number;
  previewUrl: string | null;
  dims: { w: number; h: number } | null;
  progress: number;
  state: LiMediaState;
  urn?: string;
  error?: string;
}

const POLL_MS = 4000;

export function useLiMedia(limits: LiAdsConfig["limits"] | undefined) {
  const [item, setItem] = useState<LiMediaEntry | null>(null);
  const token = useRef(0);
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);
  const patch = useCallback((t: number, p: Partial<LiMediaEntry>) => {
    if (alive.current && token.current === t) setItem((m) => (m ? { ...m, ...p } : m));
  }, []);

  /** Starts the upload; returns a problem to show instead (wrong type / size), or null. */
  const choose = useCallback(
    (file: File): string | null => {
      const kind = liKindOf(file);
      if (!kind) return `${file.name}: use a JPG / PNG image or an MP4 video.`;
      if (kind === "image" && file.size > (limits?.imageMaxBytes ?? 5 * 1024 * 1024)) return `${file.name}: LinkedIn ad images can be at most ${mb(limits?.imageMaxBytes ?? 5 * 1024 * 1024)}.`;
      if (kind === "video" && file.size > (limits?.videoMaxBytes ?? 200 * 1024 * 1024)) return `${file.name}: LinkedIn ad videos can be at most ${mb(limits?.videoMaxBytes ?? 200 * 1024 * 1024)}.`;
      if (kind === "video" && file.size < (limits?.videoMinBytes ?? 75 * 1024)) return `${file.name}: LinkedIn ad videos must be at least ${mb(limits?.videoMinBytes ?? 75 * 1024)}.`;
      const t = ++token.current;
      setItem((old) => {
        if (old?.previewUrl && typeof URL.revokeObjectURL === "function") URL.revokeObjectURL(old.previewUrl);
        return { name: file.name, kind, size: file.size, previewUrl: typeof URL.createObjectURL === "function" ? URL.createObjectURL(file) : null, dims: null, progress: 0, state: "uploading" };
      });
      void readLiDimensions(file).then((dims) => patch(t, { dims }));
      void uploadLiInChunks(file, limits?.chunkBytes ?? 8 * 1024 * 1024, (p) => patch(t, { progress: p })).then(
        (done) => patch(t, { state: "processing", progress: 1, urn: done.urn }),
        (err: unknown) => patch(t, { state: "error", error: err instanceof Error ? err.message : "Upload failed" }),
      );
      return null;
    },
    [limits, patch],
  );

  const clear = useCallback(() => {
    token.current++;
    setItem((old) => {
      if (old?.previewUrl && typeof URL.revokeObjectURL === "function") URL.revokeObjectURL(old.previewUrl);
      return null;
    });
  }, []);

  // Ask LinkedIn until the file is ready (or failed).
  const waiting = item?.state === "processing" && item.urn ? item.urn : "";
  useEffect(() => {
    if (!waiting) return;
    const t = token.current;
    const check = () =>
      void api<{ state: "processing" | "ready" | "error"; message: string | null }>(`${LI_ADS_API}/media/status?urn=${encodeURIComponent(waiting)}`).then(
        (s) => {
          if (s.state === "ready") patch(t, { state: "ready" });
          else if (s.state === "error") patch(t, { state: "error", error: s.message ?? "LinkedIn couldn't process this file." });
        },
        () => undefined, // try again next tick
      );
    check();
    const timer = window.setInterval(check, POLL_MS);
    return () => window.clearInterval(timer);
  }, [waiting, patch]);

  return { item, choose, clear };
}

/** What the media step still needs, or null when the file is uploaded and ready. */
export function liMediaProblem(item: LiMediaEntry | null, videoOnly: boolean): string | null {
  if (!item) return videoOnly ? "Add a video (Video views campaigns need one)." : "Add an image or a video.";
  if (videoOnly && item.kind !== "video") return "Video views campaigns need a video.";
  if (item.state === "error") return "The upload failed — remove it and try again.";
  if (item.state === "uploading") return "Waiting for the upload to finish…";
  if (item.state === "processing") return "Waiting for LinkedIn to finish processing the file…";
  return null;
}

const STATE_BADGE: Record<LiMediaState, { tone: BadgeTone; label: string }> = {
  uploading: { tone: "accent", label: "Uploading" },
  processing: { tone: "warn", label: "Processing" },
  ready: { tone: "ok", label: "Ready" },
  error: { tone: "crit", label: "Failed" },
};

export function LinkedInMediaStep({
  source,
  onSource,
  canUpload,
  media,
  postUrn,
  onPostUrn,
  videoOnly,
  limits,
}: {
  source: "upload" | "existing";
  onSource: (s: "upload" | "existing") => void;
  /** false: no company page, or LinkedIn refused posts — only an existing post can be used. */
  canUpload: boolean;
  media: ReturnType<typeof useLiMedia>;
  postUrn: string;
  onPostUrn: (s: string) => void;
  videoOnly: boolean;
  limits: LiAdsConfig["limits"] | undefined;
}) {
  const [problem, setProblem] = useState<string | null>(null);
  const [over, setOver] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const take = (list: FileList | null) => {
    const file = list?.[0];
    if (file) setProblem(media.choose(file));
  };
  const m = media.item;
  const warn = liShapeWarnings(m?.dims ?? null);

  return (
    <div className="space-y-4 text-sm">
      <fieldset>
        <legend className="label">The ad's post</legend>
        <div className="flex flex-wrap gap-4">
          <label className="flex items-center gap-2">
            <input type="radio" name="li-post-source" checked={source === "upload"} disabled={!canUpload} onChange={() => onSource("upload")} />
            Upload an image or video (a new post for ads only)
          </label>
          <label className="flex items-center gap-2">
            <input type="radio" name="li-post-source" checked={source === "existing"} onChange={() => onSource("existing")} />
            Use an existing post
          </label>
        </div>
        {!canUpload && (
          <p className="mt-2 rounded-lg border border-warn bg-warn-soft px-3 py-2 text-ink">
            New posts can't be made here (no company page linked to the ad account, or LinkedIn refused posts: the token needs w_organization_social). Use an existing post.
          </p>
        )}
      </fieldset>

      {source === "existing" ? (
        <div>
          <label className="label" htmlFor="li-post-urn">
            Post URN or link
          </label>
          <input
            id="li-post-urn"
            className="input"
            value={postUrn}
            onChange={(e) => onPostUrn(e.target.value)}
            placeholder="urn:li:share:… or https://www.linkedin.com/feed/update/urn:li:share:…"
          />
          <p className="mt-1 text-[13px] text-slate-550">
            A company-page post: urn:li:share:… or urn:li:ugcPost:… (Campaign Manager shows it). Activity links (urn:li:activity:…) can't be used for ads.
          </p>
        </div>
      ) : (
        <>
          <div className="rounded-lg border border-line bg-surface-muted px-3 py-2 text-[13px] leading-[1.5] text-slate-550">
            Recommended: <strong>1200 × 627</strong> (1.91:1) or <strong>1080 × 1080</strong> (1:1). Images: JPG or PNG up to {mb(limits?.imageMaxBytes ?? 5 * 1024 * 1024)}. Videos:
            MP4, {mb(limits?.videoMinBytes ?? 75 * 1024)} to {mb(limits?.videoMaxBytes ?? 200 * 1024 * 1024)}.{videoOnly ? " Video views campaigns need a video." : ""}
          </div>

          <div
            role="button"
            tabIndex={0}
            aria-label="Add an image or video: drop a file here or press to choose"
            className={`grid place-items-center rounded-xl border-2 border-dashed px-4 py-8 text-center transition-colors ${over ? "border-accent bg-tint" : "border-line"}`}
            onClick={() => input.current?.click()}
            onKeyDown={(e) => {
              if (e.key === "Enter" || e.key === " ") {
                e.preventDefault();
                input.current?.click();
              }
            }}
            onDragOver={(e) => {
              e.preventDefault();
              setOver(true);
            }}
            onDragLeave={() => setOver(false)}
            onDrop={(e) => {
              e.preventDefault();
              setOver(false);
              take(e.dataTransfer.files);
            }}
          >
            <div className="font-medium text-ink">Drop {videoOnly ? "a video" : "an image or a video"} here</div>
            <div className="text-slate-550">or click to choose</div>
            <input
              ref={input}
              type="file"
              className="sr-only"
              data-testid="li-ad-media-input"
              accept={videoOnly ? "video/mp4" : "image/jpeg,image/png,video/mp4"}
              onChange={(e) => {
                take(e.target.files);
                e.target.value = "";
              }}
            />
          </div>

          {problem && (
            <p className="rounded-lg border border-crit-line bg-crit-soft px-3 py-2 text-crit" role="alert">
              {problem}
            </p>
          )}

          {m && (
            <div className="flex items-start gap-3 rounded-lg border border-line p-2" aria-label="Uploaded media">
              <div className="h-16 w-16 shrink-0 overflow-hidden rounded-md bg-surface-muted">
                {m.previewUrl ? m.kind === "image" ? <img src={m.previewUrl} alt="" className="h-full w-full object-cover" /> : <video src={m.previewUrl} className="h-full w-full object-cover" muted /> : null}
              </div>
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="truncate font-medium text-ink">{m.name}</span>
                  <Badge tone={STATE_BADGE[m.state].tone}>{m.state === "uploading" ? `Uploading ${Math.round(m.progress * 100)}%` : STATE_BADGE[m.state].label}</Badge>
                  {m.dims && (
                    <span className="text-xs text-slate-500">
                      {m.dims.w} × {m.dims.h}
                    </span>
                  )}
                </div>
                {m.state === "uploading" && (
                  <div className="mt-1 h-1.5 overflow-hidden rounded-full bg-surface-muted" role="progressbar" aria-label={`Uploading ${m.name}`} aria-valuenow={Math.round(m.progress * 100)} aria-valuemin={0} aria-valuemax={100}>
                    <div className="h-full bg-accent" style={{ width: `${Math.round(m.progress * 100)}%` }} />
                  </div>
                )}
                {m.error && <div className="mt-1 text-xs text-crit">{m.error}</div>}
                {warn.map((w) => (
                  <div key={w} className="mt-1 text-xs text-warn">
                    {w}
                  </div>
                ))}
              </div>
              <button type="button" className="btn-ghost h-8 px-2 text-xs" aria-label={`Remove ${m.name}`} onClick={media.clear}>
                Remove
              </button>
            </div>
          )}
        </>
      )}
    </div>
  );
}

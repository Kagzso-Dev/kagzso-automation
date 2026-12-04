import { useCallback, useEffect, useRef, useState } from "react";
import { api } from "../../../lib/api";
import { kindOf, mb, ratioLabel, readDimensions, shapeWarnings, type MediaKind } from "../../../lib/instagramAds";
import { META_ADS_API as ADS_API, uploadMetaInChunks as uploadInChunks, type MetaAdsConfig as AdsConfig } from "../../../lib/metaAdsPage";
import { Badge, type BadgeTone } from "../../ui";

// Meta Ads page (ENABLE_META_ADS_PAGE): a copy of the Instagram page's MediaStep (ads/MediaStep.tsx, unchanged) that
// uploads through /api/automation/meta-ads. Step 3 of "Create ad": images / videos. Files are uploaded as soon as they are added (in ≤ 8 MB pieces), with
// progress; a video then shows "Processing" until Meta says it's ready. The upload state lives in useMetaMediaUploads
// (held by the wizard), so moving between steps never stops an upload or the processing check.

export type AdFormat = "image" | "video" | "carousel";
export type MediaState = "uploading" | "processing" | "ready" | "error";

export interface MediaEntry {
  key: string;
  name: string;
  kind: MediaKind;
  size: number;
  previewUrl: string | null;
  dims: { w: number; h: number } | null;
  progress: number;
  state: MediaState;
  hash?: string;
  videoId?: string;
  error?: string;
}

const POLL_MS = 4000;

export function useMetaMediaUploads(limits: AdsConfig["limits"] | undefined) {
  const [items, setItems] = useState<MediaEntry[]>([]);
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);
  const patch = useCallback((key: string, p: Partial<MediaEntry>) => {
    if (alive.current) setItems((all) => all.map((m) => (m.key === key ? { ...m, ...p } : m)));
  }, []);

  const add = useCallback(
    (files: File[]): string[] => {
      const problems: string[] = [];
      for (const file of files) {
        const kind = kindOf(file);
        if (!kind) {
          problems.push(`${file.name}: use a JPG / PNG image or an MP4 / MOV video.`);
          continue;
        }
        const max = kind === "image" ? (limits?.imageMaxBytes ?? 30 * 1024 * 1024) : (limits?.videoMaxBytes ?? 1024 * 1024 * 1024);
        if (file.size > max) {
          problems.push(`${file.name}: ${kind === "image" ? "images" : "videos"} can be at most ${mb(max)}.`);
          continue;
        }
        const key = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
        const previewUrl = typeof URL.createObjectURL === "function" ? URL.createObjectURL(file) : null;
        setItems((all) => [...all, { key, name: file.name, kind, size: file.size, previewUrl, dims: null, progress: 0, state: "uploading" }]);
        void readDimensions(file).then((dims) => patch(key, { dims }));
        void uploadInChunks(file, limits?.chunkBytes ?? 8 * 1024 * 1024, (p) => patch(key, { progress: p })).then(
          (done) =>
            patch(key, done.kind === "image" ? { state: "ready", progress: 1, hash: done.hash } : { state: "processing", progress: 1, videoId: done.videoId }),
          (err: unknown) => patch(key, { state: "error", error: err instanceof Error ? err.message : "Upload failed" }),
        );
      }
      return problems;
    },
    [limits, patch],
  );

  const remove = useCallback((key: string) => {
    setItems((all) => {
      const m = all.find((x) => x.key === key);
      if (m?.previewUrl && typeof URL.revokeObjectURL === "function") URL.revokeObjectURL(m.previewUrl);
      return all.filter((x) => x.key !== key);
    });
  }, []);

  const move = useCallback((key: string, by: -1 | 1) => {
    setItems((all) => {
      const i = all.findIndex((x) => x.key === key);
      const j = i + by;
      if (i < 0 || j < 0 || j >= all.length) return all;
      const copy = [...all];
      [copy[i], copy[j]] = [copy[j]!, copy[i]!];
      return copy;
    });
  }, []);

  // Videos: ask Meta until each is ready (or failed).
  const processing = items.filter((m) => m.state === "processing" && m.videoId).map((m) => `${m.key}:${m.videoId}`).join(",");
  useEffect(() => {
    if (!processing) return;
    const timer = window.setInterval(() => {
      for (const pair of processing.split(",")) {
        const [key, videoId] = pair.split(":") as [string, string];
        void api<{ state: "processing" | "ready" | "error"; message: string | null }>(`${ADS_API}/media/video/${videoId}/status`).then(
          (s) => {
            if (s.state === "ready") patch(key, { state: "ready" });
            else if (s.state === "error") patch(key, { state: "error", error: s.message ?? "Meta couldn't process this video." });
          },
          () => undefined, // try again next tick
        );
      }
    }, POLL_MS);
    return () => window.clearInterval(timer);
  }, [processing, patch]);

  return { items, add, remove, move };
}

/** What the chosen format needs from the media, or null when it's complete and every file is ready. */
export function metaMediaProblem(format: AdFormat, items: MediaEntry[]): string | null {
  if (items.length === 0) return "Add an image or video.";
  const images = items.filter((m) => m.kind === "image").length;
  const videos = items.length - images;
  if (format === "image" && !(images === 1 && videos === 0)) return "A single-image ad has exactly one image.";
  if (format === "video" && !(videos === 1 && images === 0)) return "A single-video ad has exactly one video.";
  if (format === "carousel" && (items.length < 2 || items.length > 10)) return "A carousel has 2 to 10 cards.";
  if (items.some((m) => m.state === "error")) return "Remove the files that failed.";
  if (items.some((m) => m.state === "uploading")) return "Waiting for uploads to finish…";
  if (items.some((m) => m.state === "processing")) return "Waiting for Meta to finish processing the video…";
  return null;
}

const STATE_BADGE: Record<MediaState, { tone: BadgeTone; label: string }> = {
  uploading: { tone: "accent", label: "Uploading" },
  processing: { tone: "warn", label: "Processing" },
  ready: { tone: "ok", label: "Ready" },
  error: { tone: "crit", label: "Failed" },
};

export function MetaAdsMediaStep({
  format,
  onFormat,
  media,
  positions,
  limits,
}: {
  format: AdFormat;
  onFormat: (f: AdFormat) => void;
  media: ReturnType<typeof useMetaMediaUploads>;
  positions: string[];
  limits: AdsConfig["limits"] | undefined;
}) {
  const [problems, setProblems] = useState<string[]>([]);
  const [over, setOver] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const accept = format === "image" ? "image/jpeg,image/png" : format === "video" ? "video/mp4,video/quicktime" : "image/jpeg,image/png,video/mp4,video/quicktime";
  const take = (list: FileList | null) => {
    if (!list || list.length === 0) return;
    setProblems(media.add(Array.from(list)));
  };
  const problem = metaMediaProblem(format, media.items);

  return (
    <div className="space-y-4 text-sm">
      <fieldset>
        <legend className="label">Format</legend>
        <div className="flex flex-wrap gap-4">
          {(
            [
              ["image", "Single image"],
              ["video", "Single video"],
              ["carousel", "Carousel (2–10 cards)"],
            ] as const
          ).map(([v, label]) => (
            <label key={v} className="flex items-center gap-2">
              <input type="radio" name="meta-ad-format" value={v} checked={format === v} onChange={() => onFormat(v)} />
              {label}
            </label>
          ))}
        </div>
      </fieldset>

      <div className="rounded-lg border border-line bg-surface-muted px-3 py-2 text-[13px] leading-[1.5] text-slate-550">
        Recommended: <strong>9:16</strong> (1080 × 1920) for Stories and Reels; <strong>1:1</strong> (1080 × 1080) or <strong>4:5</strong> (1080 × 1350) for
        Feed. Images: JPG or PNG up to {mb(limits?.imageMaxBytes ?? 30 * 1024 * 1024)}. Videos: MP4 or MOV up to {mb(limits?.videoMaxBytes ?? 1024 * 1024 * 1024)}.
      </div>

      <div
        role="button"
        tabIndex={0}
        aria-label="Add images or videos: drop files here or press to choose"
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
        <div className="font-medium text-ink">Drop {format === "carousel" ? "images or videos" : format === "video" ? "a video" : "an image"} here</div>
        <div className="text-slate-550">or click to choose</div>
        <input
          ref={input}
          type="file"
          className="sr-only"
          data-testid="meta-ad-media-input"
          accept={accept}
          multiple={format === "carousel"}
          onChange={(e) => {
            take(e.target.files);
            e.target.value = "";
          }}
        />
      </div>

      {problems.length > 0 && (
        <ul className="rounded-lg border border-crit-line bg-crit-soft px-3 py-2 text-crit" role="alert">
          {problems.map((p) => (
            <li key={p}>{p}</li>
          ))}
        </ul>
      )}

      {media.items.length > 0 && (
        <ul className="space-y-2" aria-label="Uploaded media">
          {media.items.map((m, i) => {
            const warn = shapeWarnings(m.dims, positions);
            const b = STATE_BADGE[m.state];
            return (
              <li key={m.key} className="flex items-start gap-3 rounded-lg border border-line p-2">
                <div className="h-16 w-16 shrink-0 overflow-hidden rounded-md bg-surface-muted">
                  {m.previewUrl ? (
                    m.kind === "image" ? (
                      <img src={m.previewUrl} alt="" className="h-full w-full object-cover" />
                    ) : (
                      <video src={m.previewUrl} className="h-full w-full object-cover" muted />
                    )
                  ) : null}
                </div>
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-2">
                    {format === "carousel" && <span className="text-xs text-slate-500">Card {i + 1}</span>}
                    <span className="truncate font-medium text-ink">{m.name}</span>
                    <Badge tone={b.tone}>{m.state === "uploading" ? `${b.label} ${Math.round(m.progress * 100)}%` : b.label}</Badge>
                    {m.dims && (
                      <span className="text-xs text-slate-500">
                        {m.dims.w} × {m.dims.h} · {ratioLabel(m.dims.w, m.dims.h)}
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
                <div className="flex shrink-0 gap-1">
                  {format === "carousel" && (
                    <>
                      <button type="button" className="btn-ghost h-8 px-2 text-xs" aria-label={`Move ${m.name} up`} disabled={i === 0} onClick={() => media.move(m.key, -1)}>
                        ↑
                      </button>
                      <button
                        type="button"
                        className="btn-ghost h-8 px-2 text-xs"
                        aria-label={`Move ${m.name} down`}
                        disabled={i === media.items.length - 1}
                        onClick={() => media.move(m.key, 1)}
                      >
                        ↓
                      </button>
                    </>
                  )}
                  <button type="button" className="btn-ghost h-8 px-2 text-xs" aria-label={`Remove ${m.name}`} onClick={() => media.remove(m.key)}>
                    Remove
                  </button>
                </div>
              </li>
            );
          })}
        </ul>
      )}
      {problem && media.items.length > 0 && <p className="text-slate-550">{problem}</p>}
    </div>
  );
}

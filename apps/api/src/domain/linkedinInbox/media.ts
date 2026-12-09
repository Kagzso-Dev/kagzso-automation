// LinkedIn Inbox — template media (images / video). Same approach as WhatsApp media (domain/whatsappMedia.ts):
// the real type is read from the file's first bytes (never trusted from the name or the browser), files are kept
// PRIVATE under LINKEDIN_INBOX_MEDIA_DIR with a random name, and leave only through signed-in routes. Separate
// folder and code so nothing here touches WhatsApp or email uploads.

import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, stat, unlink, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { linkedInInboxMediaDir } from "../../config/linkedinInbox.js";

const MB = 1024 * 1024;

export type MediaKind = "image" | "video";

/** Accepted types → extension, and the size limit per kind. */
export const MEDIA_RULES: Record<MediaKind, { maxBytes: number; types: Record<string, string> }> = {
  image: { maxBytes: 5 * MB, types: { "image/jpeg": "jpg", "image/png": "png", "image/webp": "webp" } },
  video: { maxBytes: 20 * MB, types: { "video/mp4": "mp4" } },
};
export const MEDIA_UPLOAD_MAX_BYTES = Math.max(MEDIA_RULES.image.maxBytes, MEDIA_RULES.video.maxBytes);

export class MediaError extends Error {
  constructor(message: string, readonly status = 400) {
    super(message);
  }
}

/** The type the bytes say they are (jpg / png / webp / mp4), or null. */
export function sniffMediaType(buf: Buffer): string | null {
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return "image/jpeg";
  if (buf.length >= 8 && buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return "image/png";
  if (buf.length >= 12 && buf.toString("latin1", 0, 4) === "RIFF" && buf.toString("latin1", 8, 12) === "WEBP") return "image/webp";
  if (buf.length >= 12 && buf.toString("latin1", 4, 8) === "ftyp") {
    const brand = buf.toString("latin1", 8, 12);
    if (!/^(qt  |3gp|3g2)/.test(brand)) return "video/mp4"; // isom, mp41, mp42, avc1, M4V …
  }
  return null;
}

export interface ValidatedMedia {
  kind: MediaKind;
  mimeType: string;
  ext: string;
  sizeBytes: number;
  sha256: string;
}

/** Check an upload: a real jpg / png / webp image (≤ 5 MB) or mp4 video (≤ 20 MB). */
export function validateMedia(buf: Buffer): ValidatedMedia {
  if (!buf || buf.length === 0) throw new MediaError("The file is empty.");
  const mimeType = sniffMediaType(buf);
  if (!mimeType) throw new MediaError("Only JPG, PNG or WebP images and MP4 videos can be attached.");
  const kind: MediaKind = mimeType.startsWith("video/") ? "video" : "image";
  const rule = MEDIA_RULES[kind];
  if (buf.length > rule.maxBytes)
    throw new MediaError(`${kind === "video" ? "Videos" : "Images"} can be at most ${rule.maxBytes / MB} MB; this file is ${(buf.length / MB).toFixed(1)} MB.`);
  return { kind, mimeType, ext: rule.types[mimeType], sizeBytes: buf.length, sha256: createHash("sha256").update(buf).digest("hex") };
}

/** A display file name without path parts or odd characters. */
export function safeFilename(name: string | null | undefined, ext: string): string {
  const base = basename(String(name ?? "")).replace(/[^\w.\- ]+/g, "_").trim().slice(0, 200);
  if (!base) return `attachment.${ext}`;
  return base.toLowerCase().endsWith(`.${ext}`) ? base : `${base.replace(/\.[^.]*$/, "")}.${ext}`;
}

/** Write the bytes under a new random name; returns that name (the storage key). */
export async function storeMedia(buf: Buffer, ext: string): Promise<string> {
  const dir = linkedInInboxMediaDir();
  await mkdir(dir, { recursive: true });
  const key = `${randomUUID()}.${ext}`;
  await writeFile(join(dir, key), buf, { flag: "wx" });
  return key;
}

/** Only keys this module made can be read: a uuid and a known extension, no path parts. */
function pathFor(key: string): string {
  if (!/^[0-9a-f-]{36}\.(jpg|png|webp|mp4)$/.test(key)) throw new MediaError("File not found", 404);
  return join(linkedInInboxMediaDir(), key);
}

export async function readMedia(key: string): Promise<Buffer> {
  try {
    return await readFile(pathFor(key));
  } catch (err) {
    if (err instanceof MediaError) throw err;
    throw new MediaError("The file is missing on the server.", 404);
  }
}

/** True when the stored file is there (Run DM checks every attachment before it starts). */
export async function mediaExists(key: string): Promise<boolean> {
  try {
    return (await stat(pathFor(key))).isFile();
  } catch {
    return false;
  }
}

export async function removeMedia(key: string): Promise<void> {
  try {
    await unlink(pathFor(key));
  } catch {
    /* already gone */
  }
}

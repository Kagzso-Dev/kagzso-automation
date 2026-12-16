/**
 * One form per LinkedIn profile link: https://www.linkedin.com/in/<slug> (lower case, no query, no trailing slash, no
 * sub-page). Accepts country hosts (in.linkedin.com), missing scheme, "/in/<slug>/details/…", mobile "/mwlite/in/<slug>"
 * and the old "/pub/<name>/a/b/c" form. Anything else (company pages, Sales Navigator, other sites) → null.
 * Shared so the import preview in the browser and the importers read a link the same way.
 */
export function normalizeProfileUrl(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  let s = raw.trim();
  if (!s) return null;
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(s)) s = `https://${s.replace(/^\/+/, "")}`;
  let url: URL;
  try {
    url = new URL(s);
  } catch {
    return null;
  }
  const host = url.hostname.toLowerCase();
  if (host !== "linkedin.com" && !host.endsWith(".linkedin.com")) return null;
  const parts = url.pathname.split("/").filter(Boolean);
  const at = parts[0] === "mwlite" ? 1 : 0;
  if (parts[at] === "in" && parts[at + 1]) return `https://www.linkedin.com/in/${cleanSlug(parts[at + 1]!)}`;
  if (parts[at] === "pub" && parts[at + 1]) return `https://www.linkedin.com/pub/${parts.slice(at + 1).map(cleanSlug).join("/")}`;
  return null;
}

function cleanSlug(seg: string): string {
  let s = seg;
  try {
    s = decodeURIComponent(seg);
  } catch {
    /* keep as written */
  }
  return encodeURIComponent(s.trim().toLowerCase()).replace(/%2D/gi, "-");
}

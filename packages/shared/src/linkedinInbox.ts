// LinkedIn Inbox — the parts the API and the page must agree on: template variables and how they are filled, and the
// connection request note limit. Pure; used by apps/api/src/domain/linkedinInbox/rules.ts and the page's live preview.

/** LinkedIn's limit for the note on a connection request. */
export const LINKEDIN_NOTE_MAX = 200;

export const LINKEDIN_TEMPLATE_VARIABLES = ["first_name", "last_name", "company", "position"] as const;
export type LinkedInTemplateVariable = (typeof LINKEDIN_TEMPLATE_VARIABLES)[number];
export type LinkedInVariableValues = { firstName?: string | null; lastName?: string | null; company?: string | null; position?: string | null };

const VAR_RE = /\{\{\s*([a-zA-Z_][a-zA-Z0-9_]*)\s*\}\}/g;
const isKnown = (name: string): name is LinkedInTemplateVariable => (LINKEDIN_TEMPLATE_VARIABLES as readonly string[]).includes(name);

/** Variables written in `text` that are not one of the four supported ones. */
export function linkedInUnknownVariables(text: string): string[] {
  const out = new Set<string>();
  for (const m of text.matchAll(VAR_RE)) {
    const name = m[1] ?? "";
    if (!isKnown(name.toLowerCase())) out.add(name);
  }
  return [...out];
}

/**
 * Fill {{first_name}} {{last_name}} {{company}} {{position}} (case and spaces inside the braces don't matter). A
 * missing value becomes empty and the gap it leaves is tidied ("Hi  ," → "Hi,"); `missing` lists those variables.
 */
export function renderLinkedInTemplate(text: string, v: LinkedInVariableValues): { text: string; missing: LinkedInTemplateVariable[] } {
  const values: Record<LinkedInTemplateVariable, string> = {
    first_name: (v.firstName ?? "").trim(),
    last_name: (v.lastName ?? "").trim(),
    company: (v.company ?? "").trim(),
    position: (v.position ?? "").trim(),
  };
  const missing = new Set<LinkedInTemplateVariable>();
  const filled = text.replace(VAR_RE, (whole, rawName: string) => {
    const name = rawName.toLowerCase();
    if (!isKnown(name)) return whole;
    if (!values[name]) missing.add(name);
    return values[name];
  });
  const tidy = filled
    .split("\n")
    .map((line) => line.replace(/[ \t]{2,}/g, " ").replace(/ +([,.!?;:])/g, "$1").replace(/[ \t]+$/g, ""))
    .join("\n")
    .trim();
  return { text: tidy, missing: [...missing] };
}

/** Characters as LinkedIn counts them (code points, so an emoji is one). */
export const linkedInCharCount = (s: string) => [...s].length;

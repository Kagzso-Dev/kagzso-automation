// Import preview: what the saved lists say about the file's contacts, before anything is imported. Read only.

import type { AiCallLanguage } from "@dispatch/shared";
import { prisma } from "../prisma.js";
import { checkEmailDomain, loadDomainPolicy } from "./sendingDomainPolicy.js";

export type CheckKind = "whatsapp" | "email" | "linkedin_assistant" | "voicecall";

/** skip: the importer will leave this contact out. saved: already in the list. */
export interface SavedRowNote {
  skip?: string;
  saved?: true;
}

/** The filter's name on the page: "Call completed" on Voicecall, "Restore" on Email and WhatsApp. */
const archivedNote = (kind: CheckKind) => {
  const list = kind === "voicecall" ? "Call completed" : "Restore";
  return `Contact in ${list}: not added again (bring it back from the ${list} filter)`;
};
const DOMAIN = { not_approved: "Email domain is not on the approved list", blocked: "Email domain is blocked", invalid: "Not a usable email address" } as const;

/** By key: the phone (WhatsApp digits; Voicecall +E.164), the email or the LinkedIn profile link. Keys with nothing to say are left out. */
export async function savedRowNotes(kind: CheckKind, keys: string[], language: AiCallLanguage): Promise<Record<string, SavedRowNote>> {
  const out: Record<string, SavedRowNote> = {};
  if (!keys.length) return out;
  const add = (key: string, archived: boolean) => (out[key] = archived ? { saved: true, skip: archivedNote(kind) } : { saved: true });
  if (kind === "whatsapp") {
    for (const c of await prisma.whatsAppContact.findMany({ where: { phone: { in: keys } }, select: { phone: true, archivedAt: true } })) add(c.phone, !!c.archivedAt);
  } else if (kind === "email") {
    for (const c of await prisma.contact.findMany({ where: { email: { in: keys } }, select: { email: true, archivedAt: true } })) add(c.email, !!c.archivedAt);
    const policy = await loadDomainPolicy();
    for (const email of keys) {
      const v = checkEmailDomain(email, policy);
      if (!v.ok) out[email] = { ...out[email], skip: DOMAIN[v.reason] };
    }
  } else if (kind === "voicecall") {
    const rows = await prisma.aiCallCustomer.findMany({ where: { activePhone: { in: keys }, language }, select: { phone: true, archivedAt: true } });
    for (const c of rows) add(c.phone, !!c.archivedAt);
  } else {
    const where = { profileUrl: { in: keys } };
    for (const c of await prisma.linkedInAssistantContact.findMany({ where, select: { profileUrl: true } })) out[c.profileUrl] = { saved: true, skip: "Already in the list" };
    for (const c of await prisma.linkedInAssistantDoNotContact.findMany({ where, select: { profileUrl: true } })) out[c.profileUrl] = { skip: "On the do-not-contact list" };
  }
  return out;
}

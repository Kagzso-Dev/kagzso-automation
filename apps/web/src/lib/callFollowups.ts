// Call follow-ups, Phase A (migration 0055). "WhatsApp follow-ups" under every Calls section (/whatsapp-followups,
// /ta/whatsapp-followups, …): the Interested leads of that language's calls, plus the Templates tab — the catalogue
// Industry → Clients → Listings and the template COPIES (company or industry). A copy never changes the WhatsApp
// template it came from, and its message text can't be edited. "Email follow-ups" is its own page (0063, lib/emailFollowups).

import { useQuery } from "@tanstack/react-query";
import { api } from "./api";

export const FOLLOWUPS_PATH = "/whatsapp-followups";
export const EMAIL_FOLLOWUPS_PATH = "/email-followups";
export const CALL_FOLLOWUPS_API = "/api/call-followups";
export const CALL_FOLLOWUPS_KEY = ["call-followups"] as const;

/** Added to the Calls items, after "AI Agents" (each language section gets its own copy, with its language's path). */
export const FOLLOWUP_NAV_ITEMS = [
  { to: FOLLOWUPS_PATH, label: "WhatsApp follow-ups", icon: "whatsapp" as const },
  { to: EMAIL_FOLLOWUPS_PATH, label: "Email follow-ups", icon: "mail" as const },
];

/** Puts the follow-up items at the end of the "Calls" section. Every other section and item is unchanged. */
export function withFollowUpItems<G extends { label: string; items: readonly object[] }>(groups: G[], on: boolean): G[] {
  if (!on) return groups;
  return groups.map((g) => (g.label === "Calls" ? ({ ...g, items: [...g.items, ...FOLLOWUP_NAV_ITEMS] } as G) : g));
}

export type CopyKind = "company" | "industry";
export type Approval = "approved" | "not_approved" | "unchecked";
export const APPROVAL_LABEL: Record<Approval, string> = { approved: "Approved", not_approved: "Not approved", unchecked: "Not checked" };

export interface Listing {
  id: string;
  clientId: string;
  title: string;
  area: string | null;
  location: string | null;
  price: string | null;
  details: string | null;
  photoUrls: string[];
  active: boolean;
}

export interface Client {
  id: string;
  industryId: string;
  name: string;
  agentIds: string[];
  agents: { id: string; name: string; language: string }[];
  counts: { listings: number; activeListings: number };
  listings: Listing[];
}

export interface Industry {
  id: string;
  name: string;
  keywords: string[];
  /** Phase D (0061): Full auto may send this industry's leads (default off). Absent on an older API. */
  autoSend?: boolean;
  counts: { clients: number; listings: number; templates: number };
  clients: Client[];
}

export interface Catalog {
  industries: Industry[];
  companyTemplates: number;
  agents: { id: string; name: string; language: string }[];
}

export interface TemplateCopy {
  id: string;
  name: string;
  kind: CopyKind;
  industryId: string | null;
  clientId: string | null;
  listingId: string | null;
  language: string;
  sourceTemplateId: string;
  sourceTemplateName: string | null;
  sourceState: "same" | "changed" | "deleted";
  metaTemplateName: string;
  metaLanguageCode: string;
  body: string;
  placeholders: string[];
  placeholderMap: Record<string, string>;
  headerType: string | null;
  approvalAtCopy: Approval;
  approvalStatus: Approval;
  approvalDetail: string | null;
  approvalCheckedAt: string | null;
  ready: boolean;
  problems: string[];
  createdByEmail: string | null;
  updatedAt: string;
}

export interface SourceTemplate {
  id: string;
  name: string;
  languageCode: string;
  providerTemplateName: string | null;
  variables: string[];
  callLanguage: string | null;
}

export interface PlaceholderSource {
  value: string;
  label: string;
}

export function useCatalog() {
  return useQuery({ queryKey: [...CALL_FOLLOWUPS_KEY, "catalog"], queryFn: () => api<Catalog>(`${CALL_FOLLOWUPS_API}/catalog`), retry: false });
}

export function useTemplateCopies(language: string) {
  return useQuery({
    queryKey: [...CALL_FOLLOWUPS_KEY, "templates", language],
    queryFn: () => api<{ items: TemplateCopy[]; sources: PlaceholderSource[] }>(`${CALL_FOLLOWUPS_API}/templates?language=${encodeURIComponent(language)}`),
    retry: false,
  });
}

export function useSourceTemplates(enabled: boolean) {
  return useQuery({
    queryKey: [...CALL_FOLLOWUPS_KEY, "sources"],
    queryFn: () => api<{ items: SourceTemplate[] }>(`${CALL_FOLLOWUPS_API}/templates/sources`),
    enabled,
    retry: false,
  });
}

/** Lines → a clean list (one per line or comma separated), blanks dropped. */
export const splitList = (s: string) =>
  s
    .split(/[\n,]/)
    .map((x) => x.trim())
    .filter(Boolean);

/** The placeholder sources that make sense for a copy's scope (listing / client / industry need one picked). */
export function sourcesForScope(all: PlaceholderSource[], has: { industry: boolean; client: boolean; listing: boolean }) {
  return all.filter((s) => (s.value.startsWith("listing.") ? has.listing : s.value.startsWith("client.") ? has.client : s.value.startsWith("industry.") ? has.industry : true));
}

/* ------------------------------------------------------------------ Phase C: the manual WhatsApp send of one lead */

export type BlockCode =
  | "stop_heard"
  | "test_mode"
  | "mode_off"
  | "not_sendable"
  | "no_consent_evidence"
  | "suppressed"
  | "no_template"
  | "duplicate_template"
  | "template_not_approved"
  | "template_changed"
  | "placeholder_missing"
  | "mapping_unsafe"
  | "outside_window"
  | "cap_reached"
  | "industry_unconfirmed";

export interface SendBlock {
  code: BlockCode;
  reason: string;
}

export interface SendOptions {
  leadId: string;
  language: string;
  topic: string | null;
  location: string | null;
  budget: string | null;
  matchedBy: "business" | "topic" | "stated" | "stated_conflict" | "person" | null;
  industry: { id: string; name: string } | null;
  client: { id: string; name: string } | null;
  hasConsentEvidence: boolean;
  copies: (TemplateCopy & { usable: boolean })[];
  listings: { id: string; title: string; area: string | null; location: string | null; price: string | null; active: boolean; photoUrls: string[]; suggested: boolean }[];
  /** 0063: false = Manual Check; who chose the industry, when a person did. Absent on an older API. */
  industryConfirmed?: boolean | null;
  industryConfirmedByEmail?: string | null;
  /** The pre-selected copy and listing (the match and the first suggestion). */
  copyId: string | null;
  listingId: string | null;
}

export interface SendPreview {
  copyId: string | null;
  listingId: string | null;
  body: string | null;
  values: Record<string, string>;
  missing: string[];
  clientName: string | null;
  industryName: string | null;
  blocks: SendBlock[];
  canSend: boolean;
}

/** A listing as one line in the picker: "2BHK Adyar — Adyar, Chennai — ₹95L". */
export const listingLine = (l: { title: string; location: string | null; price: string | null }) => [l.title, l.location, l.price].filter(Boolean).join(" — ");

/* ------------------------------------------------------------------ 0065: the default message of a channel and language */

/** Why the default message was used: the industry has no approved template, or the industry is unclear. */
export type DefaultWhy = "missing" | "unclear";

export interface DefaultMessage {
  channel: "whatsapp" | "email";
  language: string;
  /** The two options of the channel, for every language. */
  missing: boolean;
  unclear: boolean;
  autoOn: boolean;
  testMode: boolean;
  templateId: string | null;
  templateName: string | null;
  /** The message text (WhatsApp) or the subject (Email). */
  body: string | null;
  /** lost: it was approved and no longer is (it counts as none); unapproved: Email only, picked but not approved yet. */
  state: "none" | "ready" | "lost" | "unapproved";
  problem: string | null;
  /** WhatsApp: the approved Generic copies of this language. */
  options: { id: string; name: string }[];
}

export const useDefaultMessage = (channel: "whatsapp" | "email", language: string) =>
  useQuery({
    queryKey: [...CALL_FOLLOWUPS_KEY, "default-message", channel, language],
    queryFn: () => api<DefaultMessage>(`${CALL_FOLLOWUPS_API}/default-message?channel=${channel}&language=${encodeURIComponent(language)}`, { notify: false }),
    retry: false,
  });

/* ------------------------------------------------------------------ 0063: the industry a person chooses, several leads at once */

/** GET /industry-options?language=: every industry; approved = it has its own approved template (else Generic is used). */
export interface IndustryOption {
  id: string;
  name: string;
  copyId: string | null;
  approved: boolean;
}

/** The most leads one "Send selected" or "Schedule selected" takes (the API refuses more). */
export const BULK_SEND_MAX = 200;

/** POST /bulk-send, and Email's POST /send: each lead is accepted or refused on its own. */
export interface BulkSendResult {
  accepted: number;
  refused: number;
  at: string;
  results: { id: string; ok: boolean; error?: string; code?: string }[];
}

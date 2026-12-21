// Email follow-ups (migration 0063; pages/EmailFollowUps.tsx, /email-followups and /<lang>/email-followups): the follow-up
// email of the interested customers of WhatsApp follow-ups. The lead, its industry and both comments are shared with
// WhatsApp (lib/interestedLeads); the address, the template, the status and the Auto button are Email's own.

import { useQuery } from "@tanstack/react-query";
import { api } from "./api";
import type { Received } from "./earlierMessages";
import type { AutoSkip, Hold, Lead, SendingHours } from "./interestedLeads";

export const EMAIL_FOLLOWUPS_API = "/api/email-followups";
export const EMAIL_FOLLOWUPS_KEY = ["email-followups"] as const;
/** The most test addresses (the API refuses more). */
export const EMAIL_TEST_MAX = 20;

export type EmailStatus = "new" | "manual_check" | "scheduled" | "sending" | "sent" | "failed" | "dismissed";
export type EmailTab = "leads" | "manual_check" | "all";

export interface EmailState {
  status: EmailStatus;
  /** Why it waits for a person, or why it failed. */
  reason: string | null;
  /** The switch that kept automatic email from it, until it is sent. */
  autoSkip?: AutoSkip | null;
  /** The last message this customer already received, other than this email; and the date of the one an automatic email came after. */
  received?: Received | null;
  earlierNote?: string | null;
  address: string | null;
  /** A person typed it: it is not the saved one. */
  addressTyped: boolean;
  templateName: string | null;
  generic: boolean;
  /** 0065: automatic email used the default message (or waits to), and why. */
  defaultUsed?: "missing" | "unclear" | null;
  sentVia: "manual" | "auto" | null;
  scheduledAt: string | null;
  scheduledByEmail: string | null;
  sentByEmail: string | null;
  sentAt: string | null;
  result: string | null;
}
export interface EmailItem {
  lead: Lead;
  email: EmailState;
}

export interface EmailConfig {
  canEdit: boolean;
  autoEnabled: boolean;
  autoFromAt: string | null;
  dailyCap: number;
  sentToday: number;
  testMode: boolean;
  testAllowlist: string[];
  industriesOn: number;
  genericLanguages: string[];
  /** AI calls are being read (else no new follow-up appears). */
  reading: boolean;
  sendingHours: SendingHours;
  /** What holds automatic email now, or why it turned itself OFF. Absent on an older API. */
  hold?: Hold | null;
}

/** GET /leads/:id/preview. `blocks` stop everybody; `warnings` only keep it from being sent automatically. */
export interface EmailPreview {
  email: string | null;
  /** The one shown, and every approved one a person may choose (absent on an older API). */
  templateId?: string | null;
  templates?: { id: string; name: string; generic: boolean }[];
  templateName: string | null;
  generic: boolean;
  subject: string | null;
  html: string | null;
  blocks: { code: string; reason: string }[];
  warnings: { code: string; reason: string }[];
  canSend: boolean;
}

export interface EmailTemplateRow {
  /** "" = Generic. */
  industryId: string;
  name: string;
  autoSend: boolean;
  templateId: string | null;
  templateName: string | null;
  subject: string | null;
  state: "approved" | "not_approved" | "changed" | "deleted" | null;
  approvedByEmail: string | null;
  approvedAt: string | null;
}
export interface EmailTemplates {
  items: EmailTemplateRow[];
  templates: { id: string; name: string; subject: string }[];
}

/** A person may send or schedule from these. */
export const EMAIL_OPEN: readonly EmailStatus[] = ["new", "manual_check", "failed"];

export const useEmailConfig = () => useQuery({ queryKey: [...EMAIL_FOLLOWUPS_KEY, "config"], queryFn: () => api<EmailConfig>(`${EMAIL_FOLLOWUPS_API}/config`), retry: false, refetchInterval: 60_000 });

export const useEmailTemplates = (language: string, enabled = true) =>
  useQuery({
    queryKey: [...EMAIL_FOLLOWUPS_KEY, "templates", language],
    queryFn: () => api<EmailTemplates>(`${EMAIL_FOLLOWUPS_API}/templates?language=${encodeURIComponent(language)}`),
    enabled,
    retry: false,
    staleTime: 30_000,
  });

export const fetchEmails = (q: { tab: EmailTab; language: string; page: number; pageSize: number; search?: string }) =>
  api<{ total: number; manualCheck: number; items: EmailItem[] }>(
    `${EMAIL_FOLLOWUPS_API}/leads?tab=${q.tab}${q.language === "all" ? "" : `&language=${encodeURIComponent(q.language)}`}&page=${q.page}&pageSize=${q.pageSize}${q.search ? `&search=${encodeURIComponent(q.search)}` : ""}`,
  );

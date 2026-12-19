// LinkedIn Outreach (manual assistant; ENABLE_AUTOMATION + LINKEDIN_OUTREACH_ASSISTANT_ENABLED, admins only). It never sends
// anything: it keeps a list, fills drafts and records what the admin did on LinkedIn.

import { useQuery } from "@tanstack/react-query";
import { api } from "./api";

export const LINKEDIN_ASSISTANT_PATH = "/automation/linkedin-assistant";
export const LINKEDIN_ASSISTANT_API = "/api/automation/linkedin-assistant";

export type ContactStatus = "new" | "sent" | "accepted" | "replied" | "whatsapp" | "not_interested" | "no_response";
export type AssistantAction = "sent" | "accepted" | "replied" | "whatsapp" | "not_interested" | "skip" | "follow_up" | "no_response";

export interface AssistantConfig {
  enabled: boolean;
  sendsNothing: boolean;
  variables: string[];
  statuses: { key: ContactStatus; label: string }[];
  actions: { key: AssistantAction; label: string }[];
  limits: {
    noteMax: number;
    noteWarn: number;
    messageMax: number;
    nameMax: number;
    notesMax: number;
    whatsappTextMax: number;
    goal: { default: number; min: number; max: number };
    addMax: number;
  };
  followUps: { minDays: number; maxDays: number; max: number };
}

export function useLinkedInAssistant(allowed: boolean): { loading: boolean; enabled: boolean; config: AssistantConfig | null } {
  const q = useQuery({
    queryKey: ["automation", "linkedin-assistant", "config"],
    queryFn: () => api<AssistantConfig>(`${LINKEDIN_ASSISTANT_API}/config`),
    enabled: allowed,
    retry: false,
    staleTime: 5 * 60_000,
  });
  const config = allowed && q.data?.enabled ? q.data : null;
  return { loading: allowed && q.isLoading, enabled: !!config, config };
}

export const LINKEDIN_ASSISTANT_NAV_ITEM = { to: LINKEDIN_ASSISTANT_PATH, label: "LinkedIn Outreach", icon: "campaigns" as const, brand: "linkedin" as const };

/** Flag on: the Automation section gets "LinkedIn Outreach" at the end. Off: `group` itself, untouched. */
export function withLinkedInAssistantItem<G extends { items: readonly object[] }>(group: G, on: boolean): G {
  return on ? ({ ...group, items: [...group.items, LINKEDIN_ASSISTANT_NAV_ITEM] } as G) : group;
}

export interface AssistantSettings {
  dailyGoal: number;
  timezone: string;
  whatsappNumber: string;
  whatsappText: string;
  updatedByEmail: string | null;
  updatedAt: string;
}

export interface AssistantTemplate {
  id: string;
  name: string;
  note: string;
  followUp1: string | null;
  followUp2: string | null;
  isSample: boolean;
  createdByEmail: string;
  createdAt: string;
}

export interface Draft {
  template: { id: string; name: string } | null;
  note: { text: string; missing: string[]; ready: boolean; length: number; tooLong: boolean; warn: boolean } | null;
  followUp: { number: number; text: string; missing: string[]; ready: boolean } | null;
  whatsapp: { link: string; missing: string[] };
}

export type FollowUpState =
  | { state: "pending_request"; days: number }
  | { state: "waiting"; days: number; dueAt: string; number: number }
  | { state: "due"; days: number; number: number }
  | { state: "overdue"; days: number; number: number }
  | { state: "done"; days: number };

export interface AssistantContact {
  id: string;
  profileUrl: string;
  name: string;
  firstName: string | null;
  lastName: string | null;
  company: string | null;
  role: string | null;
  gender?: string | null;
  genderSource?: string | null;
  genderConfidence?: number | null;
  notes: string | null;
  source: string;
  templateId: string | null;
  status: ContactStatus;
  skippedOn: string | null;
  sentAt: string | null;
  acceptedAt: string | null;
  repliedAt: string | null;
  whatsappAt: string | null;
  closedAt: string | null;
  followUps: number;
  lastFollowUpAt: string | null;
  createdAt: string;
  draft: Draft;
}

export interface TodayView {
  day: string;
  goal: number;
  sentToday: number;
  remaining: number;
  waiting: number;
  items: AssistantContact[];
}

export interface AddResult {
  added: number;
  alreadyListed: number;
  doNotContact: number;
  invalidUrl: number;
}

export interface AssistantEvent {
  id: string;
  contactId: string | null;
  contactName: string | null;
  action: string;
  fromStatus: string | null;
  toStatus: string | null;
  detail: string | null;
  userEmail: string | null;
  createdAt: string;
}

export interface DashboardView {
  today: { goal: number; sent: number };
  totals: { sent: number; accepted: number; replied: number; whatsapp: number; notInterested: number; waiting: number; doNotContact: number; acceptanceRate: number | null; replyRate: number | null };
  byTemplate: { templateId: string | null; name: string; sent: number; accepted: number; replied: number; whatsapp: number; acceptanceRate: number | null; replyRate: number | null }[];
}

export const STATUS_LABEL: Record<ContactStatus, string> = {
  new: "New",
  sent: "Sent",
  accepted: "Accepted",
  replied: "Replied",
  whatsapp: "Moved to WhatsApp",
  not_interested: "Not interested",
  no_response: "No response",
};

/** The text shown in place of a missing value, e.g. "[company missing]". */
export const missingList = (missing: string[]) => missing.map((m) => `{{${m}}}`).join(", ");

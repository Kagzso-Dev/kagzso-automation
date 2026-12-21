import { useQuery } from "@tanstack/react-query";
import type {
  AiCallCustomerColumnMapping,
  AiCallInsights,
  AiCallInterest,
  AiCallLanguage,
  AiCallLanguageInfo,
  AiCallSentiment,
  AiCallStage,
} from "@dispatch/shared";
import { t } from "../i18n";
import { api, apiResponse, getAccessToken } from "./api";
import type { BadgeTone } from "../components/ui";
import type { AutoSkip } from "./interestedLeads";

export interface AiCallCustomer {
  id: string;
  customerName: string | null;
  gender: "male" | "female" | "unspecified" | string;
  genderSource?: string | null;
  genderConfidence?: number | null;
  phone: string;
  /** Shown as displayIndustry(customer): the industry, else the business name. Absent on an older API. */
  industry?: string | null;
  businessName: string | null;
  followUpDetail: string | null;
  email: string | null;
  whatsappOptIn: boolean;
  stage: AiCallStage;
  needsReview: boolean;
  doNotCall: boolean;
  /** Do not call was set for this number in another language's list (this row's own flag is false). */
  doNotCallSetIn?: AiCallLanguage | null;
  lastCalledAt: string | null;
  createdAt: string;
  /** Archived by the schedule's "Remove contact after Interested / Not interested" (0048); listed only under "Archived". */
  archivedAt?: string | null;
  archiveReason?: string | null;
  /** Sentiment and interest from the newest AI Agent call that has them (list only); shown beside the stage, never instead. */
  lastInsight?: { sentiment: AiCallSentiment | null; interest: AiCallInterest | null; at: string } | null;
  /** No answer retry (0057): no-answers counted so far, and when the last one came in. Absent on an older server. */
  noAnswerCount?: number;
  lastAttemptAt?: string | null;
}

/** The lists a customer can also go into: languages switched on in Settings, this page's own first. */
export function openLanguages(languages: AiCallLanguageInfo[] | undefined, current: AiCallLanguage): AiCallLanguage[] {
  return [current, ...(languages ?? []).filter((l) => l.enabled && l.code !== current).map((l) => l.code)];
}

export interface AddToLanguageResult {
  language: AiCallLanguage;
  status: "added" | "exists" | "failed";
  message: string | null;
  customerId: string | null;
  /** "exists" because the number is archived in that list: the customer "Restore" brings back. */
  archivedCustomerId?: string;
}

export interface CopyToLanguageResult {
  language: AiCallLanguage;
  added: number;
  exists: number;
  doNotCall: number;
  failed: number;
}

export interface AiCallCustomerPage {
  /** No answer retry: the attempt limit for "No answer (1/3)" (0 = retry off; absent on an older server). */
  noAnswerMax?: number;
  items: AiCallCustomer[];
  total: number;
  page: number;
  pageSize: number;
}

export type FollowupStatus = "PENDING_APPROVAL" | "APPROVED" | "REJECTED" | "CANCELLED" | "FAILED";

export interface AiCallFollowup {
  id: string;
  customerId: string;
  channel: "WHATSAPP" | "CALL";
  status: FollowupStatus;
  reason: string | null;
  whatsappTemplateId: string | null;
  whatsappTemplateName?: string | null;
  scheduledAt: string | null;
  attempt: number;
  note: string | null;
  error: string | null;
  createdByEmail: string | null;
  decidedByEmail: string | null;
  decidedAt: string | null;
  createdAt: string;
  /** Set once an approved WhatsApp follow-up was handed to a batch / a call follow-up to an AI call run. */
  whatsappBatchId?: string | null;
  aiCallRunId?: string | null;
  delivery: { status: string; at: string | null; detail: string | null } | null;
  customer?: {
    id: string;
    customerName: string | null;
    phone: string;
    businessName: string | null;
    stage: AiCallStage;
    whatsappOptIn: boolean;
    deletedAt: string | null;
    doNotCall: boolean;
    /** The customer's language list (absent on an older API = English). */
    language?: AiCallLanguage;
  };
}

export interface AiCallCustomerCall {
  id: string;
  runId: string;
  status: string;
  outcome: string | null;
  summary: string | null;
  transcript: string | null;
  error: string | null;
  durationSec: number | null;
  startedAt: string | null;
  endedAt: string | null;
  createdAt: string;
  /** Call insights after an AI Agent's call (null on other calls and older ones). */
  sentiment?: AiCallSentiment | null;
  insights?: AiCallInsights | null;
}

export interface TimelineItem {
  at: string;
  type: string;
  stage: AiCallStage | null;
  detail: string | null;
  actor: string | null;
  /** 0065: an automatic message that was the default one, and why. */
  defaultUsed?: "missing" | "unclear" | null;
  /** The switch that kept it from being sent automatically. */
  skip?: AutoSkip | null;
  /** An automatic message sent although the customer already had an earlier one: that one's date. */
  earlier?: string;
  /** 0067, automatic WhatsApp: the stage the call ended in, and when a waiting message can go out. */
  callStage?: AiCallStage;
  sendAt?: string | null;
}

export interface AiCallCustomerDetail {
  customer: AiCallCustomer & { deletedAt: string | null };
  /** No answer retry: the attempt limit (0 = off; absent on an older server). */
  noAnswerMax?: number;
  calls: AiCallCustomerCall[];
  followups: AiCallFollowup[];
  timeline: TimelineItem[];
}

export interface CustomerSheet {
  headers: string[];
  /** The first maxRows data rows of the file, in file order: the rows this import can use. */
  rows: Record<string, string>[];
  truncated: boolean;
  /** Data rows in the file; those after `rows` are not imported (shown in the import summary). */
  totalRows: number;
  /** The most rows one import takes. */
  maxRows: number;
  mapping: AiCallCustomerColumnMapping;
}

export interface ImportSummary {
  imported: number;
  skipped: number;
  duplicates: number;
  /** Already in this list but archived (0048): skipped, not re-added. Absent from an older API. */
  alreadyArchived?: number;
  doNotCall: number;
  problems: { row: number; errors: string[] }[];
}

export type LanguageImportSummary = ImportSummary & { language: AiCallLanguage; failed: boolean };

export const STAGE_TONE: Record<AiCallStage, BadgeTone> = {
  NOT_CALLED: "neutral",
  QUEUED: "accent",
  CALLING: "accent",
  NO_ANSWER: "warn",
  FAILED: "crit",
  INTERESTED: "ok",
  NOT_INTERESTED: "neutral",
  FOLLOW_UP_NEEDED: "warn",
  CALLBACK_REQUESTED: "warn",
  DO_NOT_CALL: "crit",
  APPROVED: "ok",
  REJECTED: "neutral",
};

export function useAiCallCustomerDetail(id: string | null) {
  return useQuery({
    queryKey: ["ai-call-customer", id],
    queryFn: () => api<AiCallCustomerDetail>(`/api/ai-call-customers/${id}`),
    enabled: !!id,
    refetchInterval: (q) => (q.state.data && ["QUEUED", "CALLING"].includes(q.state.data.customer.stage) ? 4000 : false),
  });
}

/** WhatsApp templates for the follow-up template picker (existing endpoint). */
export function useWhatsAppTemplateOptions(enabled: boolean) {
  return useQuery({
    queryKey: ["whatsapp-templates"],
    queryFn: () =>
      api<{ items: { id: string; name: string; providerTemplateName: string | null }[] }>("/api/whatsapp/templates"),
    enabled,
    staleTime: 60_000,
  });
}

/** Save the sample .xlsx (binary, so a plain authenticated fetch rather than api()). */
export async function downloadSample() {
  const token = getAccessToken();
  const res = await fetch("/api/ai-call-customers/sample", {
    credentials: "include",
    headers: token ? { Authorization: `Bearer ${token}` } : {},
  });
  if (!res.ok) throw new Error(`Download failed (${res.status})`);
  saveFile(await res.blob(), "sample-ai-call-customers.xlsx");
}

/** The list as a CSV file, with the filters and the search the page has now (every page of it). */
export async function exportCustomers(params: URLSearchParams) {
  const res = await apiResponse(`/api/ai-call-customers/export?${params}`);
  if (!res.ok) throw new Error(t("contacts.exportFailedBody"));
  saveFile(await res.blob(), /filename="([^"]+)"/.exec(res.headers.get("content-disposition") ?? "")?.[1] ?? "voicecall-contacts.csv");
}

function saveFile(blob: Blob, name: string) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
}

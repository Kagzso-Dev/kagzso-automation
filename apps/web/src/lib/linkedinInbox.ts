// Automation → LinkedIn Inbox (ENABLE_AUTOMATION + ENABLE_LINKEDIN_INBOX). Read from GET
// /api/automation/linkedin-inbox/config: 404 (flag off), 403, any other error, loading, or an API without the
// endpoint all count as OFF — then there is no menu item, no button on the LinkedIn Automation page, and the address
// goes to the Dashboard. Admins and editors.

import { useQuery } from "@tanstack/react-query";
import { api } from "./api";

export const LINKEDIN_INBOX_API = "/api/automation/linkedin-inbox";
export const LINKEDIN_INBOX_PATH = "/automation/linkedin-inbox";

export type ConnectionStatus = "connected" | "not_connected" | "request_pending" | "unknown";
export type MessageStatus = "queued" | "sent" | "skipped" | "failed" | "replied";
export type ActionKind = "dm" | "request";
export type ActionStatus = "waiting" | "queued" | "in_progress" | "sent" | "skipped" | "failed";
type Limit = { default: number; min: number; max: number };

export interface LinkedInInboxConfig {
  enabled: true;
  fullAutoAvailable: boolean;
  fullAutoWarning: string;
  limits: { dailyDmCap: Limit; dailyRequestCap: Limit; weeklyRequestCap: Limit; gapMinSeconds: Limit; gapMaxSeconds: Limit };
  noteMax: number;
  maxMediaPerTemplate: number;
  maxConsecutiveFailures: number;
  queueMaxContacts: number;
  media: { image: { maxBytes: number; types: string[] }; video: { maxBytes: number; types: string[] } };
  variables: string[];
}

export const LINKEDIN_INBOX_CONFIG_KEY = ["automation", "linkedin-inbox", "config"] as const;

/** On only with both flags. `allowed` false = never asks the API. */
export function useLinkedInInbox(allowed: boolean): { loading: boolean; enabled: boolean; config: LinkedInInboxConfig | null } {
  const q = useQuery({
    queryKey: LINKEDIN_INBOX_CONFIG_KEY,
    queryFn: () => api<LinkedInInboxConfig>(`${LINKEDIN_INBOX_API}/config`).catch(() => null),
    enabled: allowed,
    retry: false,
    staleTime: 5 * 60_000,
  });
  const config = allowed && q.data?.enabled === true ? q.data : null;
  return { loading: allowed && q.isLoading, enabled: !!config, config };
}

/** The menu item: under Automation, right below "LinkedIn Automation", with the LinkedIn mark. */
export const LINKEDIN_INBOX_NAV_ITEM = { to: LINKEDIN_INBOX_PATH, label: "LinkedIn Inbox", icon: "inbox" as const, brand: "linkedin" as const };

/** Flag on: the item goes right after LinkedIn Automation (at the end if that isn't there). Off: `group` untouched. */
export function withLinkedInInboxItem<G extends { items: readonly { to: string }[] }>(group: G, on: boolean): G {
  if (!on) return group;
  const items = [...group.items];
  const at = items.findIndex((i) => i.to === "/automation/linkedin");
  items.splice(at < 0 ? items.length : at + 1, 0, LINKEDIN_INBOX_NAV_ITEM);
  return { ...group, items } as G;
}

/* ------------------------------------------------------------------ API shapes */

export interface InboxSettings {
  mode: "assisted" | "full_auto";
  savedMode: "assisted" | "full_auto";
  dailyDmCap: number;
  dailyRequestCap: number;
  weeklyRequestCap: number;
  gapMinSeconds: number;
  gapMaxSeconds: number;
  startTime: string;
  endTime: string;
  timezone: string;
  startDate: string | null;
  endDate: string | null;
  paused: boolean;
  pauseReason: string | null;
  pausedAt: string | null;
  consecutiveFailures: number;
  nextActionAt: string | null;
  fullAutoConsent: { email: string | null; at: string } | null;
}

export type Gate =
  | { ok: true; kinds: ActionKind[] }
  | { ok: false; reason: "paused" | "before_start_date" | "after_end_date" | "outside_hours" | "gap" | "caps_reached"; message: string; until: string | null };

export interface InboxStats {
  sentToday: number;
  dmToday: number;
  requestsToday: number;
  requestsThisWeek: number;
  remainingToday: { dm: number; request: number };
  caps: { dailyDm: number; dailyRequest: number; weeklyRequest: number };
  queued: number;
  waiting: number;
  failed: number;
  replied: number;
  requestsPending: number;
  contacts: number;
}

export interface InboxOverview {
  settings: InboxSettings;
  stats: InboxStats;
  gate: Gate;
  runner: { keyActive: boolean; keyExpiresAt: string | null; seenAt: string | null; loggedIn: boolean } | null;
}

export interface InboxMedia {
  id: string;
  kind: "image" | "video";
  mimeType: string;
  filename: string;
  sizeBytes: number;
}

export interface InboxTemplate {
  id: string;
  name: string;
  body: string;
  connectionNote: string | null;
  createdByEmail: string;
  createdAt: string;
  updatedAt: string;
  media: InboxMedia[];
}

export interface InboxContact {
  id: string;
  profileUrl: string;
  firstName: string | null;
  lastName: string | null;
  email: string | null;
  company: string | null;
  position: string | null;
  connectedOn: string | null;
  source: string;
  isBusiness: boolean;
  connectionStatus: ConnectionStatus;
  messageStatus: MessageStatus | null;
  lastError: string | null;
  lastActionAt: string | null;
  requestSentAt: string | null;
  connectedAt: string | null;
  repliedAt: string | null;
  createdAt: string;
}

export interface Page<T> {
  items: T[];
  total: number;
  page: number;
  pageSize: number;
}

export interface InboxCard {
  actionId: string;
  kind: ActionKind;
  contact: { id: string; name: string; firstName: string | null; lastName: string | null; company: string | null; position: string | null; profileUrl: string; connectionStatus: ConnectionStatus };
  template: { id: string; name: string };
  message: string;
  note: string | null;
  missing: string[];
  media: InboxMedia[];
  openUrl: string;
}

export interface InboxAction {
  id: string;
  contactId: string;
  templateId: string;
  kind: ActionKind;
  status: ActionStatus;
  mode: "assisted" | "full_auto" | null;
  contactName: string;
  profileUrl: string;
  templateName: string;
  messageText: string | null;
  error: string | null;
  queuedAt: string;
  doneAt: string | null;
  doneByEmail: string | null;
  updatedAt: string;
}

export interface ImportResult {
  source: "connections" | "csv" | "xlsx";
  totalRows: number;
  invalidUrl: number;
  duplicatesInFile: number;
  skippedOverLimit: number;
  created: number;
  updated: number;
  unchanged: number;
  nowConnected: number;
}

export interface QueueResult {
  queuedDm: number;
  queuedRequest: number;
  waiting: number;
  skipped: { replied: number; already_sent: number; already_queued: number; request_pending: number; not_found: number };
}

export const CONNECTION_LABEL: Record<ConnectionStatus, string> = {
  connected: "Connected",
  not_connected: "Not connected",
  request_pending: "Request pending",
  unknown: "Unknown",
};

export const MESSAGE_LABEL: Record<MessageStatus, string> = { queued: "Queued", sent: "Sent", skipped: "Skipped", failed: "Failed", replied: "Replied" };

export const ACTION_LABEL: Record<ActionStatus, string> = {
  waiting: "Waiting for acceptance",
  queued: "Queued",
  in_progress: "Open",
  sent: "Sent",
  skipped: "Skipped",
  failed: "Failed",
};

export const contactName = (c: Pick<InboxContact, "firstName" | "lastName" | "profileUrl">) =>
  [c.firstName, c.lastName].filter(Boolean).join(" ").trim() || c.profileUrl.replace(/^https:\/\/www\.linkedin\.com\//, "");

export function queueResultText(r: QueueResult): string {
  const parts: string[] = [];
  if (r.queuedDm) parts.push(`${r.queuedDm} message${r.queuedDm === 1 ? "" : "s"}`);
  if (r.queuedRequest) parts.push(`${r.queuedRequest} connection request${r.queuedRequest === 1 ? "" : "s"}`);
  if (r.waiting) parts.push(`${r.waiting} waiting for acceptance`);
  const s = r.skipped;
  const skipped = [
    s.already_sent && `${s.already_sent} already sent`,
    s.already_queued && `${s.already_queued} already queued`,
    s.replied && `${s.replied} replied`,
    s.request_pending && `${s.request_pending} request pending`,
    s.not_found && `${s.not_found} not found`,
  ].filter(Boolean);
  return `${parts.length ? `Queued: ${parts.join(", ")}.` : "Nothing new queued."}${skipped.length ? ` Skipped: ${skipped.join(", ")}.` : ""}`;
}

/** "1:05", "45 s" until `iso`. */
export function waitText(iso: string | null, now = Date.now()): string {
  if (!iso) return "";
  const s = Math.max(0, Math.ceil((new Date(iso).getTime() - now) / 1000));
  if (s < 60) return `${s} s`;
  if (s < 3600) return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
  return `${Math.floor(s / 3600)} h ${Math.floor((s % 3600) / 60)} min`;
}

export const mb = (bytes: number) => `${(bytes / (1024 * 1024)).toFixed(bytes < 1024 * 1024 ? 2 : 1)} MB`;

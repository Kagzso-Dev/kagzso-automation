// LinkedIn Automation → "Inbox" tab visibility (LINKEDIN_INBOX_TAB_VISIBLE, default true). UI only.
//
// Wraps useLinkedInInbox: when the Inbox is on (ENABLE_LINKEDIN_INBOX) but GET /api/automation/linkedin-inbox-tab says
// { visible: false }, the page behaves as if the Inbox were off (no tabs, campaigns page) and `hidden` is true so the
// page can send ?tab=inbox back to /automation/linkedin. Any error, or an API without the endpoint, counts as VISIBLE,
// so nothing changes unless the switch is set to false. Changes no Inbox or Run DM behaviour.

import { useQuery } from "@tanstack/react-query";
import { api } from "./api";
import { useLinkedInInbox, type LinkedInInboxConfig } from "./linkedinInbox";

export const LINKEDIN_INBOX_TAB_API = "/api/automation/linkedin-inbox-tab";
export const LINKEDIN_INBOX_TAB_KEY = ["automation", "linkedin-inbox-tab"] as const;

export function useLinkedInInboxTab(allowed: boolean): {
  loading: boolean;
  enabled: boolean;
  config: LinkedInInboxConfig | null;
  hidden: boolean;
} {
  const inbox = useLinkedInInbox(allowed);
  const q = useQuery({
    queryKey: LINKEDIN_INBOX_TAB_KEY,
    queryFn: () => api<{ visible: boolean }>(LINKEDIN_INBOX_TAB_API).catch(() => ({ visible: true })),
    enabled: allowed && inbox.enabled,
    retry: false,
    staleTime: 5 * 60_000,
  });
  const loading = inbox.loading || (allowed && inbox.enabled && q.isLoading);
  const hidden = inbox.enabled && !loading && q.data?.visible === false;
  const config = hidden ? null : inbox.config;
  return { loading, enabled: !!config, config, hidden };
}

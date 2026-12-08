import type { QueryClient } from "@tanstack/react-query";
import type { ContactStatsChannel } from "@dispatch/shared";

/** One query per channel, never shared with the page's list query, so search and filters never touch it. */
export const contactStatsQuery = (channel: ContactStatsChannel) => ["contact-stats", channel] as const;

/** Refresh one page's stats bar (only that channel's). Call after adding, editing, deleting, importing, scheduling. */
export function refreshContactStats(qc: QueryClient, channel: ContactStatsChannel): void {
  void qc.invalidateQueries({ queryKey: contactStatsQuery(channel) });
}

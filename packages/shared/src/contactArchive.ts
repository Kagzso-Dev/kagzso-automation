/**
 * Auto-remove finished contacts (migration 0048): an archive, never a delete. A schedule whose
 * "Remove contact from list after send" switch is on archives the contact after a successful send
 * (calls: after an Interested / Not interested result). Archived contacts leave the Contacts lists,
 * the Total count and the schedule runs; the "already sent", unsubscribe / do-not-call and import
 * duplicate checks still see them, so nothing is sent twice. Restore brings one back.
 */
export const ARCHIVE_REASONS = ["sent", "interested", "not_interested"] as const;
export type ArchiveReason = (typeof ARCHIVE_REASONS)[number];

/** The status-filter value each Contacts page uses for "Archived". */
export const ARCHIVED_FILTER = "ARCHIVED";

export const ARCHIVE_REASON_LABELS: Record<ArchiveReason, string> = {
  sent: "Sent",
  interested: "Interested",
  not_interested: "Not interested",
};

export function archiveReasonLabel(reason: string | null | undefined): string {
  return reason && reason in ARCHIVE_REASON_LABELS ? ARCHIVE_REASON_LABELS[reason as ArchiveReason] : "Archived";
}

/** Calls: only a final answer archives. Not answered, busy, call back, failed, … stay so the next run retries them. */
export function archiveReasonForCallStage(stage: string | null | undefined): ArchiveReason | null {
  if (stage === "INTERESTED") return "interested";
  if (stage === "NOT_INTERESTED") return "not_interested";
  return null;
}

/** The schedule card's switch label. */
export function removeAfterSendLabel(isCalls: boolean): string {
  return isCalls ? "Remove contact after Interested / Not interested" : "Remove contact from list after send";
}

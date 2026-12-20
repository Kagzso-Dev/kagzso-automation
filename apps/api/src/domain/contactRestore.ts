// Restored contacts come FIRST (migration 0064): the one place that says what a restore writes and how a list with
// restored rows is ordered. Used by Email Contacts, WhatsApp Contacts, Voicecall Contact, the lists' members and the
// WhatsApp / Email follow-ups.
//
// restoredAt = when the row last came back: from Restore (archive), from Deleted (leads), or from an opt-out that was
// lifted. createdAt never changes. NULL = never restored, so a list without restored rows is ordered exactly as before.
// The position in a list is the later of the two dates, newest first: a restored contact is on top until something newer
// is added or restored. Contacts restored together share one time and keep the order they had.

/** What every restore from the archive (0048) writes. `at`: one time for a whole bulk restore. */
export const restoredFromArchive = (at = new Date()) => ({ archivedAt: null, archiveReason: null, restoredAt: at });

const OPTED_OUT = new Set(["UNSUBSCRIBED", "BLOCKED", "BOUNCED", "COMPLAINED"]);
/** A status set by hand: an opted-out contact made Active again counts as restored; any other change writes nothing. */
export const restoredByStatus = (before: string, after: string | undefined) =>
  after === "ACTIVE" && OPTED_OUT.has(before) ? { restoredAt: new Date() } : {};

/* ------------------------------------------------------------------ the order */

interface Row {
  id: string;
  createdAt: Date;
  restoredAt?: Date | null;
}
const positionOf = (r: Row) => Math.max(r.createdAt.getTime(), r.restoredAt?.getTime() ?? 0);

/** The order as a comparison, for rows already in memory. */
export const byRestoredFirst = (a: Row, b: Row) =>
  positionOf(b) - positionOf(a) || b.createdAt.getTime() - a.createdAt.getTime() || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0);

type Desc = { createdAt: "desc" } | { id: "desc" };
const NEWEST_FIRST: Desc[] = [{ createdAt: "desc" }, { id: "desc" }];
const RESTORED_LAST_FIRST: ({ restoredAt: "desc" } | Desc)[] = [{ restoredAt: "desc" }, ...NEWEST_FIRST];

/**
 * One page of a list in that order. Prisma can't sort by COALESCE(restoredAt, createdAt), so the restored and the other
 * rows are read apart, each with its own sort, and merged. Reads no more restored rows than the page reaches down to.
 * `find` adds `where` to the list's own filters (search, status, …), so a restored row is found and counted like any other.
 */
export async function restoredFirstPage<T extends Row>(
  { skip, take }: { skip: number; take: number },
  find: (q: { where: { restoredAt: { not: null } | null }; orderBy: ({ restoredAt: "desc" } | Desc)[]; skip: number; take: number }) => Promise<T[]>,
): Promise<T[]> {
  const restored = await find({ where: { restoredAt: { not: null } }, orderBy: RESTORED_LAST_FIRST, skip: 0, take: skip + take });
  // The other rows before `from` are all on earlier pages, wherever the restored ones fall between them.
  const from = Math.max(0, skip - restored.length);
  const others = await find({ where: { restoredAt: null }, orderBy: NEWEST_FIRST, skip: from, take: skip + take - from });
  return [...restored, ...others].sort(byRestoredFirst).slice(skip - from, skip - from + take);
}

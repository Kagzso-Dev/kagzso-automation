// Contacts → Import file (csv / xlsx / pdf), run as a `csv-import` queue job. Import = upsert on
// email (design §13). Only the first IMPORT_MAX_ROWS data rows of a file are imported; the rest
// are counted (skippedOverLimit) for the Contacts page summary, never dropped silently.

import { industryUpdate, joinName, nameUpdate, normalizeMadamDeep, normalizeMadamIn, skipReasons, type SkippedRow } from "@dispatch/shared";
import { logger } from "../logger.js";
import { prisma } from "../prisma.js";
import { checkEmailDomain, loadDomainPolicy } from "../domain/sendingDomainPolicy.js";
import { parseContactFile } from "../domain/contactImport.js";
import { genderForWrite, knownGuesses, pickedInPreview } from "../domain/genderGuess.js";
import { IMPORT_MAX_ROWS, type ImportLimit } from "../domain/importLimit.js";
import { isHardStopEnabled } from "../config/hardStop.js";
import { HARD_STOP_IMPORT_BATCH, recordImportRowsNotImported, stopAllSince } from "../domain/hardStop.js";
import type { ContactImportJob } from "./queues.js";

/**
 * The job's result, read by GET /api/contacts/import/:jobId.
 * created + updated + duplicates + alreadyArchived + failed = selectedRows.
 */
export interface ContactImportResult extends ImportLimit {
  /** New contacts. */
  created: number;
  /** Contacts that were already saved, updated from the file. */
  updated: number;
  /** Rows repeating an email from an earlier row of the file. Applied to that contact, as before. */
  duplicates: number;
  /**
   * Rows whose email belongs to a contact "Remove contact from list after send" archived (0048): skipped, never
   * re-added to the list or updated, so it is never sent again. Restore brings one back.
   */
  alreadyArchived: number;
  /** Rows without a usable email address. */
  skipped: number;
  /** Rows whose email domain is not on the approved sending list (BLOCKLIST mode: is on the blocked list). */
  rejectedDomain: number;
  /** skipped + rejectedDomain: rows not imported. */
  failed: number;
  /** Selected rows that had an email address. */
  total: number;
  /** Only when Settings → Domain mode is BLOCKLIST (ENABLE_DOMAIN_BLOCKLIST), so the summary says "blocked domain". */
  domainMode?: "BLOCKLIST";
  /** Only when a Stop all (ENABLE_HARD_STOP) stopped this import: the rows after the batch being written were not imported. */
  hardStop?: { reason: string; notImported: number };
  /** The rows without a usable email, with the reason (the first 200). */
  skippedRows?: SkippedRow[];
}

export async function processContactImport(
  payload: Record<string, unknown>,
  maxRows: number = IMPORT_MAX_ROWS,
): Promise<ContactImportResult> {
  const job = payload as unknown as ContactImportJob;
  // A big file was read by the API already (only its first rows are here); a small one is read now.
  const { contacts, noEmail, limit, skipped: skippedRows = [] } =
    job.parsed ?? (await parseContactFile(Buffer.from(job.fileBase64 ?? "", "base64"), job.format, maxRows, job.columns));
  // Approved list (default) or, in BLOCKLIST mode, the blocked list — read when the job runs (sendingDomainPolicy).
  const domainPolicy = await loadDomainPolicy();

  let created = 0;
  let updated = 0;
  let duplicates = 0;
  let skipped = noEmail; // no usable email address
  let rejectedDomain = 0; // email domain not on the approved list
  const seen = new Set<string>();
  const archivedEmails = new Set<string>(); // archived (0048): every row with one of these is "already archived"
  let alreadyArchived = 0;
  // Hard stop (ENABLE_HARD_STOP): before each batch of HARD_STOP_IMPORT_BATCH rows, a Stop all applied since this
  // import started ends it. The batch being written finishes; the rest are recorded for the cancelled-rows CSV.
  const hardStop = isHardStopEnabled();
  const startedAt = new Date();
  let index = 0;
  let stoppedBy: ContactImportResult["hardStop"];
  const known = await knownGuesses(contacts.map((c) => joinName(c.firstName, c.lastName)));
  for (const file of contacts) {
    const row = { ...file, firstName: normalizeMadamIn(file.firstName), lastName: normalizeMadamIn(file.lastName) };
    if (hardStop && index > 0 && index % HARD_STOP_IMPORT_BATCH === 0) {
      const stop = await stopAllSince(startedAt);
      if (stop) {
        const rest = contacts.slice(index);
        await recordImportRowsNotImported(stop, job.filename, rest);
        stoppedBy = { reason: stop.reason, notImported: rest.length };
        logger.info({ format: job.format, imported: index, notImported: rest.length }, "contact import stopped by a hard stop");
        break;
      }
    }
    index++;
    const email = row.email.toLowerCase().trim();
    if (!email || !email.includes("@")) {
      skipped++;
      continue;
    }
    const verdict = checkEmailDomain(email, domainPolicy);
    if (!verdict.ok) {
      if (verdict.reason === "invalid") skipped++; // BLOCKLIST only: not a usable address
      else rejectedDomain++;
      continue;
    }
    const data = {
      phone: row.phone || undefined,
      businessName: row.businessName || undefined,
      customFields: normalizeMadamDeep(row.customFields),
    };
    if (archivedEmails.has(email)) {
      alreadyArchived++;
      continue;
    }
    const repeated = seen.has(email);
    seen.add(email);
    const existing = await prisma.contact.findUnique({ where: { email }, select: { id: true, archivedAt: true, firstName: true, lastName: true, industry: true, businessName: true, gender: true, genderSource: true, genderConfidence: true } });
    if (existing?.archivedAt) {
      archivedEmails.add(email);
      alreadyArchived++;
      continue;
    }
    const name = { firstName: existing?.firstName, lastName: existing?.lastName, ...nameUpdate(existing, row) };
    // Picked in the preview, else the file's gender column, else guessed from the name (now or by the worker).
    const gender = genderForWrite({
      saved: existing ? { ...existing, name: joinName(existing.firstName, existing.lastName) } : null,
      name: joinName(name.firstName, name.lastName),
      picked: pickedInPreview(job.genders, email),
      file: row.gender,
      known,
    });
    const contact = await prisma.contact.upsert({
      where: { email },
      create: { email, ...data, ...industryUpdate(null, row.industry), ...nameUpdate(null, row), ...gender },
      update: { ...data, ...industryUpdate(existing, row.industry), ...nameUpdate(existing, row), ...gender }, // a blank name never replaces a saved one; import = upsert on email (design §13)
    });
    if (repeated) duplicates++;
    else if (existing) updated++;
    else created++;
    if (job.listId) {
      await prisma.listMembership.upsert({
        where: { listId_contactId: { listId: job.listId, contactId: contact.id } },
        create: { listId: job.listId, contactId: contact.id },
        update: {},
      });
    }
  }
  const result: ContactImportResult = {
    ...limit,
    created,
    updated,
    duplicates,
    alreadyArchived,
    skipped,
    rejectedDomain,
    failed: skipped + rejectedDomain,
    total: contacts.length,
    ...(domainPolicy.mode === "BLOCKLIST" ? { domainMode: "BLOCKLIST" as const } : {}),
    ...(stoppedBy ? { hardStop: stoppedBy } : {}),
    ...(skippedRows.length ? { skippedRows: skippedRows.slice(0, 200) } : {}),
  };
  const { skippedRows: _rows, ...counts } = result; // the log gets the reasons, never the names
  logger.info({ format: job.format, ...counts, skipReasons: skipReasons(skippedRows) }, "contact import complete");
  return result;
}

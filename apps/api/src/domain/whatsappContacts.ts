// WhatsApp Contacts: saving an imported file and exporting the list. A contact is found by its number with the country
// code, so an import never creates a second one. Names follow the shared rules (@dispatch/shared contactFields.ts).

import { cleanText, displayName, headingKey, industryUpdate, joinName, nameUpdate, normalizeMadamIn, skipReasons, spreadsheetPhone, type ImportGenders } from "@dispatch/shared";
import { logger } from "../logger.js";
import { prisma } from "../prisma.js";
import { csvCell } from "./csv.js";
import { genderForWrite, knownGuesses, pickedInPreview, type GenderFields } from "./genderGuess.js";
import type { WhatsAppContactFileRead } from "./whatsappImport.js";

export interface WhatsAppImportCounts {
  created: number;
  /** Rows of contacts that were already saved. */
  updated: number;
  /** Of `updated`: nothing in the file was different, so nothing was written. */
  unchanged: number;
  /** Of `unchanged`: our own export was imported back and the name in it was only the WhatsApp profile name. */
  profileNameOnly: number;
  /** A number repeated in the file: applied to that contact. */
  duplicates: number;
  /** Archived by "Remove contact from list after send" (0048): skipped, never re-added or updated, never re-sent. */
  alreadyArchived: number;
}

const SAVED = { id: true, archivedAt: true, firstName: true, lastName: true, industry: true, businessName: true, gender: true, genderSource: true, genderConfidence: true } as const;

/** The name WhatsApp sent with each number's latest message. */
async function profileNames(phones: string[]): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  if (!phones.length) return out;
  const rows = await prisma.whatsAppInboundMessage.findMany({
    where: { phone: { in: phones }, profileName: { not: null } },
    orderBy: { sentAt: "desc" },
    distinct: ["phone"],
    select: { phone: true, profileName: true },
  });
  for (const r of rows) if (r.profileName && !out.has(r.phone)) out.set(r.phone, r.profileName);
  return out;
}

/** Our own export: exactly the columns Name and Phone. */
const isOwnExport = (headers: string[]) => headers.length === 2 && ["name", "phone"].every((k) => headers.some((h) => headingKey(h) === k));

/** `genders`: picked by hand in the preview, by phone. Other contacts: the file's gender column, else guessed from the name. */
export async function saveWhatsAppImport(read: WhatsAppContactFileRead, genders?: ImportGenders | null): Promise<WhatsAppImportCounts> {
  const out: WhatsAppImportCounts = { created: 0, updated: 0, unchanged: 0, profileNameOnly: 0, duplicates: 0, alreadyArchived: 0 };
  const ownExport = isOwnExport(read.headers);
  const archived = new Set<string>();
  const seen = new Set<string>();
  const known = await knownGuesses(read.contacts.map((c) => joinName(c.firstName, c.lastName)));
  for (const file of read.contacts) {
    const row = { ...file, firstName: normalizeMadamIn(file.firstName), lastName: normalizeMadamIn(file.lastName) };
    if (archived.has(row.phone)) {
      out.alreadyArchived++;
      continue;
    }
    const repeated = seen.has(row.phone);
    seen.add(row.phone);
    const saved = await prisma.whatsAppContact.findUnique({ where: { phone: row.phone }, select: SAVED });
    if (saved?.archivedAt) {
      archived.add(row.phone);
      out.alreadyArchived++;
      continue;
    }
    let change: { firstName?: string | null; lastName?: string | null; industry?: string; businessName?: string } & Partial<GenderFields> = {
      ...nameUpdate(saved, row),
      ...(row.businessName && row.businessName !== saved?.businessName ? { businessName: row.businessName } : {}),
      ...industryUpdate(saved, row.industry),
    };
    let profileOnly = false;
    if (ownExport && saved && !joinName(saved.firstName, saved.lastName) && Object.keys(change).length) {
      // The export shows the WhatsApp profile name where none is saved. Importing it back must not turn it into a saved name.
      const profile = (await profileNames([row.phone])).get(row.phone);
      if (profile && cleanText(profile) === joinName(row.firstName, row.lastName)) {
        profileOnly = true;
        change = {};
      }
    }
    const name = { firstName: saved?.firstName, lastName: saved?.lastName, ...change };
    const gender = genderForWrite({
      saved: saved ? { ...saved, name: joinName(saved.firstName, saved.lastName) } : null,
      name: joinName(name.firstName, name.lastName),
      picked: pickedInPreview(genders, row.phone),
      file: row.gender,
      known,
    });
    if (!saved || Object.entries(gender).some(([k, v]) => saved[k as keyof GenderFields] !== v)) change = { ...change, ...gender };
    if (!saved || Object.keys(change).length) {
      await prisma.whatsAppContact.upsert({ where: { phone: row.phone }, create: { phone: row.phone, ...change }, update: change });
    }
    if (repeated) out.duplicates++;
    else if (!saved) out.created++;
    else {
      out.updated++;
      if (!Object.keys(change).length) out.unchanged++;
      if (profileOnly) out.profileNameOnly++;
    }
  }
  logger.info({ ...read.limit, ...out, skipped: read.skipped.length, skipReasons: skipReasons(read.skipped) }, "whatsapp contacts imported");
  return out;
}

/** Text a spreadsheet would run as a formula gets a leading ' (the import takes it off again). */
export const safe = (v: string) => (/^[=+\-@]/.test(v) ? `'${v}` : v);

const EXPORT_BATCH = 1000;

/**
 * Every WhatsApp contact as a CSV with the columns Name and Phone. The name is the saved one; the WhatsApp profile name
 * only where none is saved. UTF-8 with BOM, so Excel shows Tamil and emojis. Archived contacts are left out, as in the list.
 */
export async function* exportWhatsAppContacts(): AsyncGenerator<string> {
  yield "﻿Name,Phone\r\n";
  let cursor: string | undefined;
  for (;;) {
    const rows = await prisma.whatsAppContact.findMany({
      where: { archivedAt: null },
      orderBy: { id: "asc" },
      take: EXPORT_BATCH,
      ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
      select: { id: true, phone: true, firstName: true, lastName: true },
    });
    if (!rows.length) return;
    const profiles = await profileNames(rows.filter((r) => !joinName(r.firstName, r.lastName)).map((r) => r.phone));
    yield rows.map((r) => `${csvCell(safe(displayName(r, profiles.get(r.phone))))},${csvCell(spreadsheetPhone(r.phone))}\r\n`).join("");
    cursor = rows.at(-1)!.id;
    if (rows.length < EXPORT_BATCH) return;
  }
}

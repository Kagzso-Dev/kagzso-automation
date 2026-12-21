// AI Call Customers: saved customers for AI voice calls (Contacts page → "AI
// Call Customers" tab). Isolated from the email Contact table and from
// WhatsApp contacts: nothing here reads or writes them. Phones are stored as
// E.164 via the shared normalizePhoneE164 (+91 default) and deduped on it.
//
// Each language has its own customer list (the `language` column, English by
// default). The same number may be in each language's list (once per list); its
// calls, follow-ups and recordings stay with that list's row. The do-not-call list
// is shared: a number marked in one list is never called from any list.

import { Prisma, type AiCallCustomer, type AiCallCustomerStage } from "@prisma/client";
import {
  AI_CALL_LANGUAGE_NAMES,
  checkAiCallCustomerRow,
  DEFAULT_AI_CALL_LANGUAGE,
  FOLLOW_UP_STAGES,
  maskPhone,
  parseOptIn,
  archivedDuplicateOf,
  type AiCallCustomerInput,
  type ArchivedDuplicateDetails,
  type AiCallLanguage,
  type AiCallStage,
  cleanIndustry,
  cleanName,
  displayIndustry,
  normalizeMadamIn,
  skipReasons,
  spreadsheetPhone,
  AI_CALL_CONTACT_GENDER_LABELS,
  AI_CALL_STAGE_LABELS,
} from "@dispatch/shared";
import { prisma } from "../prisma.js";
import { csvCell } from "./csv.js";
import { listSearchWhere, shownIndustry } from "./listSearch.js";
import { safe } from "./whatsappContacts.js";
import { genderForWrite, knownGuesses, pickedIfChanged } from "./genderGuess.js";
import { logger } from "../logger.js";
import { aiCallsConfig } from "../config/aiCalls.js";
import { DO_NOT_CALL_REMOVED, loadDoNotCallPhones, loadDoNotCallSources } from "./aiCalls.js";
import { asAiCallLanguage, listAiCallLanguages } from "./aiCallLanguages.js";
import { storedInsights } from "./aiCallInsights.js";
import { getNoAnswerRetry } from "./aiCallNoAnswerRetry.js";
import { restoreCallCustomer } from "./contactArchive.js";
import { restoredFirstPage } from "./contactRestore.js";
import { addCustomerEvent, cancelPendingFollowups, createFollowupDrafts, deliveryFor, POSITIVE_CANCEL_REASON } from "./aiCallFollowups.js";
import { automaticResults } from "./interestedLeads/autoTimeline.js";

export class CustomerError extends Error {
  constructor(
    public readonly status: number,
    message: string,
    /** Sent to the browser as the error's `details` (e.g. ArchivedDuplicateDetails). */
    public readonly details?: unknown,
  ) {
    super(message);
  }
}

const cc = () => aiCallsConfig.defaultCountryCode;
const isUniqueViolation = (err: unknown) =>
  err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002";

/** Validate + normalise one customer. Throws CustomerError(400) on a blocking problem. */
function cleanInput(input: AiCallCustomerInput) {
  const check = checkAiCallCustomerRow(input, cc());
  if (check.errors.length > 0 || !check.phone) throw new CustomerError(400, check.errors.join("; ") || "Invalid phone");
  return {
    customerName: normalizeMadamIn(input.customerName),
    phone: check.phone,
    // Absent = not sent: an edit keeps the saved value.
    ...(input.industry !== undefined ? { industry: input.industry } : {}),
    ...(input.businessName !== undefined ? { businessName: input.businessName } : {}),
    followUpDetail: normalizeMadamIn(input.followUpDetail),
    email: check.email,
    whatsappOptIn: input.whatsappOptIn,
  };
}

async function liveOrThrow(id: string): Promise<AiCallCustomer> {
  const c = await prisma.aiCallCustomer.findUnique({ where: { id } });
  if (!c || c.deletedAt) throw new CustomerError(404, "Customer not found");
  return c;
}

/**
 * The 409 for a number already in this language's list ("... already exists in the Tamil list"). Only this list
 * counts: the same number may be in every other list. Archived there: details name the customer to restore
 * (ArchivedDuplicateDetails), so the page can offer "Restore this customer".
 */
async function duplicateError(phone: string, language: AiCallLanguage): Promise<CustomerError> {
  const same = await prisma.aiCallCustomer.findFirst({ where: { activePhone: phone, language }, select: { id: true, archivedAt: true } });
  if (same?.archivedAt) {
    const details: ArchivedDuplicateDetails = { code: "ARCHIVED_DUPLICATE", customerId: same.id, language };
    return new CustomerError(
      409,
      `This number is in the ${AI_CALL_LANGUAGE_NAMES[language]} Call completed list (pick "Call completed" in the stage filter to bring it back)`,
      details,
    );
  }
  if (same) return new CustomerError(409, `A customer with this phone number already exists in the ${AI_CALL_LANGUAGE_NAMES[language]} list`);
  // Only until migration 0030 is applied: the database still allows a number in one list only.
  const other = await prisma.aiCallCustomer.findFirst({ where: { activePhone: phone }, select: { language: true } });
  return new CustomerError(
    409,
    other
      ? `A customer with this phone number already exists in the ${AI_CALL_LANGUAGE_NAMES[asAiCallLanguage(other.language)]} list ` +
          "(one number in several lists needs the database update: npm run prisma:deploy)"
      : "A customer with this phone number already exists",
  );
}

/* ------------------------------------------------------------------ create / update / delete */

export async function createCustomer(
  input: AiCallCustomerInput,
  actorEmail: string,
  language: AiCallLanguage = DEFAULT_AI_CALL_LANGUAGE,
): Promise<AiCallCustomer> {
  const data = cleanInput(input);
  const dnc = (await loadDoNotCallPhones(cc())).has(data.phone);
  try {
    const c = await prisma.aiCallCustomer.create({
      data: {
        ...data,
        ...genderForWrite({ name: data.customerName, picked: pickedIfChanged(input.gender, null), known: await knownGuesses([data.customerName]) }),
        // Only another language's customers carry the column value: English rows are written exactly as before.
        ...(language !== DEFAULT_AI_CALL_LANGUAGE ? { language } : {}),
        activePhone: data.phone,
        createdByEmail: actorEmail,
        ...(dnc ? { doNotCall: true, stage: "DO_NOT_CALL" as const } : {}),
      },
    });
    await addCustomerEvent({
      customerId: c.id,
      type: "created",
      stage: c.stage,
      detail: dnc ? "Added — number is already on the do-not-call list" : "Added manually",
      actorEmail,
    });
    logger.info({ customerId: c.id, phone: maskPhone(c.phone), language, by: actorEmail }, "ai call customer created");
    return c;
  } catch (err) {
    if (isUniqueViolation(err)) throw await duplicateError(data.phone, language);
    throw err;
  }
}

export async function updateCustomer(id: string, input: AiCallCustomerInput, actorEmail: string): Promise<AiCallCustomer> {
  const existing = await liveOrThrow(id);
  const data = cleanInput(input);
  if (existing.doNotCall && data.phone !== existing.phone) {
    throw new CustomerError(409, "This customer is on the do-not-call list — the phone number can't be changed");
  }
  try {
    const c = await prisma.aiCallCustomer.update({ where: { id }, data: {
        ...data,
        activePhone: data.phone,
        // Only a gender that was changed counts as picked; a new name drops the guess made for the old one.
        ...genderForWrite({
          saved: { ...existing, name: existing.customerName ?? "" },
          name: data.customerName,
          picked: pickedIfChanged(input.gender, existing.gender),
          known: await knownGuesses([data.customerName]),
        }),
      },
    });
    await addCustomerEvent({ customerId: id, type: "edited", actorEmail });
    if (existing.whatsappOptIn && !c.whatsappOptIn) {
      await prisma.aiCallFollowup.updateMany({
        where: { customerId: id, channel: "WHATSAPP", status: "PENDING_APPROVAL" },
        data: { status: "CANCELLED", error: "WhatsApp opt-in removed" },
      });
    }
    return c;
  } catch (err) {
    if (isUniqueViolation(err)) throw await duplicateError(data.phone, asAiCallLanguage(existing.language));
    throw err;
  }
}

/** Soft delete: the row stays (history, do-not-call) but leaves the list and frees its number. */
export async function softDeleteCustomers(ids: string[], actorEmail: string): Promise<number> {
  const rows = await prisma.aiCallCustomer.findMany({ where: { id: { in: ids }, deletedAt: null }, select: { id: true } });
  if (rows.length === 0) return 0;
  const live = rows.map((r) => r.id);
  await prisma.aiCallCustomer.updateMany({
    where: { id: { in: live }, deletedAt: null },
    data: { deletedAt: new Date(), activePhone: null },
  });
  await prisma.aiCallFollowup.updateMany({
    where: { customerId: { in: live }, status: "PENDING_APPROVAL" },
    data: { status: "CANCELLED", error: "Customer deleted" },
  });
  await prisma.aiCallCustomerEvent.createMany({
    data: live.map((customerId) => ({ customerId, type: "deleted", actorEmail })),
  });
  logger.info({ count: live.length, by: actorEmail }, "ai call customers soft-deleted");
  return live.length;
}

/**
 * Restore archived customers (0048) to their list, in the stage they had (archiving never changes the stage).
 * Customers not archived (already restored, never archived) or deleted are left alone: repeating it is harmless.
 * Returns the ids restored.
 */
export async function restoreCustomers(ids: string[], actorEmail: string): Promise<string[]> {
  const restored: string[] = [];
  const at = new Date(); // one time for all of them: they keep the order they had
  for (const id of [...new Set(ids)]) {
    if (!(await restoreCallCustomer(id, at))) continue;
    await addCustomerEvent({ customerId: id, type: "restored", detail: "Restored to the list", actorEmail });
    restored.push(id);
  }
  if (restored.length) logger.info({ count: restored.length, by: actorEmail }, "ai call customers restored from the archive");
  return restored;
}

/* ------------------------------------------------------------------ do not call: allow calls again (admin) */

const OPT_OUT_STATUS: Record<string, string> = {
  ACTIVE: "Unsubscribed", // an active email contact is on the list only through its unsubscribe record
  UNSUBSCRIBED: "Unsubscribed",
  BOUNCED: "Bounced",
  COMPLAINED: "Complained",
  BLOCKED: "Blocked",
};

/**
 * ADMIN "Allow calls again": lift Do not call for this customer's number, with a reason and the customer's consent
 * (checked by the route's input). Number-wide, like Do not call itself: every list's row with the number is cleared
 * (stage Do not call → Not called) and gets a timeline entry; older "do not call" call outcomes stop counting
 * (loadDoNotCallSources), while a new one blocks it again. Refused when the number is opted out on another channel
 * (email / WhatsApp): that opt-out is lifted on its own page, never here. Cancelled follow-ups are not restored.
 */
export async function removeDoNotCall(id: string, reason: string, actorEmail: string): Promise<AiCallCustomer> {
  const c = await liveOrThrow(id);
  if (!c.doNotCall) throw new CustomerError(409, "This customer is not on the do-not-call list");

  const sources = (await loadDoNotCallSources(cc())).get(c.phone) ?? [];
  const elsewhere = sources.filter((s) => s.kind === "email" || s.kind === "whatsapp");
  if (elsewhere.length) {
    const where = [...new Set(elsewhere.map((s) => `${s.kind === "email" ? "an email contact" : "a WhatsApp contact"} marked ${OPT_OUT_STATUS[s.status ?? ""] ?? s.status}`))];
    throw new CustomerError(
      409,
      `This number is also opted out on another channel (${where.join(", ")}). That can't be lifted here: ` +
        `change it on the ${elsewhere.some((s) => s.kind === "email") ? "Email Contacts" : "WhatsApp Contacts"} page first, only if the customer asked.`,
    );
  }

  // Every row with the number (other lists and deleted rows block it too). Only rows still Do not call are changed.
  const rows = await prisma.aiCallCustomer.findMany({ where: { phone: c.phone, doNotCall: true }, select: { id: true, stage: true } });
  const detail = `Removed from do-not-call by ${actorEmail}. Reason: ${reason}. The customer has consented to be called again.`;
  let changed = 0;
  const restoredAt = new Date(); // first in its list again (contactRestore.ts)
  for (const r of rows) {
    const stage = r.stage === "DO_NOT_CALL" ? ("NOT_CALLED" as const) : r.stage;
    const { count } = await prisma.aiCallCustomer.updateMany({
      where: { id: r.id, doNotCall: true },
      data: { doNotCall: false, stage, needsReview: false, noAnswerCount: 0, restoredAt },
    });
    if (!count) continue;
    changed++;
    await addCustomerEvent({ customerId: r.id, type: DO_NOT_CALL_REMOVED, stage, detail: r.id === id ? detail : `${detail} (lifted from the ${AI_CALL_LANGUAGE_NAMES[asAiCallLanguage(c.language)]} list)`, actorEmail });
  }
  if (!changed) throw new CustomerError(409, "This customer was changed a moment ago: reload and check its call detail");
  logger.info({ customerId: id, phone: maskPhone(c.phone), rows: changed, by: actorEmail }, "ai call customer: do not call removed by an admin");
  return liveOrThrow(id);
}

/* ------------------------------------------------------------------ stage (admin review) */

/**
 * Admin sets the stage (Approve / Reject / change). Do not call is permanent:
 * once set it can't be changed here. Follow-up stages create drafts (pending
 * approval); Not interested / Rejected cancel drafts still waiting.
 */
export async function setCustomerStage(
  id: string,
  stage: AiCallStage,
  actorEmail: string,
  note?: string,
): Promise<AiCallCustomer> {
  const c = await liveOrThrow(id);
  if (c.doNotCall) throw new CustomerError(409, "This customer is permanently on the do-not-call list");
  if (stage === "QUEUED" || stage === "CALLING") throw new CustomerError(400, "That stage is set by the dialler");

  const updated = await prisma.aiCallCustomer.update({
    where: { id },
    data: {
      stage,
      needsReview: false,
      ...(stage === "DO_NOT_CALL" ? { doNotCall: true } : {}),
      // No answer retry: an admin's stage change starts the no-answer count again (e.g. Not interested → Not called).
      ...(c.noAnswerCount > 0 ? { noAnswerCount: 0 } : {}),
    },
  });
  await addCustomerEvent({
    customerId: id,
    type: stage === "APPROVED" ? "approved" : stage === "REJECTED" ? "rejected" : "stage_changed",
    stage,
    detail: note ?? null,
    actorEmail,
  });
  if (stage === "DO_NOT_CALL") {
    await addCustomerEvent({ customerId: id, type: "do_not_call", stage, detail: "Marked Do not call by an admin", actorEmail });
    await cancelPendingFollowups(id, "marked do not call");
  } else if (stage === "NOT_INTERESTED" || stage === "REJECTED") {
    await cancelPendingFollowups(id, `marked ${stage === "REJECTED" ? "rejected" : "not interested"}`);
  } else if (stage === "INTERESTED" || stage === "APPROVED") {
    // Confirmed positive (a person set Interested, or approved): no automatic follow-ups — the
    // customer is handed to a person. Only drafts not yet approved are cancelled (kept, never
    // deleted); a manual "AI Call" / "Call selected" still works.
    await cancelPendingFollowups(id, POSITIVE_CANCEL_REASON);
  } else if (FOLLOW_UP_STAGES.includes(stage) || stage === "CALLBACK_REQUESTED") {
    await createFollowupDrafts(updated, stage, { actorEmail });
  }
  logger.info({ customerId: id, stage, by: actorEmail }, "ai call customer stage set");
  return updated;
}

/* ------------------------------------------------------------------ list */

export interface CustomerFilters {
  language?: AiCallLanguage;
  search?: string;
  gender?: string;
  stage?: AiCallCustomerStage;
  /** true = only the customers "Remove contact after Interested / Not interested" archived (0048). */
  archived?: boolean;
}

function customersWhere(q: CustomerFilters): Prisma.AiCallCustomerWhereInput {
  const language = q.language ?? DEFAULT_AI_CALL_LANGUAGE;
  // Archived customers (0048) are only listed under the "Archived" filter.
  const where: Prisma.AiCallCustomerWhereInput = { deletedAt: null, language, archivedAt: q.archived ? { not: null } : null };
  if (q.gender) where.gender = q.gender;
  if (q.stage) where.stage = q.stage;
  // Search box (domain/listSearch.ts): name, industry as shown, email, follow-up note and phone (with or without +91).
  const search = listSearchWhere<Prisma.AiCallCustomerWhereInput>(q.search, {
    text: ["customerName", shownIndustry(), "email", "followUpDetail"],
    phone: ["phone"],
  });
  if (search) where.AND = [search];
  return where;
}

const EXPORT_BATCH = 1000;

/**
 * The list as a CSV, with the page's filters and search: the headings the import reads back, then the stage and the date
 * added. UTF-8 with BOM, so Excel shows Tamil and Hindi.
 */
export async function* exportCustomers(q: CustomerFilters): AsyncGenerator<string> {
  yield "\uFEFFName,Gender,Phone,Industry,Email,Follow-up detail,WhatsApp opt-in,Call stage,Added\r\n";
  const where = customersWhere(q);
  let cursor: string | undefined;
  for (;;) {
    const rows = await prisma.aiCallCustomer.findMany({
      where,
      orderBy: { id: "asc" },
      take: EXPORT_BATCH,
      ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
      select: {
        id: true, customerName: true, gender: true, phone: true, industry: true, businessName: true, email: true, followUpDetail: true,
        whatsappOptIn: true, stage: true, createdAt: true,
      },
    });
    if (!rows.length) return;
    yield rows
      .map((c) =>
        [
          safe(c.customerName ?? ""),
          c.gender === "male" || c.gender === "female" ? AI_CALL_CONTACT_GENDER_LABELS[c.gender] : "",
          spreadsheetPhone(c.phone),
          safe(displayIndustry(c) ?? ""),
          safe(c.email ?? ""),
          safe(c.followUpDetail ?? ""),
          c.whatsappOptIn ? "Yes" : "No",
          AI_CALL_STAGE_LABELS[c.stage],
          c.createdAt.toISOString().slice(0, 10),
        ]
          .map(csvCell)
          .join(",") + "\r\n",
      )
      .join("");
    cursor = rows.at(-1)!.id;
    if (rows.length < EXPORT_BATCH) return;
  }
}

export async function listCustomers(q: CustomerFilters & { page: number; pageSize: number }) {
  const language = q.language ?? DEFAULT_AI_CALL_LANGUAGE;
  const where = customersWhere(q);
  const slice = { skip: (q.page - 1) * q.pageSize, take: q.pageSize };
  const [items, total] = await Promise.all([
    q.archived
      ? prisma.aiCallCustomer.findMany({ where, orderBy: { createdAt: "desc" }, ...slice })
      : restoredFirstPage(slice, ({ where: w, ...page }) => prisma.aiCallCustomer.findMany({ where: { ...where, ...w }, ...page })),
    prisma.aiCallCustomer.count({ where }),
  ]);
  // Do not call set in another language's list (deleted rows included: it is permanent): shown on this
  // list's row too, since that number is never called from any list.
  const elsewhere = items.length
    ? await prisma.aiCallCustomer.findMany({
        where: { phone: { in: items.map((c) => c.phone) }, doNotCall: true, language: { not: language } },
        orderBy: { createdAt: "asc" },
        select: { phone: true, language: true },
      })
    : [];
  const setIn = new Map<string, AiCallLanguage>();
  for (const r of elsewhere) if (!setIn.has(r.phone)) setIn.set(r.phone, asAiCallLanguage(r.language));
  const insight = await latestInsights(items.map((c) => c.id));
  return {
    // No answer retry: the limit for the badge ("No answer (1/3)"); 0 = retry off.
    noAnswerMax: (await getNoAnswerRetry()).maxAttempts,
    items: items.map((c) => ({
      ...c,
      doNotCallSetIn: c.doNotCall ? null : (setIn.get(c.phone) ?? null),
      // Shown beside the stage, never instead of it: the newest call that has insights (a call nobody answered is
      // no news about interest). Null = no AI Agent call with insights yet.
      lastInsight: insight.get(c.id) ?? null,
    })),
    total,
    page: q.page,
    pageSize: q.pageSize,
  };
}

/** Each customer's newest call with insights (sentiment, interest), by customer id. */
async function latestInsights(customerIds: string[]): Promise<Map<string, { sentiment: string | null; interest: string | null; at: string }>> {
  const out = new Map<string, { sentiment: string | null; interest: string | null; at: string }>();
  if (!customerIds.length) return out;
  const links = await prisma.aiCallCustomerCall.findMany({ where: { customerId: { in: customerIds } }, select: { customerId: true, logId: true } });
  if (!links.length) return out;
  const logs = await prisma.aiCallLog.findMany({
    where: { id: { in: links.map((l) => l.logId) }, insights: { not: Prisma.AnyNull } },
    orderBy: { createdAt: "desc" },
    select: { id: true, sentiment: true, insights: true, createdAt: true },
  });
  const customerOf = new Map(links.map((l) => [l.logId, l.customerId]));
  for (const l of logs) {
    const customerId = customerOf.get(l.id);
    const i = storedInsights(l.insights);
    if (!customerId || !i || out.has(customerId)) continue;
    out.set(customerId, { sentiment: l.sentiment ?? i.sentiment ?? null, interest: i.interest ?? null, at: l.createdAt.toISOString() });
  }
  return out;
}

/** Every live customer of one language's list, for the AI Call modal's "Saved customers" source. */
export async function callableCustomers(language: AiCallLanguage = DEFAULT_AI_CALL_LANGUAGE) {
  return restoredFirstPage({ skip: 0, take: 5000 }, ({ where, ...page }) =>
    prisma.aiCallCustomer.findMany({
      where: { deletedAt: null, archivedAt: null, language, ...where },
      ...page,
      select: { id: true, customerName: true, gender: true, genderSource: true, followUpDetail: true, phone: true, stage: true, doNotCall: true, createdAt: true, restoredAt: true },
    }),
  );
}

/* ------------------------------------------------------------------ import */

export interface ImportSummary {
  imported: number;
  skipped: number;
  duplicates: number;
  /** Already in this list but archived (0048): skipped, never re-added or re-called. */
  alreadyArchived: number;
  doNotCall: number;
  /** Saved customers that had no name and got the file's (nothing else of a saved customer is changed). */
  namesFilled?: number;
  problems: { row: number; errors: string[] }[];
}

/**
 * Bulk import (rows already mapped to fields by the browser). Only valid rows
 * are imported; a number that is already saved, or repeated in the file, is a
 * duplicate (first row wins). Numbers on the do-not-call list are imported as
 * Do not call so they are never dialled.
 */
export async function importCustomers(
  rows: {
    customerName?: string | null;
    gender?: string | null;
    /** Picked by a person in the preview: saved as manual, "Not specified" too. */
    genderEdited?: boolean;
    phone?: string | null;
    industry?: string | null;
    businessName?: string | null;
    followUpDetail?: string | null;
    email?: string | null;
    whatsappOptIn?: boolean | string | null;
  }[],
  actorEmail: string,
  language: AiCallLanguage = DEFAULT_AI_CALL_LANGUAGE,
): Promise<ImportSummary> {
  const summary: ImportSummary = { imported: 0, skipped: 0, duplicates: 0, alreadyArchived: 0, doNotCall: 0, problems: [] };
  const valid: { row: number; data: Prisma.AiCallCustomerCreateManyInput }[] = [];
  const seen = new Set<string>();
  const known = await knownGuesses(rows.map((r) => cleanName(r.customerName)));
  rows.forEach((r, i) => {
    const check = checkAiCallCustomerRow(r, cc());
    if (check.errors.length > 0 || !check.phone) {
      summary.skipped++;
      if (summary.problems.length < 200) summary.problems.push({ row: i + 1, errors: check.errors });
      return;
    }
    if (seen.has(check.phone)) {
      summary.duplicates++;
      if (summary.problems.length < 200) summary.problems.push({ row: i + 1, errors: ["Duplicate number in the file"] });
      return;
    }
    seen.add(check.phone);
    const text = (v: string | null | undefined, max: number) => (v ?? "").trim().slice(0, max) || null;
    const customerName = normalizeMadamIn(text(cleanName(r.customerName), 100));
    valid.push({
      row: i + 1,
      data: {
        customerName,
        ...genderForWrite({ name: customerName, picked: r.genderEdited ? (r.gender ?? "unspecified") : null, file: r.gender, known }),
        phone: check.phone,
        activePhone: check.phone,
        industry: text(cleanIndustry(r.industry), 160),
        businessName: text(r.businessName, 160),
        followUpDetail: normalizeMadamIn(text(r.followUpDetail, 500)),
        email: check.email,
        whatsappOptIn: typeof r.whatsappOptIn === "boolean" ? r.whatsappOptIn : parseOptIn(r.whatsappOptIn),
        createdByEmail: actorEmail,
        ...(language !== DEFAULT_AI_CALL_LANGUAGE ? { language } : {}),
      },
    });
  });

  // Already saved in this list (the same number may also be in another language's list). Archived ones keep their
  // number, so they are found here too and reported as "already archived".
  const existing = new Map(
    (
      await prisma.aiCallCustomer.findMany({
        where: { activePhone: { in: valid.map((v) => v.data.phone) }, language },
        select: { id: true, phone: true, archivedAt: true, customerName: true, gender: true, genderSource: true, genderConfidence: true },
      })
    ).map((c) => [c.phone, c] as const),
  );
  const dnc = await loadDoNotCallPhones(cc());
  for (const v of valid) {
    const saved = existing.get(v.data.phone);
    if (saved?.archivedAt) {
      summary.alreadyArchived++;
      if (summary.problems.length < 200) summary.problems.push({ row: v.row, errors: ["Already in Call completed (not re-added)"] });
      continue;
    }
    if (saved) {
      summary.duplicates++;
      const fill = !!v.data.customerName && !cleanName(saved.customerName);
      if (fill) {
        await prisma.aiCallCustomer.update({ where: { id: saved.id }, data: {
            customerName: v.data.customerName,
            ...genderForWrite({ saved: { ...saved, name: saved.customerName ?? "" }, name: v.data.customerName, known }),
          },
        });
        await addCustomerEvent({ customerId: saved.id, type: "edited", detail: "Name added from an imported file", actorEmail });
        summary.namesFilled = (summary.namesFilled ?? 0) + 1;
      }
      if (summary.problems.length < 200) summary.problems.push({ row: v.row, errors: [fill ? "Number already saved: its empty name was filled in" : "Number already saved"] });
      continue;
    }
    const blocked = dnc.has(v.data.phone);
    try {
      const c = await prisma.aiCallCustomer.create({
        data: { ...v.data, ...(blocked ? { doNotCall: true, stage: "DO_NOT_CALL" as const } : {}) },
        select: { id: true, stage: true },
      });
      await addCustomerEvent({
        customerId: c.id,
        type: "created",
        stage: c.stage,
        detail: blocked ? "Imported — number is on the do-not-call list" : "Imported from file",
        actorEmail,
      });
      summary.imported++;
      if (blocked) summary.doNotCall++;
    } catch (err) {
      if (!isUniqueViolation(err)) throw err;
      summary.duplicates++; // saved concurrently
    }
  }
  const reasons = skipReasons(summary.problems.flatMap((p) => p.errors.map((reason) => ({ reason }))));
  logger.info({ ...summary, problems: summary.problems.length, skipReasons: reasons, language, by: actorEmail }, "ai call customers imported");
  return summary;
}

/* ------------------------------------------------------------------ several language lists (admin) */

/** Only languages switched on in Settings (English always is) can receive customers. */
async function assertLanguagesOpen(languages: AiCallLanguage[]): Promise<void> {
  const enabled = new Map((await listAiCallLanguages()).map((l) => [l.code, l.enabled]));
  for (const l of languages) {
    if (!enabled.has(l)) throw new CustomerError(400, `${AI_CALL_LANGUAGE_NAMES[l]} has no customer list here`);
    if (!enabled.get(l)) throw new CustomerError(400, `${AI_CALL_LANGUAGE_NAMES[l]} is switched off (Settings → AI call languages)`);
  }
}

export interface AddToLanguageResult {
  language: AiCallLanguage;
  status: "added" | "exists" | "failed";
  message: string | null;
  customerId: string | null;
  /** "exists" because the number is archived in that list: the customer to restore. */
  archivedCustomerId?: string;
}

/**
 * Add one customer to several language lists, one row per list with the same details. Each list is
 * saved on its own: a number already in a list is "exists", a failure in one list doesn't undo the others.
 */
export async function addCustomerToLanguages(
  input: AiCallCustomerInput,
  actorEmail: string,
  languages: AiCallLanguage[],
): Promise<AddToLanguageResult[]> {
  cleanInput(input); // a bad row is refused once, before any list is touched
  await assertLanguagesOpen(languages);
  const results: AddToLanguageResult[] = [];
  for (const language of languages) {
    try {
      const c = await createCustomer(input, actorEmail, language);
      results.push({ language, status: "added", message: c.doNotCall ? "Saved as Do not call (the number is on the do-not-call list)" : null, customerId: c.id });
    } catch (err) {
      if (err instanceof CustomerError && err.status === 409) {
        const archived = archivedDuplicateOf(err.details);
        results.push({ language, status: "exists", message: err.message, customerId: null, ...(archived ? { archivedCustomerId: archived.customerId } : {}) });
      } else {
        logger.warn({ language, err: err instanceof Error ? err.message : String(err) }, "ai call customer: adding to a language list failed");
        results.push({ language, status: "failed", message: "Could not be saved — try again", customerId: null });
      }
    }
  }
  const count = (s: AddToLanguageResult["status"]) => results.filter((r) => r.status === s).length;
  logger.info({ languages, added: count("added"), exists: count("exists"), failed: count("failed"), by: actorEmail }, "ai call customer added to several language lists");
  return results;
}

export interface CopyToLanguageResult {
  language: AiCallLanguage;
  /** Copies this language gets (the preview) / got (after the copy). */
  added: number;
  /** Already in that language's list: skipped. */
  exists: number;
  /** On the do-not-call list (set in any list): skipped. */
  doNotCall: number;
  failed: number;
}

/**
 * Copy ticked customers into other language lists: name, gender, phone, industry, business name, follow-up detail, email
 * and WhatsApp opt-in only (no stage, calls, follow-ups or recordings). The source rows are never changed.
 * Numbers already in a target list and do-not-call numbers are skipped. dryRun = the preview: counts only.
 */
export async function copyCustomersToLanguages(
  ids: string[],
  targets: AiCallLanguage[],
  actorEmail: string,
  dryRun: boolean,
): Promise<{ customers: number; results: CopyToLanguageResult[] }> {
  const sources = await prisma.aiCallCustomer.findMany({ where: { id: { in: ids }, deletedAt: null }, orderBy: { createdAt: "asc" } });
  if (sources.length === 0) throw new CustomerError(404, "No customers to copy");
  await assertLanguagesOpen(targets);
  const phones = [...new Set(sources.map((s) => s.phone))];
  const [present, dnc] = await Promise.all([
    prisma.aiCallCustomer.findMany({ where: { activePhone: { in: phones }, language: { in: targets } }, select: { phone: true, language: true } }),
    loadDoNotCallPhones(cc()),
  ]);
  const inList = new Set(present.map((p) => `${p.language}\u0000${p.phone}`));

  const results: CopyToLanguageResult[] = [];
  for (const language of targets) {
    const r: CopyToLanguageResult = { language, added: 0, exists: 0, doNotCall: 0, failed: 0 };
    for (const s of sources) {
      const key = `${language}\u0000${s.phone}`;
      if (asAiCallLanguage(s.language) === language || inList.has(key)) {
        r.exists++;
        continue;
      }
      if (s.doNotCall || dnc.has(s.phone)) {
        r.doNotCall++;
        continue;
      }
      inList.add(key); // the same number ticked twice is copied once
      if (dryRun) {
        r.added++;
        continue;
      }
      try {
        const c = await prisma.aiCallCustomer.create({
          data: {
            customerName: s.customerName,
            gender: s.gender,
            genderSource: s.genderSource,
            genderConfidence: s.genderConfidence,
            phone: s.phone,
            activePhone: s.phone,
            industry: s.industry,
            businessName: s.businessName,
            followUpDetail: s.followUpDetail,
            email: s.email,
            whatsappOptIn: s.whatsappOptIn,
            createdByEmail: actorEmail,
            ...(language !== DEFAULT_AI_CALL_LANGUAGE ? { language } : {}),
          },
          select: { id: true, stage: true },
        });
        await addCustomerEvent({
          customerId: c.id,
          type: "created",
          stage: c.stage,
          detail: `Copied from the ${AI_CALL_LANGUAGE_NAMES[asAiCallLanguage(s.language)]} list`,
          actorEmail,
        });
        r.added++;
      } catch (err) {
        if (isUniqueViolation(err)) {
          r.exists++; // saved meanwhile (or migration 0030 not applied yet)
        } else {
          logger.warn({ language, err: err instanceof Error ? err.message : String(err) }, "ai call customer: copy into a language list failed");
          r.failed++;
        }
      }
    }
    results.push(r);
  }
  if (!dryRun) {
    logger.info({ customers: sources.length, results, by: actorEmail }, "ai call customers copied to other language lists");
  }
  return { customers: sources.length, results };
}

/** Import the same mapped rows into several language lists, each with the usual import rules and summary. */
export async function importCustomersToLanguages(
  rows: Parameters<typeof importCustomers>[0],
  actorEmail: string,
  languages: AiCallLanguage[],
): Promise<(ImportSummary & { language: AiCallLanguage; failed: boolean })[]> {
  await assertLanguagesOpen(languages);
  const out: (ImportSummary & { language: AiCallLanguage; failed: boolean })[] = [];
  for (const language of languages) {
    try {
      out.push({ language, failed: false, ...(await importCustomers(rows, actorEmail, language)) });
    } catch (err) {
      logger.warn({ language, err: err instanceof Error ? err.message : String(err) }, "ai call customers: import into a language list failed");
      out.push({ language, failed: true, imported: 0, skipped: 0, duplicates: 0, alreadyArchived: 0, doNotCall: 0, problems: [] });
    }
  }
  return out;
}

/* ------------------------------------------------------------------ detail + timeline */

export interface TimelineItem {
  at: string;
  type: string;
  stage: AiCallCustomerStage | null;
  detail: string | null;
  actor: string | null;
}

export async function customerDetail(id: string) {
  const c = await prisma.aiCallCustomer.findUnique({ where: { id } });
  if (!c) throw new CustomerError(404, "Customer not found");
  const [links, events, followups] = await Promise.all([
    prisma.aiCallCustomerCall.findMany({ where: { customerId: id }, select: { logId: true } }),
    prisma.aiCallCustomerEvent.findMany({ where: { customerId: id }, orderBy: { createdAt: "desc" }, take: 300 }),
    prisma.aiCallFollowup.findMany({ where: { customerId: id }, orderBy: { createdAt: "desc" } }),
  ]);
  const calls = links.length
    ? await prisma.aiCallLog.findMany({
        where: { id: { in: links.map((l) => l.logId) } },
        orderBy: { createdAt: "desc" },
        select: {
          id: true, runId: true, status: true, outcome: true, summary: true, transcript: true, error: true,
          durationSec: true, startedAt: true, endedAt: true, createdAt: true,
          sentiment: true, insights: true, // call insights (AI Agent calls; null on others)
        },
      })
    : [];
  const delivery = await deliveryFor(followups);

  // "sent" and "replied" come from the existing WhatsApp ledger, not from our events.
  const timeline: TimelineItem[] = events.map((e) => ({
    at: e.createdAt.toISOString(),
    type: e.type,
    stage: e.stage,
    detail: e.detail,
    actor: e.actorEmail,
  }));
  for (const f of followups) {
    const d = delivery.get(f.id);
    if (f.whatsappBatchId && d && d.at && ["SENT", "DELIVERED", "READ", "FAILED", "SKIPPED"].includes(d.status)) {
      timeline.push({ at: d.at, type: d.status === "FAILED" || d.status === "SKIPPED" ? "whatsapp_failed" : "whatsapp_sent", stage: null, detail: `WhatsApp ${d.status.toLowerCase()}${d.detail ? ` — ${d.detail}` : ""}`, actor: null });
    }
  }
  const firstWa = followups.filter((f) => f.whatsappBatchId).map((f) => f.decidedAt ?? f.createdAt).sort((a, b) => a.getTime() - b.getTime())[0];
  if (firstWa) {
    const replies = await prisma.whatsAppInboundMessage.findMany({
      where: { phone: c.phone.replace(/^\+/, ""), sentAt: { gte: firstWa } },
      orderBy: { sentAt: "desc" },
      take: 20,
      select: { sentAt: true, body: true, messageType: true },
    });
    for (const r of replies) {
      timeline.push({ at: r.sentAt.toISOString(), type: "replied", stage: null, detail: `WhatsApp reply: ${(r.body ?? r.messageType).slice(0, 300)}`, actor: null });
    }
  }
  // What the automatic WhatsApp and email did with these calls (read only; Interested leads' own tables).
  timeline.push(...(await automaticResults(links.map((l) => l.logId))));
  timeline.sort((a, b) => b.at.localeCompare(a.at));

  return {
    customer: c,
    noAnswerMax: (await getNoAnswerRetry()).maxAttempts,
    calls,
    followups: followups.map((f) => ({ ...f, delivery: delivery.get(f.id) ?? null })),
    timeline,
  };
}

import { readFile } from "node:fs/promises";
import { Router } from "express";
import type { Prisma } from "@prisma/client";
import { z } from "zod";
import {
  createContactInput,
  idParam,
  joinName,
  listContactsQuery,
  normalizeMadamDeep,
  normalizeMadamIn,
  sendBatchHistoryQuery,
  sendManualBulkInput,
  sendManualEmailInput,
  updateContactInput,
} from "@dispatch/shared";
import { prisma } from "../../prisma.js";
import { enqueueContactImport } from "../../queue/queues.js";
import { CONTACT_FILE_IN_MEMORY_BYTES, formatFromFilename, parseContactUpload } from "../../domain/contactImport.js";
import { pickedColumns, pickedGenders } from "../importColumns.js";
import { genderForWrite, knownGuesses, pickedIfChanged } from "../../domain/genderGuess.js";
import { importUpload, removeUpload, unreadableFile } from "../importUpload.js";
import { isEmailDomainAllowed } from "../../domain/allowedDomains.js";
import { domainRefusedMessage } from "../../domain/sendingDomainPolicy.js";
import {
  createManualSendBatch,
  getBatchView,
  listManualSendBatches,
  retryFailedItems,
  sendManualEmail,
} from "../../domain/manualSend.js";
import { deleteEmailBatch } from "../../domain/sendHistoryDelete.js";
import { restoreEmailContact } from "../../domain/contactArchive.js";
import { restoredByStatus, restoredFirstPage } from "../../domain/contactRestore.js";
import { listSearchWhere, shownIndustry } from "../../domain/listSearch.js";
import { authRequired } from "../middleware/auth.js";
import { AppError, badRequest, notFound, wrap } from "../errors.js";

export const contactsRouter = Router();
contactsRouter.use(authRequired);

contactsRouter.get(
  "/",
  wrap(async (req, res) => {
    const q = listContactsQuery.parse(req.query);
    const archivedOnly = q.status === "ARCHIVED";
    const search = listSearchWhere<Prisma.ContactWhereInput>(q.search, {
      text: ["firstName", "lastName", shownIndustry(), "email"],
      phone: ["phone"],
    });
    const where = {
      // Archived contacts (0048) are only listed under the "Archived" filter.
      archivedAt: archivedOnly ? { not: null } : null,
      ...(q.status && !archivedOnly ? { status: q.status as Exclude<typeof q.status, "ARCHIVED"> } : {}),
      ...(q.listId ? { memberships: { some: { listId: q.listId } } } : {}),
      // Search box (domain/listSearch.ts): name, business, email and phone, over every contact.
      ...(search ? { AND: [search] } : {}),
    };
    const slice = { skip: (q.page - 1) * q.pageSize, take: q.pageSize };
    const [items, total] = await Promise.all([
      archivedOnly
        ? prisma.contact.findMany({ where, orderBy: { createdAt: "desc" }, ...slice })
        : restoredFirstPage(slice, ({ where: w, ...page }) => prisma.contact.findMany({ where: { ...where, ...w }, ...page })),
      prisma.contact.count({ where }),
    ]);
    res.json({ items, total, page: q.page, pageSize: q.pageSize });
  }),
);

contactsRouter.post(
  "/",
  wrap(async (req, res) => {
    const { gender, ...body } = createContactInput.parse(req.body);
    const email = body.email.toLowerCase();
    if (!(await isEmailDomainAllowed(email))) {
      throw badRequest(await domainRefusedMessage(email));
    }
    const firstName = normalizeMadamIn(body.firstName);
    const lastName = normalizeMadamIn(body.lastName);
    const name = joinName(firstName, lastName);
    const contact = await prisma.contact.create({
      data: {
        ...body,
        firstName,
        lastName,
        email,
        customFields: normalizeMadamDeep(body.customFields ?? {}),
        ...genderForWrite({ name, picked: pickedIfChanged(gender, null), known: await knownGuesses([name]) }),
      },
    });
    res.status(201).json(contact);
  }),
);

contactsRouter.get(
  "/:id",
  wrap(async (req, res) => {
    const { id } = idParam.parse(req.params);
    const contact = await prisma.contact.findUnique({
      where: { id },
      include: {
        memberships: { include: { list: true } },
        emailLogs: { orderBy: { createdAt: "desc" }, take: 20 },
        unsubscribe: true,
      },
    });
    if (!contact) throw notFound("Contact");
    res.json(contact);
  }),
);

contactsRouter.put(
  "/:id",
  wrap(async (req, res) => {
    const { id } = idParam.parse(req.params);
    const { gender, ...body } = updateContactInput.parse(req.body);
    const email = body.email?.toLowerCase();
    if (email && !(await isEmailDomainAllowed(email))) {
      throw badRequest(await domainRefusedMessage(email));
    }
    const saved = await prisma.contact.findUnique({ where: { id }, select: { status: true, firstName: true, lastName: true, gender: true, genderSource: true, genderConfidence: true } });
    if (!saved) throw notFound("Contact");
    const names = {
      ...(body.firstName !== undefined ? { firstName: normalizeMadamIn(body.firstName) } : {}),
      ...(body.lastName !== undefined ? { lastName: normalizeMadamIn(body.lastName) } : {}),
    };
    const after = { firstName: saved.firstName, lastName: saved.lastName, ...names };
    const name = joinName(after.firstName, after.lastName);
    const contact = await prisma.contact.update({
      where: { id },
      data: {
        ...body,
        ...names,
        ...restoredByStatus(saved.status, body.status),
        ...(body.customFields ? { customFields: normalizeMadamDeep(body.customFields) } : {}),
        ...(email ? { email } : {}),
        // Only a gender that was changed counts as picked; a new name drops the guess made for the old one.
        ...genderForWrite({ saved: { ...saved, name: joinName(saved.firstName, saved.lastName) }, name, picked: pickedIfChanged(gender, saved.gender), known: await knownGuesses([name]) }),
      },
    });
    res.json(contact);
  }),
);

// Bulk delete for the checked rows on Email Contacts. Same logic as the per-row
// DELETE /:id (clear email logs first, then the contacts), applied to each given id.
// Registered before "/:id" so "bulk" isn't read as an id. Only the ids sent are touched.
const bulkDeleteContactsInput = z.object({ ids: z.array(z.string().min(1)).min(1).max(1000) });

contactsRouter.delete(
  "/bulk",
  wrap(async (req, res) => {
    const { ids } = bulkDeleteContactsInput.parse(req.body);
    const unique = [...new Set(ids)];
    const [, { count }] = await prisma.$transaction([
      prisma.emailLog.deleteMany({ where: { contactId: { in: unique } } }),
      prisma.contact.deleteMany({ where: { id: { in: unique } } }),
    ]);
    res.json({ deleted: count });
  }),
);

// Restore: an archived contact goes back to the main list. Its send history is kept, so the schedule still never
// re-sends it the same template.
contactsRouter.post(
  "/:id/restore",
  wrap(async (req, res) => {
    const { id } = idParam.parse(req.params);
    const contact = await prisma.contact.findUnique({ where: { id }, select: { id: true } });
    if (!contact) throw notFound("Contact");
    const restored = await restoreEmailContact(id);
    res.json({ restored });
  }),
);

contactsRouter.delete(
  "/:id",
  wrap(async (req, res) => {
    const { id } = idParam.parse(req.params);
    const contact = await prisma.contact.findUnique({ where: { id } });
    if (!contact) throw notFound("Contact");
    // Memberships and the unsubscribe row cascade; email logs do not (they have
    // no onDelete rule), so clear them first or the delete hits a FK constraint.
    await prisma.$transaction([
      prisma.emailLog.deleteMany({ where: { contactId: id } }),
      prisma.contact.delete({ where: { id } }),
    ]);
    res.status(204).end();
  }),
);

contactsRouter.post(
  "/:id/send",
  wrap(async (req, res) => {
    const { id } = idParam.parse(req.params);
    const { templateId } = sendManualEmailInput.parse(req.body);
    const contact = await prisma.contact.findUnique({ where: { id } });
    if (!contact) throw notFound("Contact");
    const template = await prisma.template.findUnique({ where: { id: templateId } });
    if (!template) throw badRequest("templateId does not exist");
    const result = await sendManualEmail(id, templateId);
    if (result.status === "skipped") throw badRequest(`Cannot send: ${result.reason}`);
    res.status(202).json(result);
  }),
);

/* ------------------------------------------------ drip (sequential) bulk send */

// Send a template to many selected contacts one at a time, with a random gap
// between each (Settings → Bulk send pacing). Runs server-side as a
// `manual-bulk-send` queue job, so it survives the tab closing.
contactsRouter.post(
  "/send",
  wrap(async (req, res) => {
    const { templateId, contactIds, purgeAfter } = sendManualBulkInput.parse(req.body);
    const template = await prisma.template.findUnique({ where: { id: templateId } });
    if (!template) throw badRequest("templateId does not exist");
    const batchId = await createManualSendBatch(templateId, contactIds, { purgeAfter });
    res.status(202).json({ batchId });
  }),
);

// Batch history for the Send Queue page (Email tab). Must be registered before
// the ":id" route below so "/send/batches" isn't captured as an id.
contactsRouter.get(
  "/send/batches",
  wrap(async (req, res) => {
    const { status, search } = sendBatchHistoryQuery.parse(req.query);
    res.json({ items: await listManualSendBatches(status, search) });
  }),
);

// Progress poll for one batch (Send Queue detail view).
contactsRouter.get(
  "/send/batches/:id",
  wrap(async (req, res) => {
    const view = await getBatchView(req.params.id);
    if (!view) throw notFound("Send batch");
    res.json(view);
  }),
);

// Start a fresh batch containing only the contacts that failed in :id.
contactsRouter.post(
  "/send/batches/:id/retry",
  wrap(async (req, res) => {
    const source = await prisma.manualSendBatch.findUnique({
      where: { id: req.params.id },
      select: { templateId: true },
    });
    if (source && !source.templateId) {
      throw badRequest("Can't retry — the email template of this send was deleted. Send again from Contacts with another template.");
    }
    const batchId = await retryFailedItems(req.params.id);
    if (!batchId) throw badRequest("Nothing to retry — no failed contacts in that batch");
    res.status(202).json({ batchId });
  }),
);

// Send Queue → Delete (one row): the batch and its recipient rows. Refused while it is still
// sending. Email Logs and contacts are not touched (domain/sendHistoryDelete.ts).
contactsRouter.delete(
  "/send/batches/:id",
  wrap(async (req, res) => {
    const { id } = idParam.parse(req.params);
    const r = await deleteEmailBatch(id, req.user!.email);
    if (!r.ok) throw new AppError(r.status, r.message, r.status === 404 ? "not_found" : "conflict");
    res.status(204).end();
  }),
);

// Stop a running batch; contacts not yet sent are left untouched.
contactsRouter.post(
  "/send/batches/:id/cancel",
  wrap(async (req, res) => {
    const batch = await prisma.manualSendBatch.findUnique({ where: { id: req.params.id } });
    if (!batch) throw notFound("Send batch");
    if (batch.status === "RUNNING") {
      await prisma.manualSendBatch.update({
        where: { id: batch.id },
        data: { status: "CANCELLED", nextItemAt: null },
      });
    }
    res.json({ status: batch.status === "RUNNING" ? "CANCELLED" : batch.status });
  }),
);

contactsRouter.post(
  "/import",
  importUpload(),
  wrap(async (req, res) => {
    if (!req.file) throw badRequest("File required (multipart field 'file')");
    const file = req.file;
    try {
      const format = formatFromFilename(file.originalname);
      if (!format) throw badRequest("Unsupported file type — upload a .csv, .xlsx, or .pdf file");
      const listId = typeof req.body.listId === "string" && req.body.listId ? req.body.listId : undefined;
      const columns = pickedColumns(req.body); // picked in the preview; none = detected from the headings
      const genders = pickedGenders(req.body);
      // Up to 10 MB the worker reads the file, as before. A bigger one is read here row by row and
      // the job gets only the rows to import (the first IMPORT_MAX_ROWS) and the counts.
      const jobId =
        file.size <= CONTACT_FILE_IN_MEMORY_BYTES
          ? await enqueueContactImport({
              fileBase64: (await readFile(file.path)).toString("base64"),
              filename: file.originalname,
              format,
              listId,
              ...(columns ? { columns } : {}),
              ...(genders ? { genders } : {}),
            })
          : await enqueueContactImport({
              parsed: await parseContactUpload(file.path, file.size, format, undefined, columns).catch(unreadableFile),
              filename: file.originalname,
              format,
              listId,
              ...(genders ? { genders } : {}),
            });
      res.status(202).json({ jobId, status: "queued" });
    } finally {
      await removeUpload(file);
    }
  }),
);

contactsRouter.get(
  "/import/:jobId",
  wrap(async (req, res) => {
    const job = await prisma.job.findUnique({ where: { id: req.params.jobId } });
    if (!job || job.queue !== "csv-import") throw notFound("Import job");
    res.json({
      jobId: job.id,
      state: job.status,
      result: job.result,
      failedReason: job.lastError,
    });
  }),
);

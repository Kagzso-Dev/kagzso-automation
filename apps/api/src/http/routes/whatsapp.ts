import { Router } from "express";
import { z } from "zod";
import { Prisma } from "@prisma/client";
import {
  createWhatsAppContactInput,
  createWhatsAppTemplateInput,
  idParam,
  joinName,
  listWhatsAppContactsQuery,
  normalizeMadamIn,
  listWhatsAppInboundQuery,
  sendBatchHistoryQuery,
  parseTemplateLocation,
  sendWhatsAppBulkInput,
  templateLocationInput,
  updateWhatsAppContactInput,
  updateWhatsAppTemplateInput,
  whatsAppCredentialsInput,
} from "@dispatch/shared";
import { prisma } from "../../prisma.js";
import { genderForWrite, knownGuesses, pickedIfChanged } from "../../domain/genderGuess.js";
import { whatsappConfig } from "../../config/whatsapp.js";
import {
  clearWhatsAppCredentials,
  getWhatsAppCredentialsView,
  setWhatsAppCredentials,
} from "../../domain/whatsappCredentials.js";
import { getPhoneNumberInfo } from "../../services/whatsapp.js";
import { detectMetaHeaderType, getTemplateVerification } from "../../domain/whatsappTemplateVerify.js";
import { isLocationTemplate, LOCATION_MISSING } from "../../domain/whatsappTemplateLocation.js";
import { restoreWhatsAppContact } from "../../domain/contactArchive.js";
import { restoredByStatus, restoredFirstPage } from "../../domain/contactRestore.js";
import { listSearchWhere, shownIndustry } from "../../domain/listSearch.js";
import { getArchivedTemplateIds, setTemplateArchived } from "../../domain/whatsappTemplateArchive.js";
import { getHeaderMediaMap, headerKindForFormat } from "../../domain/whatsappTemplateHeader.js";
import { mediaView } from "../../domain/whatsappMedia.js";
import { ECOSYSTEM_LIMIT_CODE } from "../../domain/whatsappCooldown.js";
import { formatFromFilename, parseWhatsAppContactUpload } from "../../domain/whatsappImport.js";
import { exportWhatsAppContacts, saveWhatsAppImport } from "../../domain/whatsappContacts.js";
import { pickedColumns, pickedGenders } from "../importColumns.js";
import { importFileProblem, importUpload, removeUpload } from "../importUpload.js";
import {
  createWhatsAppSendBatch,
  getWhatsAppBatchView,
  listWhatsAppSendBatches,
} from "../../domain/whatsappSend.js";
import { deleteWhatsAppBatch } from "../../domain/sendHistoryDelete.js";
import { authRequired, requireRole } from "../middleware/auth.js";
import { isWhatsAppScheduleEnabled } from "../../config/sendSchedule.js";
import { getSendSchedule, ledgerFor } from "../../domain/sendSchedule.js";
import { contactTagWhere, tagsForContacts } from "../../domain/interestedLeads/contacts.js";
import { AppError, badRequest, conflict, notFound, wrap } from "../errors.js";

export const whatsappRouter = Router();
whatsappRouter.use(authRequired);

/* ---------------------------------------------------------------- config */

whatsappRouter.get(
  "/config",
  wrap(async (_req, res) => {
    const { configured, provider, phoneNumberId } = await getWhatsAppCredentialsView();
    res.json({ configured, provider, phoneNumberId });
  }),
);

// Admin-only: view/set the Meta Cloud API credentials from the Settings page.
// The access token, app secret and verify token are write-only — they're never
// sent back to the browser once saved.
whatsappRouter.get(
  "/credentials",
  requireRole("ADMIN"),
  wrap(async (_req, res) => {
    res.json(await getWhatsAppCredentialsView());
  }),
);

whatsappRouter.put(
  "/credentials",
  requireRole("ADMIN"),
  wrap(async (req, res) => {
    const body = whatsAppCredentialsInput.parse(req.body);
    res.json(await setWhatsAppCredentials(body));
  }),
);

whatsappRouter.delete(
  "/credentials",
  requireRole("ADMIN"),
  wrap(async (_req, res) => {
    res.json(await clearWhatsAppCredentials());
  }),
);

// Admin-only: call the Graph API with the current credentials and report the
// sender number they resolve to — a live "are these right?" check.
whatsappRouter.get(
  "/credentials/check",
  requireRole("ADMIN"),
  wrap(async (_req, res) => {
    try {
      res.json({ ok: true, phoneNumber: await getPhoneNumberInfo() });
    } catch (err) {
      res.json({ ok: false, error: err instanceof Error ? err.message : String(err) });
    }
  }),
);

/* ---------------------------------------------------------------- contacts */

whatsappRouter.get(
  "/contacts",
  wrap(async (req, res) => {
    const q = listWhatsAppContactsQuery.parse(req.query);
    const archivedOnly = q.status === "ARCHIVED";
    const search = listSearchWhere<Prisma.WhatsAppContactWhereInput>(q.search, { text: ["firstName", "lastName", shownIndustry()], phone: ["phone"] });
    const where = {
      // Archived contacts (0048) are only listed under the "Archived" filter.
      archivedAt: archivedOnly ? { not: null } : null,
      ...(q.status && !archivedOnly ? { status: q.status as Exclude<typeof q.status, "ARCHIVED"> } : {}),
      // Search box (domain/listSearch.ts): name, business and phone (with or without +91), over every contact.
      ...(search ? { AND: [search] } : {}),
      // Interested leads (0054): ?tag=Interested: … lists only contacts with that tag. Without ?tag: nothing added.
      ...(await contactTagWhere(req.query.tag)),
    };
    const slice = { skip: (q.page - 1) * q.pageSize, take: q.pageSize };
    const [items, total] = await Promise.all([
      archivedOnly
        ? prisma.whatsAppContact.findMany({ where, orderBy: { createdAt: "desc" }, ...slice })
        : restoredFirstPage(slice, ({ where: w, ...page }) => prisma.whatsAppContact.findMany({ where: { ...where, ...w }, ...page })),
      prisma.whatsAppContact.count({ where }),
    ]);
    // Display only: each contact's latest WhatsApp result, read from the send history.
    // Never stored on the contact, never hides it and never blocks a manual send.
    const latest = await prisma.whatsAppSend.findMany({
      where: { phone: { in: items.map((c) => c.phone) } },
      orderBy: { createdAt: "desc" },
      distinct: ["phone"],
      select: { phone: true, status: true, errorCode: true, error: true, createdAt: true, sentAt: true, deliveredAt: true, readAt: true, failedAt: true },
    });
    const byPhone = new Map(latest.map((s) => [s.phone, s]));
    // Scheduled sending on (ENABLE_WHATSAPP_SCHEDULE): each contact's state for the saved template, and when it was
    // last sent anything. Off: neither is read, and the response is as before.
    let schedule: Map<string, { status: string; sentAt: Date | null; error: string | null }> | null = null;
    let lastSent: Map<string, Date> | null = null;
    if (isWhatsAppScheduleEnabled()) {
      const cfg = await getSendSchedule("whatsapp");
      if (cfg?.templateId) {
        const rows = await ledgerFor("whatsapp", cfg.templateId, items.map((c) => c.id));
        schedule = new Map();
        const errors = await prisma.scheduledSendLedger.findMany({
          where: { channel: "whatsapp", templateId: cfg.templateId, contactId: { in: items.map((c) => c.id) }, error: { not: null } },
          select: { contactId: true, error: true },
        });
        const errorOf = new Map(errors.map((e) => [e.contactId, e.error]));
        for (const [id, r] of rows) schedule.set(id, { status: r.status, sentAt: r.sentAt, error: errorOf.get(id) ?? null });
      }
      const sentRows = await prisma.whatsAppSend.findMany({
        where: { phone: { in: items.map((c) => c.phone) }, sentAt: { not: null } },
        orderBy: { sentAt: "desc" },
        distinct: ["phone"],
        select: { phone: true, sentAt: true },
      });
      lastSent = new Map(sentRows.map((r) => [r.phone, r.sentAt!]));
    }
    const cooldownMs = whatsappConfig.marketingCooldownHours * 60 * 60 * 1000;
    // Interested leads (0054): each contact's tags, as badges. Never fails the list; a contact without tags is as before.
    const tags = await tagsForContacts(items.map((c) => c.id));
    res.json({
      items: items.map((c) => {
        const s = byPhone.get(c.phone);
        const cooldownUntil =
          s?.errorCode === ECOSYSTEM_LIMIT_CODE && s.failedAt && cooldownMs && s.failedAt.getTime() + cooldownMs > Date.now()
            ? new Date(s.failedAt.getTime() + cooldownMs)
            : null;
        const sched = schedule?.get(c.id);
        return {
          ...c,
          lastResult: s
            ? {
                status: s.status,
                errorCode: s.errorCode,
                at: s.failedAt ?? s.readAt ?? s.deliveredAt ?? s.sentAt ?? s.createdAt,
                cooldownUntil,
                // "This data was already run on …" — the schedule skipped a duplicate.
                duplicate: s.status === "SKIPPED" && (s.error ?? "").startsWith("This data was already run on"),
              }
            : null,
          ...(schedule
            ? { scheduleStatus: sched ? { status: sched.status, sentAt: sched.sentAt, error: sched.error } : null }
            : {}),
          ...(lastSent ? { lastSentAt: lastSent.get(c.phone) ?? null } : {}),
          ...(tags.get(c.id) ? { tags: tags.get(c.id) } : {}),
        };
      }),
      total,
      page: q.page,
      pageSize: q.pageSize,
    });
  }),
);

whatsappRouter.post(
  "/contacts",
  wrap(async (req, res) => {
    const { gender, ...body } = createWhatsAppContactInput.parse(req.body);
    const names = { firstName: normalizeMadamIn(body.firstName), lastName: normalizeMadamIn(body.lastName) };
    const name = joinName(names.firstName, names.lastName);
    const contact = await prisma.whatsAppContact.create({
      data: { ...body, ...names, ...genderForWrite({ name, picked: pickedIfChanged(gender, null), known: await knownGuesses([name]) }) },
    });
    res.status(201).json(contact);
  }),
);

whatsappRouter.put(
  "/contacts/:id",
  wrap(async (req, res) => {
    const { id } = idParam.parse(req.params);
    const { gender, ...body } = updateWhatsAppContactInput.parse(req.body);
    const saved = await prisma.whatsAppContact.findUnique({ where: { id }, select: { status: true, firstName: true, lastName: true, gender: true, genderSource: true, genderConfidence: true } });
    if (!saved) throw notFound("WhatsApp contact");
    const names = {
      ...(body.firstName !== undefined ? { firstName: normalizeMadamIn(body.firstName) } : {}),
      ...(body.lastName !== undefined ? { lastName: normalizeMadamIn(body.lastName) } : {}),
    };
    const after = { firstName: saved.firstName, lastName: saved.lastName, ...names };
    const name = joinName(after.firstName, after.lastName);
    const contact = await prisma.whatsAppContact.update({
      where: { id },
      data: {
        ...body,
        ...names,
        ...restoredByStatus(saved.status, body.status),
        // Only a gender that was changed counts as picked; a new name drops the guess made for the old one.
        ...genderForWrite({ saved: { ...saved, name: joinName(saved.firstName, saved.lastName) }, name, picked: pickedIfChanged(gender, saved.gender), known: await knownGuesses([name]) }),
      },
    });
    res.json(contact);
  }),
);

// Bulk delete for the checked rows on WhatsApp Contacts. Same effect as the per-row
// DELETE /contacts/:id, applied to each given id. Registered before "/contacts/:id"
// so "bulk" isn't read as an id. Only the ids sent are touched — never "all".
const bulkDeleteWhatsAppContactsInput = z.object({ ids: z.array(z.string().min(1)).min(1).max(1000) });

// "Pause contact" / "Resume" for the checked rows (scheduled sending, migration 0047). PAUSED is not ACTIVE, so a paused
// contact gets no WhatsApp message, scheduled or manual, until resumed. Only ACTIVE ↔ PAUSED: an unsubscribed or
// blocked contact is never switched by this.
const bulkPauseWhatsAppContactsInput = z.object({ ids: z.array(z.string().min(1)).min(1).max(1000), paused: z.boolean() });

whatsappRouter.post(
  "/contacts/bulk-pause",
  wrap(async (req, res) => {
    if (!isWhatsAppScheduleEnabled()) throw notFound("Route");
    const { ids, paused } = bulkPauseWhatsAppContactsInput.parse(req.body);
    const { count } = await prisma.whatsAppContact.updateMany({
      where: { id: { in: [...new Set(ids)] }, status: paused ? "ACTIVE" : "PAUSED" },
      data: { status: paused ? "PAUSED" : "ACTIVE" },
    });
    res.json({ updated: count });
  }),
);

// Restore: an archived contact goes back to the main list. Its send history is kept, so the schedule still never
// re-sends it the same template.
whatsappRouter.post(
  "/contacts/:id/restore",
  wrap(async (req, res) => {
    const { id } = idParam.parse(req.params);
    const contact = await prisma.whatsAppContact.findUnique({ where: { id }, select: { id: true } });
    if (!contact) throw notFound("Contact");
    res.json({ restored: await restoreWhatsAppContact(id) });
  }),
);

whatsappRouter.delete(
  "/contacts/bulk",
  wrap(async (req, res) => {
    const { ids } = bulkDeleteWhatsAppContactsInput.parse(req.body);
    const { count } = await prisma.whatsAppContact.deleteMany({ where: { id: { in: [...new Set(ids)] } } });
    res.json({ deleted: count });
  }),
);

whatsappRouter.delete(
  "/contacts/:id",
  wrap(async (req, res) => {
    const { id } = idParam.parse(req.params);
    const existing = await prisma.whatsAppContact.findUnique({ where: { id } });
    if (!existing) throw notFound("WhatsApp contact");
    await prisma.whatsAppContact.delete({ where: { id } });
    res.status(204).end();
  }),
);

whatsappRouter.post(
  "/contacts/import",
  importUpload(),
  wrap(async (req, res) => {
    if (!req.file) throw badRequest("File required (multipart field 'file')");
    const file = req.file;
    let read;
    let genders;
    try {
      genders = pickedGenders(req.body);
      const format = formatFromFilename(file.originalname);
      if (!format) throw badRequest("Unsupported file type — upload a .csv or .xlsx file");
      // Only the first IMPORT_MAX_ROWS data rows are imported; `limit` counts the rest for the summary.
      // A file over 10 MB is read row by row (up to 500 MB).
      read = await parseWhatsAppContactUpload(file.path, file.size, format, whatsappConfig.defaultCountryCode, undefined, pickedColumns(req.body)).catch(importFileProblem);
    } finally {
      await removeUpload(file);
    }
    const { contacts, noPhone, limit, skipped } = read;
    const counts = await saveWhatsAppImport(read, genders);
    // created + updated + duplicates + alreadyArchived + failed = selectedRows. skipped = failed: rows without a usable
    // number; skippedRows says why, row by row (the first 200).
    res.json({ ...limit, ...counts, failed: noPhone, skipped: noPhone, total: contacts.length, skippedRows: skipped.slice(0, 200) });
  }),
);

// Every contact as a CSV: Name (the saved name; the WhatsApp profile name only where none is saved) and Phone.
whatsappRouter.get(
  "/contacts/export",
  wrap(async (_req, res) => {
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="whatsapp-contacts-${new Date().toISOString().slice(0, 10)}.csv"`);
    try {
      for await (const part of exportWhatsAppContacts()) res.write(part);
      res.end();
    } catch (err) {
      if (!res.headersSent) throw err;
      res.destroy(err instanceof Error ? err : undefined); // a cut-off download must not look complete
    }
  }),
);

/* ---------------------------------------------------------------- templates */

whatsappRouter.get(
  "/templates",
  wrap(async (_req, res) => {
    const [rows, archived] = await Promise.all([
      prisma.whatsAppTemplate.findMany({
        orderBy: { updatedAt: "desc" },
        include: { _count: { select: { batches: true } } },
      }),
      getArchivedTemplateIds(),
    ]);
    const headers = await getHeaderMediaMap(rows.map((r) => r.id));
    // Every row is returned; `archived` lets the page / Send dialog hide archived ones.
    // `headerMedia`: the image / video / document the template is sent with (null = none).
    res.json({
      items: rows.map((r) => {
        const h = headers.get(r.id);
        return { ...r, archived: archived.has(r.id), headerMedia: h ? mediaView(h) : null };
      }),
    });
  }),
);

// Archive / restore: hides a template from the page and the Send dialog without
// deleting it (rows, batches and messages are kept). Stored in the settings table.
whatsappRouter.post(
  "/templates/:id/archive",
  requireRole("ADMIN"), // editors: view only
  wrap(async (req, res) => {
    const { id } = idParam.parse(req.params);
    if (!(await prisma.whatsAppTemplate.findUnique({ where: { id }, select: { id: true } }))) throw notFound("WhatsApp template");
    await setTemplateArchived(id, true);
    res.json({ ok: true, archived: true });
  }),
);

whatsappRouter.post(
  "/templates/:id/restore",
  requireRole("ADMIN"), // editors: view only
  wrap(async (req, res) => {
    const { id } = idParam.parse(req.params);
    await setTemplateArchived(id, false);
    res.json({ ok: true, archived: false });
  }),
);

whatsappRouter.post(
  "/templates",
  requireRole("ADMIN"), // editors: view only
  wrap(async (req, res) => {
    const body = createWhatsAppTemplateInput.parse(req.body);
    // Register existing: the header type (e.g. LOCATION) is read from Meta's template. Meta unreachable / no such
    // template: stored as none, exactly as before; Sync from Meta or the next edit fills it in.
    const detected = await detectMetaHeaderType(body.providerTemplateName, body.languageCode);
    res.status(201).json(await prisma.whatsAppTemplate.create({ data: { ...body, ...detected } }));
  }),
);

// Display-only: is each registered template really in Meta, approved, in that
// language? Meta's list is cached ~5 min; ?refresh=1 re-reads it. Never sends the
// token anywhere; a Meta error marks rows "unchecked", not failed.
whatsappRouter.get(
  "/templates/verify",
  wrap(async (req, res) => {
    res.json(await getTemplateVerification(req.query.refresh === "1"));
  }),
);

whatsappRouter.get(
  "/templates/:id",
  wrap(async (req, res) => {
    const { id } = idParam.parse(req.params);
    const tpl = await prisma.whatsAppTemplate.findUnique({ where: { id } });
    if (!tpl) throw notFound("WhatsApp template");
    res.json(tpl);
  }),
);

whatsappRouter.put(
  "/templates/:id",
  requireRole("ADMIN"), // editors: view only
  wrap(async (req, res) => {
    const { id } = idParam.parse(req.params);
    const body = updateWhatsAppTemplateInput.parse(req.body);
    // The Meta name / language may now point at another template: re-read its header type from Meta (left as is
    // when Meta can't be read or has no such template).
    let detected = {};
    if (body.providerTemplateName !== undefined || body.languageCode !== undefined) {
      const cur = await prisma.whatsAppTemplate.findUnique({ where: { id }, select: { providerTemplateName: true, languageCode: true } });
      if (!cur) throw notFound("WhatsApp template");
      detected = await detectMetaHeaderType(body.providerTemplateName ?? cur.providerTemplateName, body.languageCode ?? cur.languageCode);
    }
    res.json(await prisma.whatsAppTemplate.update({ where: { id }, data: { ...body, ...detected } }));
  }),
);

// Default location for a LOCATION header template (0060): queued, scheduled and bulk sends use it unless the send
// form gives its own. Only for a template whose header is a location (stored, or what Meta reports for a row
// registered before 0060, which is then stored as LOCATION).
whatsappRouter.put(
  "/templates/:id/header-location",
  requireRole("ADMIN"), // editors: view only
  wrap(async (req, res) => {
    const { id } = idParam.parse(req.params);
    const location = templateLocationInput.parse(req.body);
    const tpl = await prisma.whatsAppTemplate.findUnique({ where: { id }, select: { headerType: true } });
    if (!tpl) throw notFound("WhatsApp template");
    if (!isLocationTemplate(tpl)) {
      const needs = (await getTemplateVerification()).items.find((v) => v.id === id)?.headerNeedsParameter ?? null;
      if (needs !== "LOCATION") throw badRequest("This template has no location header in Meta — a location can only be set on a Location header template");
    }
    const row = await prisma.whatsAppTemplate.update({ where: { id }, data: { headerType: "LOCATION", headerLocation: location } });
    res.json({ headerType: row.headerType, headerLocation: row.headerLocation });
  }),
);

whatsappRouter.delete(
  "/templates/:id/header-location",
  requireRole("ADMIN"), // editors: view only
  wrap(async (req, res) => {
    const { id } = idParam.parse(req.params);
    if (!(await prisma.whatsAppTemplate.findUnique({ where: { id }, select: { id: true } }))) throw notFound("WhatsApp template");
    // Prisma.DbNull: SQL NULL (the column is nullable JSON). The template keeps its LOCATION header type.
    await prisma.whatsAppTemplate.update({ where: { id }, data: { headerLocation: Prisma.DbNull } });
    res.status(204).end();
  }),
);

whatsappRouter.delete(
  "/templates/:id",
  requireRole("ADMIN"), // editors: view only
  wrap(async (req, res) => {
    const { id } = idParam.parse(req.params);
    const inUse = await prisma.whatsAppTemplate.findUnique({
      where: { id },
      include: { _count: { select: { batches: true } } },
    });
    if (!inUse) throw notFound("WhatsApp template");
    if (inUse._count.batches > 0) throw conflict("Template has send history and can't be deleted");
    await prisma.whatsAppTemplate.delete({ where: { id } });
    res.status(204).end();
  }),
);

/* ---------------------------------------------------------------- bulk send */

whatsappRouter.post(
  "/send",
  wrap(async (req, res) => {
    const { templateId, contactIds, source, purgeAfter, headerLocation } = sendWhatsAppBulkInput.parse(req.body);
    if ((await getArchivedTemplateIds()).has(templateId)) {
      throw badRequest("That template is archived — restore it on the WhatsApp Templates page to send it");
    }
    // A template whose Meta header is an image / video / document needs that media set first.
    const needs = (await getTemplateVerification()).items.find((v) => v.id === templateId)?.headerNeedsParameter ?? null;
    if (needs && needs !== "LOCATION") {
      const kind = headerKindForFormat(needs);
      const media = (await getHeaderMediaMap([templateId])).get(templateId);
      if (!kind) throw badRequest(`This template's ${needs.toLowerCase()} header isn't supported by Dispatch yet`);
      if (!media || media.kind !== kind) {
        throw badRequest(`This template needs a header ${kind} — add it on the WhatsApp Templates page first`);
      }
    }
    if (!(await getWhatsAppCredentialsView()).configured) {
      throw new AppError(503, "WhatsApp is not configured — set it up in Settings", "unavailable");
    }
    const template = await prisma.whatsAppTemplate.findUnique({ where: { id: templateId } });
    if (!template) throw badRequest("templateId does not exist");
    if (!template.providerTemplateName) {
      throw badRequest(
        `Template "${template.name}" has no Meta template name — set it on the WhatsApp Templates page first`,
      );
    }
    // Location header (stored, or what Meta reports for a row registered before 0060): this send's location, else
    // the template's default. Neither → refused here, before any batch exists or Meta is called.
    const needsLocation = isLocationTemplate(template) || needs === "LOCATION";
    if (needsLocation && !headerLocation && !parseTemplateLocation(template.headerLocation)) throw badRequest(LOCATION_MISSING);
    if (!needsLocation && headerLocation) throw badRequest("This template has no location header — remove the location to send it");

    let recipients;
    if (source === "whatsapp") {
      const rows = await prisma.whatsAppContact.findMany({ where: { id: { in: contactIds } } });
      recipients = rows.map((r) => ({
        whatsappContactId: r.id,
        phone: r.phone,
        firstName: r.firstName,
        lastName: r.lastName,
        industry: r.industry,
        businessName: r.businessName,
        gender: r.gender,
        status: r.status,
      }));
    } else {
      // Read-only seed from the email contacts table. Phone/name are snapshotted
      // into whatsapp_sends by createWhatsAppSendBatch; nothing here writes to or
      // triggers email logic.
      const rows = await prisma.contact.findMany({
        where: { id: { in: contactIds } },
        select: { id: true, phone: true, firstName: true, lastName: true, industry: true, businessName: true, gender: true },
      });
      recipients = rows.map((r) => ({
        whatsappContactId: null,
        phone: r.phone,
        firstName: r.firstName,
        lastName: r.lastName,
        industry: r.industry,
        businessName: r.businessName,
        gender: r.gender,
      }));
    }

    if (recipients.length === 0) throw badRequest("No matching contacts");
    const batchId = await createWhatsAppSendBatch({
      templateId,
      recipients,
      ...(headerLocation ? { headerLocation } : {}),
      // Lead-gen purge: the recipient ids came in as whatsapp_contacts ids or
      // email contacts ids depending on `source`; delete from the matching table
      // once the batch finishes.
      ...(purgeAfter
        ? { purge: { table: source === "whatsapp" ? ("whatsapp" as const) : ("contact" as const), ids: contactIds } }
        : {}),
    });
    res.status(202).json({ batchId });
  }),
);

// Batch history for the Send Queue page (WhatsApp tab). Registered before the
// ":id" route so "/send/batches" isn't captured as an id.
whatsappRouter.get(
  "/send/batches",
  wrap(async (req, res) => {
    const { status, search } = sendBatchHistoryQuery.parse(req.query);
    res.json({ items: await listWhatsAppSendBatches(status, search) });
  }),
);

whatsappRouter.get(
  "/send/batches/:id",
  wrap(async (req, res) => {
    const view = await getWhatsAppBatchView(req.params.id);
    if (!view) throw notFound("WhatsApp send batch");
    res.json(view);
  }),
);

// Send Queue → Delete (one row): the batch, its messages and their media links. Refused while it
// is still sending. Contacts and templates are not touched (domain/sendHistoryDelete.ts).
whatsappRouter.delete(
  "/send/batches/:id",
  wrap(async (req, res) => {
    const { id } = idParam.parse(req.params);
    const r = await deleteWhatsAppBatch(id, req.user!.email);
    if (!r.ok) throw new AppError(r.status, r.message, r.status === 404 ? "not_found" : "conflict");
    res.status(204).end();
  }),
);

/* ---------------------------------------------------------------- inbound */

// Messages recipients sent us, as received by the Meta webhook. Newest first.
whatsappRouter.get(
  "/inbound",
  wrap(async (req, res) => {
    const q = listWhatsAppInboundQuery.parse(req.query);
    const phone = q.phone?.replace(/[^\d]/g, "");
    const where = phone ? { phone } : {};
    const [items, total] = await Promise.all([
      prisma.whatsAppInboundMessage.findMany({
        where,
        orderBy: { sentAt: "desc" },
        skip: (q.page - 1) * q.pageSize,
        take: q.pageSize,
        select: {
          id: true,
          provider: true,
          providerMessageId: true,
          phone: true,
          profileName: true,
          whatsappContactId: true,
          messageType: true,
          body: true,
          mediaId: true,
          mediaMimeType: true,
          replyPayload: true,
          contextMessageId: true,
          sentAt: true,
          createdAt: true,
        },
      }),
      prisma.whatsAppInboundMessage.count({ where }),
    ]);
    res.json({ items, total, page: q.page, pageSize: q.pageSize });
  }),
);

// Scheduled sending — WhatsApp (ENABLE_WHATSAPP_SCHEDULE). Shared rules: domain/sendSchedule.ts. Separate from email:
// its own schedule, switch, runs and ledger rows (channel "whatsapp").
//
// A run = a normal WhatsApp drip batch (whatsapp_send_batches, shown in Send Queue → WhatsApp) of the ACTIVE WhatsApp
// contacts that have not had the chosen template from the schedule yet, oldest first. "Sent" = Meta accepted the
// message (as in the Send Queue). The 131049 marketing cooldown and the header media work exactly as in a manual
// WhatsApp send. Paused contacts (status PAUSED) are not ACTIVE, so they are left out.
//
// Migration 0047: a run holds at most "Contacts per run" (cfg.contactsPerRun) sendable contacts, and the gap between
// messages is random between cfg.gapMinSeconds and cfg.gapMaxSeconds (a schedule saved before 0047 has neither: no
// limit, and WHATSAPP_MIN/MAX_DELAY_SEC as before). The run stops at the limit or the end time, whichever comes first.

import type { ScheduledSendRun } from "@prisma/client";
import { alreadyRunMessage, displayIndustry, startOfTodayIn, windowLengthMinutes, type SendScheduleConfig } from "@dispatch/shared";
import { logger } from "../logger.js";
import { archiveWhatsAppContactAfterSend } from "./contactArchive.js";
import { prisma } from "../prisma.js";
import { whatsappConfig } from "../config/whatsapp.js";
import { normalizeWhatsAppPhone } from "./whatsappPhone.js";
import { getWhatsAppCredentialsView } from "./whatsappCredentials.js";
import {
  buildContentVariables,
  buildWhatsAppVars,
  missingTemplateVariables,
  pickDelayMs,
  renderWhatsAppBody,
} from "./whatsappSend.js";
import { bodyComponentsFromVariables, sendTemplateMessage, WhatsAppSendError } from "../services/whatsapp.js";
import { headerComponentForTemplate } from "./whatsappTemplateHeader.js";
import { locationHeaderForSend } from "./whatsappTemplateLocation.js";
import { marketingCooldownUntil } from "./whatsappCooldown.js";
import { isHardStopEnabled } from "../config/hardStop.js";
import { claimWhatsAppItem } from "./hardStop.js";
import { DeferJobError } from "../queue/engine.js";
import { enqueueWhatsAppBulkSend } from "../queue/queues.js";
import {
  checkBeforeItem,
  claimLedger,
  endRunNow,
  finishScheduledRun,
  itemsForWindow,
  ledgerFor,
  markLedgerSkipped,
  scheduleTimezone,
  SendScheduleError,
  setLedger,
  splitCandidates,
  type ScheduleChannelAdapter,
} from "./sendSchedule.js";

const CH = "whatsapp";

async function activeContacts() {
  const rows = await prisma.whatsAppContact.findMany({
    where: { status: "ACTIVE", archivedAt: null },
    orderBy: { createdAt: "asc" },
    select: { id: true, phone: true, firstName: true, lastName: true, industry: true, businessName: true, gender: true, createdAt: true, updatedAt: true },
  });
  return rows.map((r) => ({ ...r, contactId: r.id, addedAt: r.createdAt }));
}

export const whatsappScheduleAdapter: ScheduleChannelAdapter = {
  async validate(_channel, cfg) {
    if (!cfg.templateId) throw new SendScheduleError("Pick a WhatsApp template");
    const t = await prisma.whatsAppTemplate.findUnique({ where: { id: cfg.templateId }, select: { providerTemplateName: true, name: true } });
    if (!t) throw new SendScheduleError("That WhatsApp template does not exist any more");
    if (!t.providerTemplateName) throw new SendScheduleError(`Template "${t.name}" has no Meta template name, so it can't be sent`);
  },

  async start(run: ScheduledSendRun, cfg: SendScheduleConfig, lastRunAt: Date | null) {
    const template = await prisma.whatsAppTemplate.findUnique({ where: { id: cfg.templateId! } });
    if (!template) return endRunNow(run.id, "failed", "The WhatsApp template was deleted — save the schedule again");
    if (!template.providerTemplateName) return endRunNow(run.id, "failed", `Template "${template.name}" has no Meta template name`);
    if (!(await getWhatsAppCredentialsView()).configured) {
      return endRunNow(run.id, "not_started", "Not started: WhatsApp is not set up (Settings → WhatsApp)");
    }

    const members = await activeContacts();
    const ledger = await ledgerFor(CH, template.id, members.map((m) => m.contactId));
    const { pending, duplicate } = splitCandidates(members, ledger, lastRunAt);
    const minDelaySec = cfg.gapMinSeconds ?? whatsappConfig.minDelaySec;
    const maxDelaySec = Math.max(minDelaySec, cfg.gapMaxSeconds ?? whatsappConfig.maxDelaySec);
    const windowCap = itemsForWindow(windowLengthMinutes(cfg.windowStart, cfg.windowEnd), minDelaySec);
    const limit = cfg.contactsPerRun ?? null;
    const cap = limit != null ? Math.min(limit, windowCap) : windowCap;

    type Item = {
      whatsappContactId: string;
      templateId: string;
      phone: string;
      name: string | null;
      businessName: string | null;
      body: string;
      contentVariables: Record<string, string>;
      status: "QUEUED" | "SKIPPED";
      error: string | null;
    };
    const seed = (m: (typeof members)[number]) => {
      const phone = normalizeWhatsAppPhone(m.phone, whatsappConfig.defaultCountryCode) ?? "";
      const vars = buildWhatsAppVars({ ...m, phone });
      return {
        whatsappContactId: m.id,
        templateId: template.id,
        phone,
        name: [m.firstName, m.lastName].filter(Boolean).join(" ") || null,
        businessName: displayIndustry(m),
        body: renderWhatsAppBody(template.body, vars),
        contentVariables: buildContentVariables(template, vars),
        vars,
      };
    };
    const items: Item[] = duplicate.map(({ member, sentAt }) => {
      const { vars: _v, ...s } = seed(member);
      return { ...s, status: "SKIPPED" as const, error: alreadyRunMessage(sentAt, cfg.timezone) };
    });
    // Oldest first until `cap` contacts are queued. A contact that can't be sent (no number, an empty variable) is
    // skipped on the way and doesn't use up a slot.
    let queued = 0;
    let looked = 0;
    for (const m of pending) {
      if (queued >= cap) break;
      looked++;
      const { vars, ...s } = seed(m);
      const missing = missingTemplateVariables(template, vars);
      const reason = !s.phone
        ? "no valid phone number"
        : missing.length
          ? `no value for ${missing.map((x) => `{{${x}}}`).join(", ")} — WhatsApp templates can't send an empty variable`
          : null;
      items.push({ ...s, status: reason ? "SKIPPED" : "QUEUED", error: reason });
      if (reason) await markLedgerSkipped(CH, template.id, m.contactId, run.id, reason);
      else queued++;
    }
    const waiting = pending.length - looked;
    if (items.length === 0) return endRunNow(run.id, "nothing_to_do", "No new WhatsApp contacts");
    // More are waiting because of "Contacts per run" (not the window): finishing them all = "stopped by: limit".
    const cutByLimit = limit != null && waiting > 0 && queued >= limit;

    const batch = await prisma.whatsAppSendBatch.create({
      data: { templateId: template.id, minDelaySec, maxDelaySec, total: items.length, items: { create: items } },
    });
    const linked = await prisma.scheduledSendRun.update({
      where: { id: run.id },
      data: { batchId: batch.id, stopReason: cutByLimit ? "limit" : null },
    });
    await enqueueWhatsAppBulkSend({ batchId: batch.id });
    logger.info(
      {
        channel: CH,
        runId: run.id,
        batchId: batch.id,
        windowEndAt: run.windowEndAt.toISOString(),
        toSend: queued,
        contactsPerRun: limit,
        gapSeconds: [minDelaySec, maxDelaySec],
        alreadySent: duplicate.length,
        waitingForLaterRuns: waiting,
      },
      "scheduled run started",
    );
    return linked;
  },

  async batchState(batchId) {
    const b = await prisma.whatsAppSendBatch.findUnique({ where: { id: batchId }, select: { status: true } });
    return b?.status ?? null;
  },

  async closeBatch(run, status, note) {
    const counts: Record<string, number> = {};
    if (run.batchId) {
      await prisma.whatsAppSendBatch.updateMany({ where: { id: run.batchId, status: "RUNNING" }, data: { status: "DONE", nextItemAt: null } });
      if (status.startsWith("stopped_")) {
        await prisma.whatsAppSend.updateMany({
          where: { batchId: run.batchId, status: "QUEUED" },
          data: { error: `${note ?? "Stopped"} — waits for the next scheduled run` },
        });
      }
      const rows = await prisma.whatsAppSend.groupBy({ by: ["status"], where: { batchId: run.batchId }, _count: { _all: true } });
      for (const r of rows) counts[r.status] = r._count._all;
    }
    return {
      sent: (counts.SENT ?? 0) + (counts.DELIVERED ?? 0) + (counts.READ ?? 0),
      failed: counts.FAILED ?? 0,
      skipped: counts.SKIPPED ?? 0,
    };
  },

  async pendingLeft(run) {
    const members = await activeContacts();
    const ledger = await ledgerFor(CH, run.templateId, members.map((m) => m.contactId));
    return members.filter((m) => !ledger.has(m.contactId)).length;
  },

  async progress(run) {
    if (!run.batchId) return null;
    const rows = await prisma.whatsAppSend.groupBy({ by: ["status"], where: { batchId: run.batchId }, _count: { _all: true } });
    const c: Record<string, number> = {};
    for (const r of rows) c[r.status] = r._count._all;
    const sent = (c.SENT ?? 0) + (c.DELIVERED ?? 0) + (c.READ ?? 0);
    const failed = c.FAILED ?? 0;
    return { sent, failed, toSend: sent + failed + (c.QUEUED ?? 0) + (c.SENDING ?? 0) };
  },

  async stats(_cfg, timezone) {
    const since = startOfTodayIn(timezone);
    const [totalContacts, sentToday, scheduledSentToday] = await Promise.all([
      prisma.whatsAppContact.count({ where: { archivedAt: null } }),
      prisma.whatsAppSend.count({ where: { sentAt: { gte: since } } }),
      prisma.scheduledSendLedger.count({ where: { channel: CH, status: "sent", sentAt: { gte: since } } }),
    ]);
    return { totalContacts, sentToday, scheduledSentToday };
  },
};

/**
 * Called by the WhatsApp drip worker (queue/whatsappBulkSend.ts) for every batch while ENABLE_WHATSAPP_SCHEDULE is
 * on. { handled: false } = not a scheduled batch: the worker runs its usual code. Otherwise this sends at most one
 * message, then defers by the usual random gap (never past the window's end), or closes the run.
 */
export async function scheduledWhatsAppStep(batchId: string): Promise<{ handled: false } | { handled: true; result: unknown }> {
  const run = await prisma.scheduledSendRun.findUnique({ where: { batchId } });
  if (!run || run.channel !== CH) return { handled: false };
  if (run.status !== "running") return { handled: true, result: { skipped: `scheduled run ${run.status}` } };

  const batch = await prisma.whatsAppSendBatch.findUnique({ where: { id: batchId }, include: { template: true } });
  if (!batch || batch.status !== "RUNNING") {
    await finishScheduledRun(run.id, "cancelled", "Stopped from the Send Queue or by a hard stop");
    return { handled: true, result: { stopped: batch?.status ?? "gone" } };
  }

  // Before EACH message: the window's end and the Enable/Disable switch.
  const stop = await checkBeforeItem(run);
  if (stop) return { handled: true, result: { stopped: stop.status, run: await finishScheduledRun(run.id, stop.status, stop.note) } };

  const item = await prisma.whatsAppSend.findFirst({ where: { batchId, status: "QUEUED" }, orderBy: { createdAt: "asc" } });
  if (!item) return { handled: true, result: { done: true, run: await finishScheduledRun(run.id, "done", null) } };

  // Meta 131049 cooldown: skipped like a manual send; not claimed, so a later run tries again.
  const cooldownUntil = await marketingCooldownUntil(item.phone, batch.template);
  if (cooldownUntil) {
    await prisma.whatsAppSend.updateMany({
      where: { id: item.id, status: "QUEUED" },
      data: {
        status: "SKIPPED",
        error: `Meta 131049 cooldown: a marketing template to this number was refused recently — send again after ${cooldownUntil.toISOString()}`,
      },
    });
    return afterItem(run, batchId, batch.minDelaySec, batch.maxDelaySec, false);
  }

  const claimed = isHardStopEnabled()
    ? await claimWhatsAppItem(batchId, item.id)
    : (await prisma.whatsAppSend.updateMany({ where: { id: item.id, status: "QUEUED" }, data: { status: "SENDING" } })).count === 1;
  if (!claimed) throw new DeferJobError(new Date(Date.now() + 1000));

  const contactId = item.whatsappContactId;
  const lock = contactId ? await claimLedger(CH, batch.templateId, contactId, run.id) : ({ kind: "busy" } as const);
  if (lock.kind === "already_sent") {
    await prisma.whatsAppSend.update({
      where: { id: item.id },
      data: { status: "SKIPPED", error: alreadyRunMessage(lock.sentAt, await scheduleTimezone(CH)) },
    });
    return afterItem(run, batchId, batch.minDelaySec, batch.maxDelaySec, false);
  }
  if (lock.kind === "busy") {
    await prisma.whatsAppSend.update({
      where: { id: item.id },
      data: {
        status: "SKIPPED",
        error: contactId ? "Another scheduled run is sending this contact right now. Skipped." : "The WhatsApp contact was deleted. Skipped.",
      },
    });
    return afterItem(run, batchId, batch.minDelaySec, batch.maxDelaySec, false);
  }

  // Same send as a manual WhatsApp drip (queue/whatsappBulkSend.ts).
  try {
    if (!batch.template.providerTemplateName) {
      throw new WhatsAppSendError(`template "${batch.template.name}" has no Meta template name`, false);
    }
    const contentVariables = (item.contentVariables ?? {}) as Record<string, string>;
    // LOCATION header template (0060): the batch's location, else the template's default. None → FAILED, no Meta call.
    const location = locationHeaderForSend(batch.template, batch);
    const header = location
      ? null
      : await headerComponentForTemplate(batch.template.id).catch((err) => {
          throw new WhatsAppSendError(`header media: ${err instanceof Error ? err.message : String(err)}`, false);
        });
    if (header) {
      await prisma.whatsAppSendMedia.upsert({
        where: { sendId: item.id },
        create: { sendId: item.id, mediaId: header.mediaId, role: "header" },
        update: { mediaId: header.mediaId },
      });
    }
    const body = bodyComponentsFromVariables(contentVariables) ?? [];
    const components = location ? [location, ...body] : header ? [header.component, ...body] : body;
    const { providerMessageId } = await sendTemplateMessage({
      to: item.phone,
      templateName: batch.template.providerTemplateName,
      languageCode: batch.template.languageCode,
      components: components.length ? components : undefined,
    });
    const now = new Date();
    await setLedger(CH, batch.templateId, contactId!, { status: "sent", sentAt: now });
    await prisma.whatsAppSend.update({
      where: { id: item.id },
      data: { status: "SENT", provider: "meta", providerMessageId, sentAt: now, error: null },
    });
    // "Remove contact from list after send" (default off): only a send that succeeded archives the contact.
    await archiveWhatsAppContactAfterSend(contactId!).catch((err) =>
      logger.warn({ contactId, err: err instanceof Error ? err.message : String(err) }, "whatsapp archive after send failed"),
    );
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    await setLedger(CH, batch.templateId, contactId!, { status: "failed", error: message });
    await prisma.whatsAppSend.update({
      where: { id: item.id },
      data: {
        status: "FAILED",
        provider: "meta",
        failedAt: new Date(),
        errorCode: err instanceof WhatsAppSendError ? (err.code ?? null) : null,
        error: message.slice(0, 2000),
      },
    });
    logger.warn({ channel: CH, runId: run.id, batchId, itemId: item.id, err: message }, "scheduled WhatsApp message failed — continuing run");
  }
  return afterItem(run, batchId, batch.minDelaySec, batch.maxDelaySec, true);
}

async function afterItem(
  run: ScheduledSendRun,
  batchId: string,
  minDelaySec: number,
  maxDelaySec: number,
  sentSomething: boolean,
): Promise<{ handled: true; result: unknown }> {
  // A cancel that landed mid-send stops here.
  const fresh = await prisma.whatsAppSendBatch.findUnique({ where: { id: batchId }, select: { status: true } });
  if (fresh?.status !== "RUNNING") {
    await finishScheduledRun(run.id, "cancelled", "Stopped from the Send Queue or by a hard stop");
    return { handled: true, result: { stopped: fresh?.status ?? "gone" } };
  }
  const remaining = await prisma.whatsAppSend.count({ where: { batchId, status: "QUEUED" } });
  if (remaining === 0) return { handled: true, result: { done: true, run: await finishScheduledRun(run.id, "done", null) } };
  const gap = sentSomething ? pickDelayMs(minDelaySec, maxDelaySec) : 1000;
  const runAt = new Date(Math.min(Date.now() + gap, run.windowEndAt.getTime()));
  await prisma.whatsAppSendBatch.update({ where: { id: batchId }, data: { nextItemAt: runAt } });
  throw new DeferJobError(runAt);
}

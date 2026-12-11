// Call follow-ups (Phase C) — the SEPARATE sender for one WhatsApp follow-up message.
//
// It does not change the existing WhatsApp send path (domain/whatsappSend.ts createWhatsAppSendBatch, which can only
// fill the contact's name, business and phone). It writes the same rows that function writes — one WhatsAppSendBatch
// with one QUEUED WhatsAppSend, the send log every WhatsApp page reads — but with the placeholder values this feature
// assembled (contact, client, industry, listing; the listing's photo as a LINK in a body placeholder), and hands the
// batch to the SAME queue (enqueueWhatsAppBulkSend). The existing worker (queue/whatsappBulkSend.ts) then sends the
// stored values unchanged through the same Meta sender (services/whatsapp.ts sendTemplateMessage), with its own checks:
// Hard stop, Meta's 131049 cooldown, the send window of a schedule batch (none here), and delivery tracking by webhook.

import { whatsappConfig } from "../../config/whatsapp.js";
import { logger } from "../../logger.js";
import { prisma } from "../../prisma.js";
import { enqueueWhatsAppBulkSend } from "../../queue/queues.js";

export interface FollowUpMessage {
  /** The copy's source WhatsApp template: the worker sends its Meta name and language. */
  templateId: string;
  /** Normalised WhatsApp number (digits, country code first). */
  phone: string;
  whatsappContactId: string | null;
  name: string | null;
  businessName: string | null;
  /** The message as the customer reads it (the send log's text). */
  body: string;
  /** The template's placeholders in order ({{1}}, {{2}}, … for Meta). */
  placeholders: readonly string[];
  values: Record<string, string>;
}

/** {"1": value of the first placeholder, "2": …} — the shape the existing worker sends (bodyComponentsFromVariables). */
export function contentVariablesFor(placeholders: readonly string[], values: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  placeholders.forEach((p, i) => {
    out[String(i + 1)] = values[p] ?? "";
  });
  return out;
}

/** Queue ONE follow-up message on the existing WhatsApp queue; returns the batch id. */
export async function createFollowUpBatch(m: FollowUpMessage): Promise<string> {
  const { minDelaySec, maxDelaySec } = whatsappConfig;
  const batch = await prisma.whatsAppSendBatch.create({
    data: {
      templateId: m.templateId,
      minDelaySec,
      maxDelaySec,
      total: 1,
      items: {
        create: [
          {
            templateId: m.templateId,
            whatsappContactId: m.whatsappContactId,
            phone: m.phone,
            name: m.name,
            businessName: m.businessName,
            body: m.body,
            contentVariables: contentVariablesFor(m.placeholders, m.values),
            status: "QUEUED",
            error: null,
          },
        ],
      },
    },
  });
  await enqueueWhatsAppBulkSend({ batchId: batch.id });
  logger.info({ batchId: batch.id }, "call follow-ups: one WhatsApp follow-up queued");
  return batch.id;
}

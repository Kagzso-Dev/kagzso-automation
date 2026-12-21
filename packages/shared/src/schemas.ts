import { z } from "zod";
import { AI_CALL_CONTACT_GENDERS } from "./aiCalls.js";
import { industryInput } from "./industry.js";
import { toContactPhone, toWhatsAppDigits } from "./phone.js";
import { templateImageEntry } from "./templateImages.js";
import { STORED_HEADER_TYPES, templateLocationInput } from "./whatsappTemplates.js";

/* ------------------------------------------------------------------ shared enums */

export const contactStatus = z.enum(["ACTIVE", "UNSUBSCRIBED", "BOUNCED", "COMPLAINED"]);
export const scheduleType = z.enum(["ONCE", "RECURRING"]);
export const campaignStatus = z.enum([
  "DRAFT",
  "SCHEDULED",
  "SENDING",
  "SENT",
  "PAUSED",
  "FAILED",
]);
export const emailStatus = z.enum([
  "QUEUED",
  "SENT",
  "DELIVERED",
  "OPENED",
  "CLICKED",
  "BOUNCED",
  "COMPLAINED",
  "FAILED",
]);
export const role = z.enum(["ADMIN", "EDITOR"]);

/* ------------------------------------------------------------------ auth */

export const loginInput = z.object({
  email: z.string().email(),
  password: z.string().min(1),
});
export type LoginInput = z.infer<typeof loginInput>;

export const refreshInput = z.object({
  refreshToken: z.string().min(10),
});

/* ------------------------------------------------------------------ contacts */

export const customFields = z.record(z.string(), z.union([z.string(), z.number(), z.boolean()]));

/**
 * Email-contact phone: any formatting accepted on input. Indian numbers are
 * stored as the 10-digit national number (as always); other countries as E.164
 * ("+971501234567"). Numbers without a country code are taken as Indian.
 */
export const phoneNumber = z.string().transform((s, ctx) => {
  const r = toContactPhone(s);
  if (!r.ok) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: "Phone number must contain exactly 10 digits (India), or start with + and a country code",
    });
    return z.NEVER;
  }
  return r.phone;
});

const contactGender = z.enum(AI_CALL_CONTACT_GENDERS);

export const createContactInput = z.object({
  email: z.string().email(),
  firstName: z.string().max(120).optional(),
  lastName: z.string().max(120).optional(),
  phone: phoneNumber.optional(),
  industry: industryInput,
  businessName: z.string().max(160).optional(),
  /** Absent / "unspecified" on a new contact: guessed from the name. */
  gender: contactGender.optional(),
  customFields: customFields.optional(),
});
export type CreateContactInput = z.infer<typeof createContactInput>;

export const updateContactInput = createContactInput.partial().extend({
  status: contactStatus.optional(),
  // Nullable so the editor can clear an optional field that was previously set.
  firstName: z.string().max(120).nullable().optional(),
  lastName: z.string().max(120).nullable().optional(),
  phone: phoneNumber.nullable().optional(),
  businessName: z.string().max(160).nullable().optional(),
});

export const listContactsQuery = z.object({
  search: z.string().optional(),
  // "ARCHIVED" = the contacts "Remove contact from list after send" archived (0048); any other value lists active ones.
  status: z.union([contactStatus, z.literal("ARCHIVED")]).optional(),
  listId: z.string().optional(),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(200).default(50),
});

/* ------------------------------------------------------------------ approved domains */

/** Normalise user input ("@Gmail.com ", "https://mail.google.com/") to a bare host. */
export function normaliseDomain(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//, "")
    .replace(/^@/, "")
    .replace(/\/.*$/, "")
    .trim();
}

const domainPattern = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/;

export const allowedDomainInput = z.object({
  domain: z
    .string()
    .min(1, "Domain is required")
    .transform(normaliseDomain)
    .pipe(z.string().regex(domainPattern, "Enter a valid domain, e.g. gmail.com")),
});
export type AllowedDomainInput = z.infer<typeof allowedDomainInput>;

/**
 * Settings → Domain mode (behind ENABLE_DOMAIN_BLOCKLIST). ALLOWLIST = only Approved domains are
 * emailed (the default, and always when the flag is off); BLOCKLIST = every domain except Blocked ones.
 */
export const DOMAIN_MODES = ["ALLOWLIST", "BLOCKLIST"] as const;
export type DomainMode = (typeof DOMAIN_MODES)[number];
export const domainModeInput = z.object({ mode: z.enum(DOMAIN_MODES) });

/** A Blocked domain: the same normalisation and validation as an Approved one. */
export const blockedDomainInput = allowedDomainInput;

/* ------------------------------------------------------------------ lists */

export const createListInput = z.object({
  name: z.string().min(1).max(160),
  description: z.string().max(1000).optional(),
});
export const updateListInput = createListInput.partial();

export const listMembersInput = z.object({
  add: z.array(z.string()).default([]),
  remove: z.array(z.string()).default([]),
  // Convenience shape for adding a single contact: POST { contactId }.
  contactId: z.string().min(1).optional(),
});

/* ------------------------------------------------------------------ templates */

export const templateKind = z.enum(["LETTER", "MEETING"]);
export type TemplateKind = z.infer<typeof templateKind>;

/** One call-to-action link in the template's link panel. `url` may hold {{vars}}. */
export const templateLink = z.object({
  label: z.string().min(1).max(120),
  url: z.string().min(1).max(2000),
});
export type TemplateLink = z.infer<typeof templateLink>;

/** One "▶ Watch video" button. `url` may hold {{vars}}; `label` overrides the caption. */
export const templateVideo = z.object({
  url: z.string().min(1).max(2000),
  label: z.string().max(120).optional(),
});
export type TemplateVideo = z.infer<typeof templateVideo>;

/**
 * Structured meeting details for a MEETING template. Every field is optional so
 * the editor can fill them in incrementally. `startAt` / `endAt` accept either an
 * ISO 8601 date-time ("2026-09-15T14:00") or a {{variable}} resolved per send.
 */
export const templateMeeting = z.object({
  title: z.string().max(200).optional(),
  location: z.string().max(300).optional(),
  joinUrl: z.string().max(2000).optional(),
  startAt: z.string().max(120).optional(),
  endAt: z.string().max(120).optional(),
  timezone: z.string().max(80).optional(),
  description: z.string().max(2000).optional(),
});
export type TemplateMeeting = z.infer<typeof templateMeeting>;

const templateFields = z.object({
  name: z.string().min(1).max(160),
  kind: templateKind.default("LETTER"),
  subject: z.string().min(1).max(300),
  // The message written as a plain letter (paragraphs + {{variables}}), not HTML.
  bodyText: z.string().min(1).max(50_000).optional(),
  // Closing / regards block, appended after the body (e.g. "Best regards,\nThe Team").
  signature: z.string().max(2000).optional(),
  // Render-ready HTML. Normally derived from bodyText by the API; may be sent
  // directly as an escape hatch.
  htmlBody: z.string().min(1).optional(),
  textBody: z.string().optional(),
  // Call-to-action links rendered as a button panel after the body.
  links: z.array(templateLink).max(20).default([]),
  // Meeting card details; only rendered when kind = "MEETING".
  meeting: templateMeeting.optional(),
  // Legacy single image field, kept for older templates / API callers. New edits
  // use `images`; the renderer merges this ahead of that array. `nullish` so the
  // editor can clear it.
  imageUrl: z.string().max(2000).nullish(),
  // Legacy single video link, kept for older templates. New edits use `videos`.
  videoUrl: z.string().max(2000).nullish(),
  // Images embedded in the email body — hosted image URLs. Each is placed at its
  // own placeholder ({{image}}, {{image_2}}, {{image_3}} …) if the message has
  // one, otherwise stacked at the top of the body in order. An entry is a plain URL
  // (as before) or { url, size?, alt?, naturalWidth?, name? } — the image size
  // controls (templateImages.ts, ENABLE_IMAGE_SIZE_CONTROLS).
  images: z.array(templateImageEntry).max(10).nullish(),
  // "▶ Watch video" buttons (email clients can't embed players). Placeholders
  // {{video_link}}, {{video_link_2}} … mirror the images; unplaced buttons follow
  // the message body.
  videos: z.array(templateVideo).max(10).nullish(),
  variables: z.array(z.string()).default([]),
});

const requireBody = (
  v: { bodyText?: string; htmlBody?: string },
  ctx: z.RefinementCtx,
) => {
  if (!v.bodyText?.trim() && !v.htmlBody?.trim()) {
    ctx.addIssue({ code: "custom", path: ["bodyText"], message: "Message body is required" });
  }
};

export const createTemplateInput = templateFields.superRefine(requireBody);
export type CreateTemplateInput = z.infer<typeof createTemplateInput>;

export const updateTemplateInput = templateFields.partial();

export const previewTemplateInput = z.object({
  variables: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])).default({}),
});

export const sendTestInput = z.object({
  to: z.string().email(),
  variables: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])).default({}),
});

/** Manually send one template to one existing contact, through the real send pipeline. */
export const sendManualEmailInput = z.object({
  templateId: z.string().min(1),
});
export type SendManualEmailInput = z.infer<typeof sendManualEmailInput>;

/**
 * Manually send one template to many existing contacts as a paced drip batch
 * (one send at a time with a random gap). Ineligible contacts are recorded as
 * skipped rather than rejecting the whole request.
 */
export const sendManualBulkInput = z.object({
  templateId: z.string().min(1),
  contactIds: z.array(z.string().min(1)).min(1, "Select at least one contact").max(500),
  // Lead-generation flow: delete every targeted contact once the batch finishes.
  purgeAfter: z.boolean().default(false),
});
export type SendManualBulkInput = z.infer<typeof sendManualBulkInput>;

/**
 * Filter for the Send Queue batch-history lists. Both the email
 * (ManualSendBatch) and WhatsApp (whatsapp_send_batches) status enums are
 * RUNNING | DONE | CANCELLED, so one schema serves both channels.
 */
export const sendBatchHistoryQuery = z.object({
  status: z.enum(["RUNNING", "DONE", "CANCELLED"]).optional(),
  /** The Send Queue search box: batch ID, template, or a recipient's name / email / phone (listSearch.ts). */
  search: z.string().trim().max(200).optional(),
});
export type SendBatchHistoryQuery = z.infer<typeof sendBatchHistoryQuery>;

/* ------------------------------------------------------------------ settings */

/**
 * Min/max seconds waited between the individual sends of a manual bulk ("drip")
 * send. Both ends inclusive; min may equal max (a fixed delay).
 */
export const bulkSendSettingsInput = z
  .object({
    minDelaySec: z.coerce.number().int().min(1).max(3600),
    maxDelaySec: z.coerce.number().int().min(1).max(3600),
  })
  .superRefine((v, ctx) => {
    if (v.minDelaySec > v.maxDelaySec) {
      ctx.addIssue({
        code: "custom",
        path: ["maxDelaySec"],
        message: "Maximum must be greater than or equal to the minimum",
      });
    }
  });
export type BulkSendSettingsInput = z.infer<typeof bulkSendSettingsInput>;

/* ------------------------------------------------------------------ campaigns */

export const createCampaignInput = z
  .object({
    name: z.string().min(1, "Name is required").max(160),
    templateId: z.string().min(1, "Pick a template"),
    listId: z.string().min(1, "Pick a list"),
    scheduleType,
    // The form sends the field it doesn't use as `null` — accept that as "unset".
    sendAt: z.coerce.date().nullish(),
    cronExpression: z.string().max(120).nullish(),
  })
  .superRefine((val, ctx) => {
    if (val.scheduleType === "ONCE") {
      if (!val.sendAt) {
        ctx.addIssue({
          code: "custom",
          path: ["sendAt"],
          message: "Pick a date and time to send",
        });
      } else if (val.sendAt.getTime() <= Date.now()) {
        ctx.addIssue({
          code: "custom",
          path: ["sendAt"],
          message: "Send date and time must be in the future",
        });
      }
    }
    if (val.scheduleType === "RECURRING" && !val.cronExpression) {
      ctx.addIssue({
        code: "custom",
        path: ["cronExpression"],
        message: "Choose how often this campaign repeats",
      });
    }
  });
export type CreateCampaignInput = z.infer<typeof createCampaignInput>;

export const updateCampaignInput = z
  .object({
    name: z.string().min(1).max(160).optional(),
    templateId: z.string().min(1).optional(),
    listId: z.string().min(1).optional(),
    scheduleType: scheduleType.optional(),
    sendAt: z.coerce.date().nullable().optional(),
    cronExpression: z.string().max(120).nullable().optional(),
  })
  .superRefine((val, ctx) => {
    if (val.sendAt && val.sendAt.getTime() <= Date.now()) {
      ctx.addIssue({ code: "custom", path: ["sendAt"], message: "sendAt must be in the future" });
    }
  });

/* ------------------------------------------------------------------ triggers */

export const conditionOp = z.enum(["eq", "ne", "contains", "exists", "gt", "lt"]);
export const triggerCondition = z.object({
  field: z.string().min(1), // dot-path into the webhook payload
  op: conditionOp,
  value: z.union([z.string(), z.number(), z.boolean()]).optional(),
});
export type TriggerCondition = z.infer<typeof triggerCondition>;

export const createTriggerInput = z.object({
  name: z.string().min(1).max(160),
  eventKey: z
    .string()
    .min(1)
    .max(80)
    .regex(/^[a-z0-9][a-z0-9_.-]*$/, "lowercase letters, digits, dot, dash, underscore"),
  templateId: z.string().min(1),
  conditions: z.array(triggerCondition).default([]),
  active: z.boolean().default(true),
});
export const updateTriggerInput = createTriggerInput.partial();

export const triggerWebhookInput = z.object({
  contactEmail: z.string().email(),
  // Optional identity so the same event isn't sent twice; defaults to a hash of the payload.
  dedupeKey: z.string().max(200).optional(),
  // Upsert the contact if they don't exist yet.
  contact: z
    .object({
      firstName: z.string().max(120).optional(),
      lastName: z.string().max(120).optional(),
      // The full name under any of these, when firstName / lastName aren't sent.
      name: z.string().max(240).optional(),
      fullName: z.string().max(240).optional(),
      customerName: z.string().max(240).optional(),
      contactName: z.string().max(240).optional(),
      customFields: customFields.optional(),
    })
    .optional(),
  payload: z.record(z.string(), z.unknown()).default({}),
});
export type TriggerWebhookInput = z.infer<typeof triggerWebhookInput>;

/* ------------------------------------------------------------------ api keys */

export const createApiKeyInput = z.object({
  name: z.string().min(1).max(120),
});

/* ------------------------------------------------------------------ whatsapp (isolated from email) */

export const whatsAppContactStatus = z.enum(["ACTIVE", "UNSUBSCRIBED", "BLOCKED", "PAUSED"]); // PAUSED: migration 0047

/**
 * WhatsApp "to" (recipient) phone: any formatting accepted on input, stored as
 * digits with country code and no '+' (919876543210). No country code = +91.
 * Indian numbers must be mobiles (10 digits starting 6-9); other countries need
 * a valid international length.
 */
export const whatsAppPhone = z.string().transform((s, ctx) => {
  const digits = toWhatsAppDigits(s, "91");
  if (!digits) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: "Enter a valid WhatsApp number: +91 and 10 digits starting with 6-9, or another country code and number",
    });
    return z.NEVER;
  }
  return digits;
});

export const createWhatsAppContactInput = z.object({
  phone: whatsAppPhone,
  firstName: z.string().max(120).optional(),
  lastName: z.string().max(120).optional(),
  industry: industryInput,
  businessName: z.string().max(160).optional(),
  gender: contactGender.optional(),
});
export type CreateWhatsAppContactInput = z.infer<typeof createWhatsAppContactInput>;

export const updateWhatsAppContactInput = createWhatsAppContactInput.partial().extend({
  status: whatsAppContactStatus.optional(),
  // Nullable so the editor can clear a previously set optional field.
  firstName: z.string().max(120).nullable().optional(),
  lastName: z.string().max(120).nullable().optional(),
  businessName: z.string().max(160).nullable().optional(),
});

export const listWhatsAppContactsQuery = z.object({
  search: z.string().optional(),
  // "ARCHIVED" = archived by "Remove contact from list after send" (0048); other values list active contacts.
  status: z.union([whatsAppContactStatus, z.literal("ARCHIVED")]).optional(),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(200).default(50),
});

const whatsAppLanguageCode = z
  .string()
  .trim()
  .regex(/^[a-z]{2,3}(_[A-Za-z]{2,4})?$/, "Enter a Meta template language code, e.g. en or en_US");

/**
 * Meta-approved message template. The template itself is created and approved
 * in WhatsApp Manager; it is registered here by its exact name + language.
 */
const whatsAppTemplateFields = z.object({
  name: z.string().min(1).max(160),
  providerTemplateName: z
    .string()
    .trim()
    .regex(/^[a-z0-9_]{1,512}$/, "Enter the exact Meta template name (lowercase letters, digits, underscores)"),
  languageCode: whatsAppLanguageCode,
  body: z.string().min(1).max(4000),
  variables: z.array(z.string().min(1).max(60)).max(20).default([]),
  // Meta allows up to 10 quick-reply buttons on a template.
  buttonLabels: z.array(z.string().min(1).max(40)).max(10).default([]),
  // Meta header format, read from Meta (create / import / register), never typed. Omitted: left as is (null = none).
  headerType: z.enum(STORED_HEADER_TYPES).nullable().optional(),
});

export const createWhatsAppTemplateInput = whatsAppTemplateFields.extend({
  languageCode: whatsAppLanguageCode.default("en"),
});
export type CreateWhatsAppTemplateInput = z.infer<typeof createWhatsAppTemplateInput>;

// Built from the default-free fields so an omitted languageCode on update
// leaves the stored value alone instead of resetting it to "en".
export const updateWhatsAppTemplateInput = whatsAppTemplateFields.partial();

/**
 * Bulk WhatsApp send. `source` picks the recipient table: "whatsapp" resolves
 * ids against whatsapp_contacts, "contacts" reads phone/name (read-only) from
 * the email contacts table to seed a send from the Contacts page.
 */
export const sendWhatsAppBulkInput = z.object({
  templateId: z.string().min(1),
  contactIds: z.array(z.string().min(1)).min(1, "Select at least one contact").max(500),
  source: z.enum(["whatsapp", "contacts"]),
  // Lead-generation flow: delete every targeted recipient once the batch finishes.
  purgeAfter: z.boolean().default(false),
  // LOCATION header templates only: the location for this send, instead of the template's default one.
  headerLocation: templateLocationInput.optional(),
});
export type SendWhatsAppBulkInput = z.infer<typeof sendWhatsAppBulkInput>;

const metaNumericId = z.string().trim().regex(/^\d{0,32}$/, "Digits only");

/**
 * Meta WhatsApp Cloud API credentials entered from the Settings page, saved as
 * a DB override on top of .env. Every field is optional and independent: omit
 * a field to leave it unchanged, or send "" to clear that override and fall
 * back to .env.
 */
export const whatsAppCredentialsInput = z.object({
  accessToken: z.string().trim().max(1024).optional(),
  phoneNumberId: metaNumericId.optional(),
  wabaId: metaNumericId.optional(),
  appSecret: z.string().trim().max(128).optional(),
  webhookVerifyToken: z.string().trim().max(256).optional(),
});
export type WhatsAppCredentialsInput = z.infer<typeof whatsAppCredentialsInput>;

const EMAIL_ADDR = "[^<>@\\s]+@[^<>@\\s]+\\.[^<>@\\s]+";
const FROM_RE = new RegExp(`^(${EMAIL_ADDR}|[^<>]*<${EMAIL_ADDR}>)$`);

/**
 * Settings → Email (SMTP), admins only. Saved as a DB override on top of SMTP_* / EMAIL_FROM in .env. Omit a
 * field to leave it unchanged; send "" (or null for port / secure) to clear it and fall back to .env. The
 * password is write-only: it is stored encrypted and never sent back.
 */
export const smtpSettingsInput = z.object({
  host: z
    .string()
    .trim()
    .max(255)
    .regex(/^[A-Za-z0-9.-]*$/, "Server name only, e.g. smtp.gmail.com")
    .optional(),
  port: z.number().int().min(1).max(65535).nullable().optional(),
  /** true = SSL/TLS from the start (usually port 465); false = STARTTLS (usually 587). */
  secure: z.boolean().nullable().optional(),
  user: z.string().trim().max(320).optional(),
  password: z.string().max(1024).optional(),
  from: z
    .string()
    .trim()
    .max(320)
    .refine((v) => v === "" || FROM_RE.test(v), "Use you@example.com or Name <you@example.com>")
    .optional(),
});
export type SmtpSettingsInputBody = z.infer<typeof smtpSettingsInput>;

export const smtpTestInput = z.object({ to: z.string().trim().email().max(320) });

export const listWhatsAppInboundQuery = z.object({
  phone: z.string().optional(),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(200).default(50),
});

/* ------------------------------------------------------------------ helpers */

export const idParam = z.object({ id: z.string().min(1) });

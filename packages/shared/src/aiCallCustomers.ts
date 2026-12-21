import { z } from "zod";
import { aiCallGreetingDelay, isContactGender, normalizeContactGender, normalizePhoneE164, shortenedBySpreadsheet, type AiCallContactGender } from "./aiCalls.js";
import { BUSINESS_HEADINGS, cleanName, detectNameColumns, EMAIL_HEADINGS, findHeading, GENDER_HEADINGS, INDUSTRY_HEADINGS, PHONE_HEADINGS } from "./contactFields.js";
import { industryInput, NO_BUSINESS_WORDS } from "./industry.js";
import { aiCallLanguage, DEFAULT_AI_CALL_LANGUAGE, type AiCallLanguage } from "./aiCallLanguages.js";

/* ------------------------------------------------------------------ AI Call Customers (isolated) */
// Saved customers for AI voice calls, their call stage and follow-up rules.
// Shared so the browser preview and the API validate identically. Phone
// numbers go through the one normaliser, normalizePhoneE164 (+91 default).

export const AI_CALL_STAGES = [
  "NOT_CALLED",
  "QUEUED",
  "CALLING",
  "NO_ANSWER",
  "FAILED",
  "INTERESTED",
  "NOT_INTERESTED",
  "FOLLOW_UP_NEEDED",
  "CALLBACK_REQUESTED",
  "DO_NOT_CALL",
  "APPROVED",
  "REJECTED",
] as const;
export type AiCallStage = (typeof AI_CALL_STAGES)[number];

export const AI_CALL_STAGE_LABELS: Record<AiCallStage, string> = {
  NOT_CALLED: "Not called",
  QUEUED: "Queued",
  CALLING: "Calling",
  NO_ANSWER: "No answer",
  FAILED: "Failed",
  INTERESTED: "Interested",
  NOT_INTERESTED: "Not interested",
  FOLLOW_UP_NEEDED: "Follow-up needed",
  CALLBACK_REQUESTED: "Callback requested",
  DO_NOT_CALL: "Do not call",
  APPROVED: "Approved",
  REJECTED: "Rejected",
};

/** Stages an admin may pick by hand. Queued / Calling are set by the dialler only. */
export const AI_CALL_MANUAL_STAGES: readonly AiCallStage[] = AI_CALL_STAGES.filter(
  (s) => s !== "QUEUED" && s !== "CALLING",
);

/** Stages that create follow-up drafts (all wait for admin approval). */
export const FOLLOW_UP_STAGES: readonly AiCallStage[] = ["INTERESTED", "FOLLOW_UP_NEEDED", "APPROVED"];

/* ------------------------------------------------------------------ phone display */

/**
 * "+919876543210" → "+91 98765 43210". Other country codes: "+<cc-ish> <rest>"
 * is not reliably splittable, so they are shown as stored. Non-E.164 input is
 * normalised first; anything unparseable is returned unchanged.
 */
export function formatPhoneDisplay(phone: string | null | undefined, defaultCountryCode = "91"): string {
  const raw = String(phone ?? "").trim();
  if (!raw) return "";
  const e164 = normalizePhoneE164(raw, defaultCountryCode);
  if (!e164) return raw;
  const m = /^\+91(\d{5})(\d{5})$/.exec(e164);
  return m ? `+91 ${m[1]} ${m[2]}` : e164;
}

/* ------------------------------------------------------------------ import columns */

export const AI_CALL_CUSTOMER_FIELDS = [
  "customer_name",
  "gender",
  "phone",
  "industry",
  "business_name",
  "follow_up_detail",
  "email",
  "whatsapp_opt_in",
] as const;
export type AiCallCustomerField = (typeof AI_CALL_CUSTOMER_FIELDS)[number];
export type AiCallCustomerColumnMapping = Record<AiCallCustomerField, string | null> & {
  /** A Last Name column, joined after `customer_name` (then the first name). */
  last_name?: string | null;
};

// Name, phone, business and email headings are the shared ones (contactFields.ts). A plain "WhatsApp" column is the
// opt-in here, so it is not read as the phone.
const CUSTOMER_HEADINGS: [Exclude<AiCallCustomerField, "customer_name">, readonly string[]][] = [
  ["phone", PHONE_HEADINGS],
  ["business_name", BUSINESS_HEADINGS],
  ["industry", INDUSTRY_HEADINGS],
  ["gender", GENDER_HEADINGS],
  ["follow_up_detail", ["follow up detail", "follow up details", "follow up", "notes", "note", "remarks", "details"]],
  ["email", EMAIL_HEADINGS],
  ["whatsapp_opt_in", ["whatsapp opt in", "whatsapp", "opt in"]],
];

/** Auto-detect which column holds each field. Alias order is priority; a column is used once. */
export function detectAiCallCustomerColumns(headers: string[]): AiCallCustomerColumnMapping {
  const mapping = Object.fromEntries(AI_CALL_CUSTOMER_FIELDS.map((f) => [f, null])) as AiCallCustomerColumnMapping;
  const used = new Set<string>();
  for (const [field, aliases] of CUSTOMER_HEADINGS) {
    const hit = findHeading(headers, aliases, used);
    if (hit) {
      mapping[field] = hit;
      used.add(hit);
    }
  }
  const { name, last_name } = detectNameColumns(headers, used);
  mapping.customer_name = name;
  if (last_name) mapping.last_name = last_name;
  return mapping;
}

/** yes / y / true / 1 / opted in → true; anything else (incl. blank) → false. */
export function parseOptIn(raw: unknown): boolean {
  return ["yes", "y", "true", "1", "opted in", "opt in", "opt-in", "optin"].includes(
    String(raw ?? "").trim().toLowerCase(),
  );
}

/* ------------------------------------------------------------------ row validation */

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export interface AiCallCustomerRowInput {
  customerName?: string | null;
  gender?: string | null;
  phone?: string | null;
  industry?: string | null;
  businessName?: string | null;
  followUpDetail?: string | null;
  email?: string | null;
  whatsappOptIn?: boolean | string | null;
}

export interface AiCallCustomerRowCheck {
  phone: string | null;
  gender: AiCallContactGender;
  email: string | null;
  /** Blocking — the row is not imported. */
  errors: string[];
  /** Non-blocking — imported with a fallback. */
  warnings: string[];
}

/**
 * Validate one customer row. Errors: missing / invalid phone, a gender value
 * that is missing or not recognised is guessed from the name (a warning, never an error), invalid email.
 */
export function checkAiCallCustomerRow(row: AiCallCustomerRowInput, defaultCountryCode = "91"): AiCallCustomerRowCheck {
  const errors: string[] = [];
  const warnings: string[] = [];
  const rawPhone = String(row.phone ?? "").trim();
  const phone = rawPhone ? normalizePhoneE164(rawPhone, defaultCountryCode) : null;
  if (!rawPhone) errors.push("Missing phone");
  else if (!phone) errors.push(shortenedBySpreadsheet(rawPhone) ? "Invalid phone (shortened by Excel: save the column as text)" : "Invalid phone");

  // Male, Female or Not specified: a missing or unrecognised gender is never an error and never a default. The API
  // guesses it from the name (domain/genderGuess.ts); not known = no Sir / Mam.
  const rawGender = String(row.gender ?? "").trim();
  const gender = normalizeContactGender(rawGender);
  if (!isContactGender(rawGender)) {
    warnings.push(rawGender ? `Gender "${rawGender.slice(0, 20)}" not recognised — guessed from the name` : "No gender — guessed from the name");
  }

  const rawEmail = String(row.email ?? "").trim().toLowerCase();
  const email = rawEmail || null;
  if (email && !EMAIL_RE.test(email)) errors.push("Invalid email");

  if (!cleanName(row.customerName)) warnings.push("No name — greeting without a name");
  return { phone, gender, email, errors, warnings };
}

/* ------------------------------------------------------------------ the contact's business on a call */

/** The most a call is sent (ai_call_customers.businessName's size; an imported cell can be longer). */
export const AI_CALL_BUSINESS_MAX = 160;

/**
 * The contact's business as a call may use it, or null when there is none: empty, whitespace, "—", "N/A", "null" and
 * the like must never reach a call. The voice backend applies the same rule (llm_service.known_business), cross-checked
 * with tests/fixtures/business_cases.json on both sides.
 */
export function knownBusiness(raw: string | null | undefined): string | null {
  const value = String(raw ?? "").replace(/\s+/g, " ").trim();
  const key = value.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");
  return key && !NO_BUSINESS_WORDS.has(key) ? value.slice(0, AI_CALL_BUSINESS_MAX) : null;
}

/* ------------------------------------------------------------------ outcome → stage */

/**
 * Suggested stage once a call has a final status (and maybe an AI-classified
 * outcome from the voice backend). The status decides unanswered / failed
 * calls; the classifier's outcome decides answered ones.
 */
export function stageForCallResult(status: string, outcome: string | null | undefined): AiCallStage {
  const o = (outcome ?? "").toLowerCase();
  if (o === "do_not_call") return "DO_NOT_CALL"; // always wins
  switch (status) {
    case "NO_ANSWER":
    case "BUSY":
      return "NO_ANSWER";
    case "FAILED":
    case "CANCELLED":
      return "FAILED";
  }
  switch (o) {
    case "interested":
      return "INTERESTED";
    case "not_interested":
      return "NOT_INTERESTED";
    case "callback_requested":
      return "CALLBACK_REQUESTED";
    case "no_answer":
    case "busy":
    case "voicemail":
      return "NO_ANSWER";
    case "call_failed":
    case "voice_error": // answered, but the customer heard no AI voice (its text-to-speech or media session failed)
      return "FAILED";
    // hung_up_early (answered, the customer said nothing and hung up) stays Follow-up needed, as "completed" was before.
    default:
      // completed / unknown / not classified yet; also wrong_person: someone else answering, or an
      // unclear identity, is never "not interested" - the stage follows the answer to the pitch.
      return "FOLLOW_UP_NEEDED";
  }
}

/* ------------------------------------------------------------------ no answer retry */

/** Bounds of Settings → No answer retry (the same as the .env values' clamp). 0 attempts = off. */
export const AI_CALL_NO_ANSWER_LIMITS = {
  maxAttempts: { min: 0, max: 20 },
  gapHours: { min: 0, max: 720 },
} as const;

const NO_ANSWER_ATTEMPTS_RULE = `Attempts must be a whole number from ${AI_CALL_NO_ANSWER_LIMITS.maxAttempts.min} to ${AI_CALL_NO_ANSWER_LIMITS.maxAttempts.max} (0 = off)`;
const NO_ANSWER_GAP_RULE = `Hours must be a whole number from ${AI_CALL_NO_ANSWER_LIMITS.gapHours.min} to ${AI_CALL_NO_ANSWER_LIMITS.gapHours.max}`;

/** PUT /api/settings/ai-call-no-answer-retry */
export const aiCallNoAnswerRetryInput = z
  .object({
    maxAttempts: z
      .number({ invalid_type_error: NO_ANSWER_ATTEMPTS_RULE, required_error: NO_ANSWER_ATTEMPTS_RULE })
      .int(NO_ANSWER_ATTEMPTS_RULE)
      .min(AI_CALL_NO_ANSWER_LIMITS.maxAttempts.min, NO_ANSWER_ATTEMPTS_RULE)
      .max(AI_CALL_NO_ANSWER_LIMITS.maxAttempts.max, NO_ANSWER_ATTEMPTS_RULE),
    gapHours: z
      .number({ invalid_type_error: NO_ANSWER_GAP_RULE, required_error: NO_ANSWER_GAP_RULE })
      .int(NO_ANSWER_GAP_RULE)
      .min(AI_CALL_NO_ANSWER_LIMITS.gapHours.min, NO_ANSWER_GAP_RULE)
      .max(AI_CALL_NO_ANSWER_LIMITS.gapHours.max, NO_ANSWER_GAP_RULE),
  })
  .strict();
export type AiCallNoAnswerRetryInput = z.infer<typeof aiCallNoAnswerRetryInput>;

/** GET /api/settings/ai-call-no-answer-retry */
export interface AiCallNoAnswerRetryView {
  maxAttempts: number;
  gapHours: number;
  /** "settings" = saved in Settings; "env" = nothing saved, the .env values apply. */
  source: "settings" | "env";
  env: { maxAttempts: number; gapHours: number };
  /** No answer customers (every language, live, callable) by counted attempts: { "1": 12, "2": 4 }. */
  noAnswerByCount: Record<string, number>;
}

/** How many No answer customers a new, lower limit would move to Not interested (0 = off moves nobody). */
export function noAnswerMovedByLimit(noAnswerByCount: Record<string, number>, newMax: number): number {
  if (newMax <= 0) return 0;
  return Object.entries(noAnswerByCount).reduce((sum, [count, n]) => (Number(count) >= newMax ? sum + n : sum), 0);
}

/**
 * The stage badge's text: "No answer (1/3)" while a No answer customer has counted attempts (maxAttempts = the
 * server's AI_CALL_NO_ANSWER_MAX_ATTEMPTS, 0 = retry off). Every other case: the plain stage label.
 */
export function stageLabelWithAttempts(
  stage: AiCallStage,
  noAnswerCount: number | null | undefined,
  maxAttempts: number | null | undefined,
): string {
  const label = AI_CALL_STAGE_LABELS[stage];
  if (stage !== "NO_ANSWER" || !maxAttempts || !noAnswerCount) return label;
  return `${label} (${Math.min(noAnswerCount, maxAttempts)}/${maxAttempts})`;
}

/**
 * The small note under a Not interested badge that the no-answer limit set ("No answer ×3"); null otherwise. The count
 * is reset by an answered call and by an admin's stage change, so a Not interested at the limit is the automatic one.
 */
export function noAnswerLimitNote(
  stage: AiCallStage,
  noAnswerCount: number | null | undefined,
  maxAttempts: number | null | undefined,
): string | null {
  if (stage !== "NOT_INTERESTED" || !maxAttempts || (noAnswerCount ?? 0) < maxAttempts) return null;
  return `No answer ×${noAnswerCount}`;
}

/* ------------------------------------------------------------------ follow-up rules */

export type AiCallFollowupChannel = "WHATSAPP" | "CALL";

export interface FollowupDraftPlan {
  channel: AiCallFollowupChannel;
  /** Hours from now for a CALL draft (the admin can change it before approving). */
  callInHours?: number;
}

/**
 * Which follow-up drafts a stage creates. Every draft waits for admin approval.
 *  - Interested / Follow-up needed / Approved → WhatsApp (if opted in), else a call-again.
 *  - Callback requested → a call-again.
 *  - No answer → a call-again, only while `noAnswerRetries` < `maxRetries`.
 *  - Not interested, Do not call, Failed and the rest → nothing.
 */
export function followupsForStage(
  stage: AiCallStage,
  ctx: { whatsappOptIn: boolean; doNotCall: boolean; noAnswerRetries: number; maxRetries: number },
): FollowupDraftPlan[] {
  if (ctx.doNotCall || stage === "DO_NOT_CALL") return [];
  if (FOLLOW_UP_STAGES.includes(stage)) {
    return ctx.whatsappOptIn ? [{ channel: "WHATSAPP" }] : [{ channel: "CALL", callInHours: 24 }];
  }
  if (stage === "CALLBACK_REQUESTED") return [{ channel: "CALL", callInHours: 24 }];
  if (stage === "NO_ANSWER" && ctx.noAnswerRetries < ctx.maxRetries) return [{ channel: "CALL", callInHours: 4 }];
  return [];
}

/* ------------------------------------------------------------------ API inputs */

const optionalText = (max: number) =>
  z
    .string()
    .trim()
    .max(max)
    .optional()
    .nullable()
    .transform((v) => (v ? v : null));

export const aiCallCustomerInput = z.object({
  customerName: optionalText(100),
  gender: z.string().trim().max(20).optional().nullable(),
  phone: z.string().trim().min(1, "Phone is required").max(40),
  industry: industryInput,
  /** Absent = the saved value is kept; null or "" clears it. */
  businessName: z.string().trim().max(160).nullable().optional().transform((v) => (v === undefined ? undefined : v || null)),
  followUpDetail: optionalText(500),
  email: z
    .string()
    .trim()
    .max(191)
    .optional()
    .nullable()
    .transform((v) => (v ? v.toLowerCase() : null))
    .refine((v) => !v || EMAIL_RE.test(v), "Invalid email"),
  whatsappOptIn: z.boolean().default(false),
});
export type AiCallCustomerInput = z.infer<typeof aiCallCustomerInput>;

export const listAiCallCustomersQuery = z.object({
  /** The language list (absent = English). */
  language: aiCallLanguage.default(DEFAULT_AI_CALL_LANGUAGE),
  search: z.string().trim().max(100).optional(),
  gender: z.enum(["male", "female", "unspecified"]).optional(),
  // "ARCHIVED" = archived by "Remove contact after Interested / Not interested" (0048); stages list active customers.
  stage: z.union([z.enum(AI_CALL_STAGES), z.literal("ARCHIVED")]).optional(),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(25),
});

export const importAiCallCustomersInput = z.object({
  rows: z
    .array(
      z.object({
        customerName: z.string().max(200).optional().nullable(),
        gender: z.string().max(40).optional().nullable(),
        /** Picked by a person in the preview ("Not specified" included): saved as manual, never guessed. */
        genderEdited: z.boolean().optional(),
        phone: z.string().max(60).optional().nullable(),
        industry: z.string().max(300).optional().nullable(),
        businessName: z.string().max(300).optional().nullable(),
        followUpDetail: z.string().max(2000).optional().nullable(),
        email: z.string().max(300).optional().nullable(),
        whatsappOptIn: z.union([z.boolean(), z.string().max(20)]).optional().nullable(),
      }),
    )
    .min(1, "No rows to import")
    .max(5000),
});

export const bulkIdsInput = z.object({ ids: z.array(z.string().min(1).max(64)).min(1).max(500) });

/** ADMIN: lift Do not call ("Allow calls again"): a reason and the customer's consent are required. */
export const removeDoNotCallInput = z
  .object({
    reason: z.string().trim().min(3, "Give a reason (at least 3 characters)").max(500),
    consent: z.literal(true, { errorMap: () => ({ message: "Confirm the customer has consented to be called again" }) }),
  })
  .strict();
export type RemoveDoNotCallInput = z.infer<typeof removeDoNotCallInput>;

/**
 * The `details` of the 409 "this number is archived in that list" (add / edit customer): the archived customer to
 * restore, so the page offers "Restore this customer" without reading the message text.
 */
export interface ArchivedDuplicateDetails {
  code: "ARCHIVED_DUPLICATE";
  customerId: string;
  language: AiCallLanguage;
}

/** The archived customer behind an error's details, or null for any other error. */
export function archivedDuplicateOf(details: unknown): ArchivedDuplicateDetails | null {
  const d = details as Partial<ArchivedDuplicateDetails> | null | undefined;
  return d && typeof d === "object" && d.code === "ARCHIVED_DUPLICATE" && typeof d.customerId === "string" && typeof d.language === "string"
    ? (d as ArchivedDuplicateDetails)
    : null;
}

/* ------------------------------------------------------------------ several language lists (admin) */
// The same number may be in each language's list. The server accepts only languages switched on in Settings.

/** Language lists to add / copy / import into, each once. */
export const aiCallLanguageList = z
  .array(aiCallLanguage)
  .min(1, "Pick at least one language")
  .max(20)
  .transform((l) => [...new Set(l)]);

/** Add one customer to several language lists at once (the page's own language first). */
export const addCustomerToLanguagesInput = z.object({ customer: aiCallCustomerInput, languages: aiCallLanguageList }).strict();

/** Copy ticked customers into other language lists. dryRun = the preview (counts only, nothing saved). */
export const copyCustomersToLanguagesInput = z
  .object({ ids: z.array(z.string().min(1).max(64)).min(1).max(500), targets: aiCallLanguageList, dryRun: z.boolean().default(false) })
  .strict();

/** Import mapped rows into several language lists (the page's own language first). */
export const importAiCallCustomersToLanguagesInput = importAiCallCustomersInput.extend({ languages: aiCallLanguageList }).strict();

export const setAiCallStageInput = z.object({
  stage: z.enum(AI_CALL_STAGES).refine((s) => s !== "QUEUED" && s !== "CALLING", "That stage is set by the dialler"),
  note: z.string().trim().max(500).optional(),
});

/** Start AI calls for saved customers: same options as /api/ai-calls/start, rows come from the DB. */
export const callAiCallCustomersInput = z
  .object({
    customerIds: z.array(z.string().min(1).max(64)).min(1).max(5000),
    mode: z.enum(["random", "selected", "all"]),
    randomCount: z.coerce.number().int().min(1).max(500).default(1),
    selectedIndexes: z.array(z.number().int().min(0)).max(5000).default([]),
    gapSeconds: z.coerce.number().int().min(5).max(3600).default(30),
    greetingDelaySec: aiCallGreetingDelay,
    maxCalls: z.coerce.number().int().min(1).max(500).default(10),
    dryRun: z.boolean().default(false),
    flowId: z.string().min(1).max(64).optional().nullable(),
    /** The language list being called: only its customers, with one of its flows. */
    language: aiCallLanguage.default(DEFAULT_AI_CALL_LANGUAGE),
  })
  .refine((v) => v.mode !== "selected" || v.selectedIndexes.length > 0, {
    message: "Select at least one customer to call",
    path: ["selectedIndexes"],
  });

export const createFollowupInput = z.object({
  channel: z.enum(["WHATSAPP", "CALL"]),
  whatsappTemplateId: z.string().min(1).max(64).optional().nullable(),
  scheduledAt: z.coerce.date().optional().nullable(),
  note: z.string().trim().max(1000).optional().nullable(),
});

export const editFollowupInput = z.object({
  whatsappTemplateId: z.string().min(1).max(64).optional().nullable(),
  scheduledAt: z.coerce.date().optional().nullable(),
  note: z.string().trim().max(1000).optional().nullable(),
});

export const listFollowupsQuery = z.object({
  status: z.enum(["PENDING_APPROVAL", "APPROVED", "REJECTED", "CANCELLED", "FAILED"]).optional(),
  /** The search box: customer name, business or phone (listSearch.ts). */
  search: z.string().trim().max(200).optional(),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(25),
});

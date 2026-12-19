import { z } from "zod";
import { aiCallLanguage, DEFAULT_AI_CALL_LANGUAGE } from "./aiCallLanguages.js";
import { cleanName, cleanText, detectNameColumns, findHeading, GENDER_HEADINGS, PHONE_HEADINGS } from "./contactFields.js";

/* ------------------------------------------------------------------ AI calls (isolated) */
// Parsing / validation helpers for the "AI Call" flow on the Contacts page.
// Shared so the browser preview and the API validate rows identically. No
// dependency on the email or WhatsApp schemas.

export const AI_CALL_FIELDS = ["customer_name", "gender", "follow_up_detail", "phone"] as const;
export type AiCallField = (typeof AI_CALL_FIELDS)[number];

/** Column → field. `null` means the field is not mapped to any column. */
export type AiCallColumnMapping = Record<AiCallField, string | null> & {
  /** A Last Name column, joined after `customer_name` (then the first name). */
  last_name?: string | null;
};

const FOLLOW_UP_HEADINGS = [
  "follow up detail", "follow up details", "follow up", "notes", "note", "remarks", "details",
];

/** Auto-detect which column holds each field (the shared heading rules, contactFields.ts). A column is used once. */
export function detectAiCallColumns(headers: string[]): AiCallColumnMapping {
  const phone = findHeading(headers, PHONE_HEADINGS);
  const { name, last_name } = detectNameColumns(headers, new Set(phone ? [phone] : []));
  return {
    customer_name: name,
    ...(last_name ? { last_name } : {}),
    gender: findHeading(headers, GENDER_HEADINGS),
    follow_up_detail: findHeading(headers, FOLLOW_UP_HEADINGS),
    phone,
  };
}

/**
 * "9.19877E+11": Excel saved a shortened number. The last digits are gone, so it must never be turned into a phone
 * number (it would be somebody else's). A value that still has its digits (9.87654321E9) is fine.
 */
export function shortenedBySpreadsheet(raw: unknown): boolean {
  const m = /^(\d)(?:[.,](\d+))?e\+?(\d+)$/i.exec(cleanText(raw).replace(/^'+/, ""));
  return !!m && 1 + (m[2]?.length ?? 0) <= 6 && Number(m[3]) >= 7;
}

/**
 * Normalise a phone number to E.164 (+<country><number>), or null if it isn't
 * dialable. Numbers without an explicit international prefix get
 * `defaultCountryCode` (India, 91, by default). Indian national numbers must
 * be exactly 10 digits not starting with 0 (after stripping a trunk 0).
 */
export function normalizePhoneE164(raw: unknown, defaultCountryCode = "91"): string | null {
  if (raw == null) return null;
  // Hidden characters from phones / web pages, and the ' a spreadsheet puts before text, are not part of the number.
  let s = cleanText(raw).replace(/^'+/, "").trim();
  if (!s || shortenedBySpreadsheet(s)) return null;
  // Spreadsheet numbers can arrive as 9.87654321E9.
  if (/^\d(\.\d+)?e\+?\d+$/i.test(s)) {
    const n = Number(s);
    if (Number.isFinite(n)) s = n.toFixed(0);
  }
  const cc = defaultCountryCode.replace(/\D/g, "") || "91";
  let international = false;
  if (s.startsWith("+")) international = true;
  let digits = s.replace(/\D/g, "");
  if (!international && digits.startsWith("00")) {
    international = true;
    digits = digits.slice(2);
  }
  if (!digits) return null;

  if (!international) {
    if (cc === "91") {
      if (digits.length === 11 && digits.startsWith("0")) digits = digits.slice(1);
      if (digits.length === 12 && digits.startsWith("91")) digits = digits.slice(2);
      if (digits.length !== 10) return null;
      digits = cc + digits; // always: a mobile like 91234 56789 itself starts with "91"
    } else {
      digits = digits.replace(/^0+/, "");
      if (!digits.startsWith(cc)) digits = cc + digits;
    }
  }

  if (!/^[1-9]\d{7,14}$/.test(digits)) return null;
  if (digits.startsWith("91") && !/^91[1-9]\d{9}$/.test(digits)) return null;
  return `+${digits}`;
}

/** A call's gender. "unknown" = greeted without Sir or Mam: there is no default gender. */
export type AiCallGender = "male" | "female" | "unknown";

/**
 * A contact's gender, in every contact list: Male, Female or Not specified. Where it is not given, the API guesses it
 * from the name (apps/api domain/genderGuess.ts); not known = the name alone, without Sir or Mam (salutation.ts).
 */
export const AI_CALL_CONTACT_GENDERS = ["male", "female", "unspecified"] as const;
export type AiCallContactGender = (typeof AI_CALL_CONTACT_GENDERS)[number];
export const AI_CALL_CONTACT_GENDER_LABELS: Record<AiCallContactGender, string> = {
  male: "Male",
  female: "Female",
  unspecified: "Not specified",
};
const UNSPECIFIED_WORDS = ["unspecified", "not specified", "notspecified", "unknown", "other", "na", "n/a", "-"];

/** Where a saved gender came from: a person (or a file's own gender column), the AI's guess, or no name to guess from. */
export const GENDER_SOURCES = ["manual", "llm", "no_name"] as const;
export type GenderSource = (typeof GENDER_SOURCES)[number];
/** Names sent to the AI in one request. */
export const GENDER_GUESS_BATCH = 50;

/** A contact's gender: "m" / "male", "f" / "female" in any case; anything else (incl. blank) is Not specified. */
export function normalizeContactGender(raw: unknown): AiCallContactGender {
  const v = String(raw ?? "").trim().toLowerCase().replace(/\./g, "");
  if (v === "m" || v === "male") return "male";
  if (v === "f" || v === "female") return "female";
  return "unspecified";
}

/** True when `raw` names a contact gender on purpose (Male, Female or a Not specified word); blank is false. */
export function isContactGender(raw: unknown): boolean {
  const v = String(raw ?? "").trim().toLowerCase().replace(/\./g, "");
  return ["m", "male", "f", "female", ...UNSPECIFIED_WORDS].includes(v);
}

/** "+919876543210" → "+91******3210". For logs and anywhere a full number isn't needed. */
export function maskPhone(phone: string | null | undefined): string {
  const s = String(phone ?? "");
  if (s.length <= 6) return s.replace(/\d/g, "*");
  const keepStart = s.startsWith("+") ? 3 : 2;
  return s.slice(0, keepStart) + "*".repeat(s.length - keepStart - 4) + s.slice(-4);
}

export interface AiCallRowInput {
  customerName?: string | null;
  gender?: string | null;
  followUpDetail?: string | null;
  phone?: string | null;
}

export interface AiCallRowCheck {
  phone: string | null;
  gender: AiCallGender;
  /** The row has no Male / Female: guessed from the name when the call is planned, else a greeting without Sir or Mam. */
  genderMissing: boolean;
  /** Blocking problems — the row can't be called. */
  errors: string[];
  /** Non-blocking — the row is called, but with a fallback (e.g. neutral greeting). */
  warnings: string[];
}

export function checkAiCallRow(row: AiCallRowInput, defaultCountryCode = "91"): AiCallRowCheck {
  const errors: string[] = [];
  const warnings: string[] = [];
  const rawPhone = String(row.phone ?? "").trim();
  const phone = rawPhone ? normalizePhoneE164(rawPhone, defaultCountryCode) : null;
  if (!rawPhone) errors.push("Missing phone");
  else if (!phone) errors.push(shortenedBySpreadsheet(rawPhone) ? "Invalid phone (shortened by Excel: save the column as text)" : "Invalid phone");
  const given = normalizeContactGender(row.gender);
  const gender: AiCallGender = given === "unspecified" ? "unknown" : given;
  const genderMissing = gender === "unknown";
  if (genderMissing) warnings.push("No gender — guessed from the name, else a greeting without Sir or Mam");
  if (!cleanName(row.customerName)) warnings.push("No name — greeting without a name");
  return { phone, gender, genderMissing, errors, warnings };
}

/** Values as read from the file, already mapped to fields by the browser. */
export const aiCallRow = z.object({
  customerName: z.string().trim().max(100).optional().nullable(),
  gender: z.string().trim().max(20).optional().nullable(),
  /** The gender was picked by a person in the preview ("Not specified" included): it is never guessed. */
  genderEdited: z.boolean().optional(),
  followUpDetail: z.string().trim().max(500).optional().nullable(),
  phone: z.string().trim().max(40).optional().nullable(),
});
export type AiCallRow = z.infer<typeof aiCallRow>;

export const aiCallMode = z.enum(["random", "selected", "all"]);
export type AiCallMode = z.infer<typeof aiCallMode>;

/** "AI Greeting Delay (seconds)" in the Start AI Calls window: default and maximum. */
export const AI_CALL_DEFAULT_GREETING_DELAY_SEC = 2;
export const AI_CALL_MAX_GREETING_DELAY_SEC = 10;
/** Seconds after the customer answers before the AI greets (only this delay starts the greeting). */
export const aiCallGreetingDelay = z.coerce
  .number()
  .min(0, "AI greeting delay must be 0 to 10 seconds")
  .max(AI_CALL_MAX_GREETING_DELAY_SEC, "AI greeting delay must be 0 to 10 seconds")
  .refine((v) => Number.isInteger(v * 2), "Use whole or half seconds (e.g. 1.5)")
  .default(AI_CALL_DEFAULT_GREETING_DELAY_SEC);

export const startAiCallsInput = z
  .object({
    rows: z.array(aiCallRow).min(1, "No rows to call").max(5000),
    mode: aiCallMode,
    /** random mode: how many rows to pick. */
    randomCount: z.coerce.number().int().min(1).max(500).default(1),
    /** selected mode: indexes into `rows`. */
    selectedIndexes: z.array(z.number().int().min(0)).max(5000).default([]),
    gapSeconds: z.coerce.number().int().min(5).max(3600).default(30),
    greetingDelaySec: aiCallGreetingDelay,
    maxCalls: z.coerce.number().int().min(1).max(500).default(10),
    /** true: validate and report what would happen, create nothing. */
    dryRun: z.boolean().default(false),
    /** Call flow to use (its latest published version is pinned to the run). Absent = the default agent (English only). */
    flowId: z.string().min(1).max(64).optional().nullable(),
    /** The run's language: its flow must be in it, and it is called by that language's voice backend. */
    language: aiCallLanguage.default(DEFAULT_AI_CALL_LANGUAGE),
  })
  .refine((v) => v.mode !== "selected" || v.selectedIndexes.length > 0, {
    message: "Select at least one row to call",
    path: ["selectedIndexes"],
  });
export type StartAiCallsInput = z.infer<typeof startAiCallsInput>;

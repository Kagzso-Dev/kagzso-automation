// Interested leads — reading one finished call's transcript with the AI: was the customer interested, did they clearly
// agree to receive WhatsApp messages, how sure is the AI, which allowed interest field, the words that showed it, and
// the exact transcript lines that show the consent (consent evidence). Those lines are then looked up WORD FOR WORD in
// the transcript (rules.verifyEvidence): a line the AI made up or changed is dropped, and with no customer line left
// there is no evidence (→ Needs review, never sent). The AI's confidence is only a rough filter.
//
// Uses the API's existing AI client (services/dataQualityAi.ts: DATA_QUALITY_AI_PROVIDER — Ollama on this machine,
// Groq or Gemini), one request at a time, temperature 0, JSON only. The answer is checked strictly here: anything
// missing, of the wrong type or out of range is an AnalysisError, and the caller then sends NOTHING and puts the lead
// in Needs review ("analysis failed"). The call itself, its outcome and its insights are never changed.

import { z } from "zod";
import { AI_CALL_LANGUAGE_NAMES, type AiCallLanguage } from "@dispatch/shared";
import { EVIDENCE_LINE_MAX, SNIPPET_MAX, TRANSCRIPT_MAX_CHARS } from "../../config/interestedLeads.js";
import { allowedField, consentAnswersWhatsApp, hasCustomerEvidence, verifyEvidence, type TranscriptLine } from "./rules.js";

export class AnalysisError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AnalysisError";
  }
}

export interface Analysis {
  interested: boolean;
  whatsappConsent: boolean;
  confidence: number;
  /** One of the allowed fields as the admin wrote it, or null (none fits / not said). */
  field: string | null;
  /** The customer's words that showed interest (and consent), short. */
  snippet: string;
  /** Consent evidence: the transcript lines the AI quoted that really are in the transcript (in transcript order). */
  evidence: TranscriptLine[];
  /** Call follow-ups (Phase C): the product or topic the customer asked about, short ("KOT", "HMS"), or null. */
  topic: string | null;
  /** Call follow-ups (Phase C): the place and the budget the customer mentioned, as said, or null. */
  location: string | null;
  budget: string | null;
  /**
   * 0058: WhatsApp offered and refused. true = the customer said no; false = the AI reported WhatsApp was offered and
   * not refused; null = never offered, or an answer without these keys (an older prompt). A "no" never opts the number
   * out. Only false lets a person confirm a consent the AI did not find (rules.manualConsentProblem).
   */
  whatsappDeclined: boolean | null;
  /** 0058: the customer asked on the call not to be messaged / contacted, AND that line is in the transcript. */
  stopRequested: boolean;
  /** The verified stop line, exactly as in the transcript (the customer's), or null. */
  stopLine: string | null;
  /** The AI said "stop request" but none of its quoted lines is the customer's, word for word: a person checks. */
  stopUnverified: boolean;
  /** 0058: the business the customer said they run on the call, in English, or null. Matching only. */
  statedBusiness: string | null;
  /** 0063: how sure the AI is of the customer's industry, from their own words (0 to 1); null = not answered (unclear). */
  industryConfidence: number | null;
  /** 0063: what the customer said, in a sentence or two (English): the transcript comment shown to the person. */
  summary: string | null;
  /**
   * The AI said consent and its customer line is in the transcript, but that line answers another question (a demo, a
   * meeting…), not WhatsApp: no evidence is kept and a person checks (rules.consentAnswersWhatsApp).
   */
  consentUntied?: boolean;
}

/** Longest topic / location / budget / stated business kept (the lead's columns are 60 / 120 / 60 / 60). */
export const HINT_MAX = { topic: 40, location: 120, budget: 60, statedBusiness: 60, summary: 300 } as const;

/** The last TRANSCRIPT_MAX_CHARS characters (interest and consent are said near the end of a call). */
export function clipTranscript(t: string): string {
  const s = t.trim();
  return s.length <= TRANSCRIPT_MAX_CHARS ? s : `…${s.slice(s.length - TRANSCRIPT_MAX_CHARS)}`;
}

export function buildPrompt(transcript: string, fields: readonly string[], language: string): string {
  const lang = AI_CALL_LANGUAGE_NAMES[language as AiCallLanguage] ?? language;
  const list = fields.length ? fields.map((f) => `"${f.replace(/"/g, "'")}"`).join(", ") : "(none)";
  return [
    "You review the transcript of a sales phone call made by an AI agent. Answer with ONE JSON object and nothing else.",
    `The call was in ${lang}. Lines start with the speaker (agent / customer).`,
    "",
    "Keys:",
    '  "interested": true only if the CUSTOMER clearly showed interest in the offer (not just politeness or questions).',
    '  "whatsapp_consent": true only if the CUSTOMER clearly agreed, on this call, to receive details on WhatsApp',
    "      (for example: the agent asked to send details on WhatsApp and the customer said yes). Otherwise false.",
    '      A yes to any other question (a demo, a meeting, a visit, "shall I explain", "is this a good time") is NOT WhatsApp consent.',
    '  "confidence": a number from 0 to 1 — how sure you are that BOTH answers above are right.',
    `  "field": which ONE of these interest fields the customer wanted: ${list}. Copy it exactly, or null if none fits.`,
    `  "evidence": the customer's own words that show the interest (at most ${SNIPPET_MAX} characters).`,
    '  "consent_lines": the transcript lines that show the WhatsApp consent, copied EXACTLY as written, one string each',
    "      (the agent's WhatsApp question and the customer's yes to it), at most 3. An empty list when there is no consent.",
    `  "topic": the product or topic the customer asked about, in at most ${HINT_MAX.topic} characters, as they named it`,
    '      (for example "KOT", "HMS", "billing software", "2BHK flat"), or null if none.',
    '  "location": the place the customer mentioned for it (area, city), as said, or null.',
    '  "budget": the budget the customer mentioned, as said (for example "50 lakhs", "1.2 Cr"), or null.',
    '  "whatsapp_offered": true if the AGENT offered or asked to send details on WhatsApp on this call, else false.',
    '  "whatsapp_declined": true only if WhatsApp was offered and the CUSTOMER clearly said no to it. Otherwise false.',
    '  "stop_request": true only if the CUSTOMER explicitly asked not to be messaged or contacted again (for example',
    '      "stop", "don\'t message me", "don\'t call me", "don\'t contact me", in any language). A plain no to WhatsApp,',
    "      or not being interested, is NOT a stop request.",
    '  "stop_lines": the CUSTOMER\'s transcript line(s) with that request, copied EXACTLY as written, at most 2.',
    "      An empty list when there is no stop request.",
    `  "stated_business": the kind of business the CUSTOMER said they run, in English, in at most ${HINT_MAX.statedBusiness}`,
    '      characters (for example "restaurant", "real estate", "hospital"), or null if they did not say it.',
    '  "industry_confidence": a number from 0 to 1 — how sure you are of the CUSTOMER\'s kind of business ("field" and',
    '      "stated_business"), judged ONLY from what the customer said about their own business on this call. Use 0.5 or less',
    "      when they did not say it, when it is unclear, or when you would be guessing from the product or the agent's words.",
    `  "call_summary": one or two short English sentences (at most ${HINT_MAX.summary} characters): what the customer said about`,
    "      their business and what they asked for.",
    "",
    "If unsure, answer false. Never guess consent. Never write a consent line that is not in the transcript.",
    "",
    "Transcript:",
    "<<<",
    clipTranscript(transcript),
    ">>>",
  ].join("\n");
}

const answerSchema = z.object({
  interested: z.boolean(),
  whatsapp_consent: z.boolean(),
  confidence: z.number().finite().min(0).max(1),
  field: z.string().max(200).nullable(),
  // null or left out = no quote, no lines: never a failed analysis. Without them there is no consent (parseAnalysis).
  evidence: z.string().nullish().transform((v) => v ?? ""),
  consent_lines: z.array(z.string().max(2000)).max(10).nullish().transform((v) => v ?? []),
  // Phase C: optional, so an answer without them (an older prompt) is still valid.
  topic: z.string().max(500).nullable().optional(),
  location: z.string().max(500).nullable().optional(),
  budget: z.string().max(500).nullable().optional(),
  // 0058: optional, so an answer without them (an older prompt) is still valid and reads exactly as before.
  whatsapp_offered: z.boolean().nullable().optional(),
  whatsapp_declined: z.boolean().nullable().optional(),
  stop_request: z.boolean().nullable().optional(),
  stop_lines: z.array(z.string().max(2000)).max(10).nullable().optional(),
  stated_business: z.string().max(500).nullable().optional(),
  // 0063: an unusable value never fails the analysis; it only means "unclear" (Manual Check) or no comment.
  industry_confidence: z.number().finite().min(0).max(1).nullable().optional().catch(null),
  call_summary: z.string().max(4000).nullable().optional().catch(null),
});

/** Offered / declined → whatsappDeclined (see Analysis): only what the AI reported explicitly. A consent is never "declined". */
function declinedOf(consent: boolean, offered: boolean | null | undefined, declined: boolean | null | undefined): boolean | null {
  if (declined === true && !consent) return true;
  if (offered === true) return false;
  return null;
}

/** One line, trimmed, cut to `max`; empty → null. */
const hint = (v: string | null | undefined, max: number): string | null => {
  const t = (v ?? "").replace(/\s+/g, " ").trim().slice(0, max).trim();
  return t || null;
};

/**
 * Check the AI's answer. Throws AnalysisError for anything that isn't exactly the expected shape. The consent lines are
 * kept only when the AI says there was consent, and only those found in `transcript`.
 */
export function parseAnalysis(raw: unknown, fields: readonly string[], transcript: string, needInterest = true): Analysis {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new AnalysisError("the AI did not answer with a JSON object");
  const r = answerSchema.safeParse(raw);
  if (!r.success) {
    const issue = r.error.issues[0];
    throw new AnalysisError(`invalid answer (${issue?.path.join(".") || "?"}: ${issue?.message ?? "wrong shape"})`);
  }
  const d = r.data;
  const snippet = d.evidence.replace(/\s+/g, " ").trim().slice(0, SNIPPET_MAX);
  // A stop request counts only with the customer's own line found word for word; it outweighs any consent.
  const stopQuoted = d.stop_request === true;
  const stopVerified = stopQuoted ? verifyEvidence(transcript, d.stop_lines ?? []).find((l) => l.speaker === "customer") : undefined;
  // No quote for the interest = no consent either: nothing automatic goes out, and an interested customer waits in Needs review.
  // 0067: on a call of another stage than Interested (needInterest false) the yes to WhatsApp stands on its own.
  const whatsappConsent = (!needInterest || (d.interested && !!snippet)) && d.whatsapp_consent && !stopVerified;
  // The quoted lines must be in the transcript word for word AND the customer's yes must answer a WhatsApp question.
  const verified = whatsappConsent ? verifyEvidence(transcript, d.consent_lines) : [];
  const answersWhatsApp = consentAnswersWhatsApp(transcript, verified);
  return {
    interested: d.interested,
    whatsappConsent,
    confidence: Math.round(d.confidence * 1000) / 1000,
    field: allowedField(fields, d.field),
    snippet,
    evidence: answersWhatsApp ? verified : [],
    topic: hint(d.topic, HINT_MAX.topic),
    location: hint(d.location, HINT_MAX.location),
    budget: hint(d.budget, HINT_MAX.budget),
    whatsappDeclined: stopVerified ? (d.whatsapp_declined === true ? true : null) : declinedOf(whatsappConsent, d.whatsapp_offered, d.whatsapp_declined),
    stopRequested: !!stopVerified,
    stopLine: stopVerified ? stopVerified.text.slice(0, EVIDENCE_LINE_MAX) : null,
    stopUnverified: stopQuoted && !stopVerified,
    statedBusiness: hint(d.stated_business, HINT_MAX.statedBusiness),
    industryConfidence: typeof d.industry_confidence === "number" ? Math.round(d.industry_confidence * 1000) / 1000 : null,
    summary: hint(d.call_summary, HINT_MAX.summary),
    consentUntied: hasCustomerEvidence(verified) && !answersWhatsApp,
  };
}

/** Ask the AI and check its answer. Throws AnalysisError (bad answer) or the AI client's own error (unreachable). */
export async function analyseTranscript(
  generate: (prompt: string) => Promise<unknown>,
  transcript: string | null,
  fields: readonly string[],
  language: string,
  needInterest = true,
): Promise<Analysis> {
  if (!transcript || !transcript.trim()) throw new AnalysisError("the call has no transcript");
  const raw = await generate(buildPrompt(transcript, fields, language));
  return parseAnalysis(raw, fields, transcript, needInterest);
}

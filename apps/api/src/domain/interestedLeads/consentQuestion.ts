// Interested leads — the fixed WhatsApp consent question in AI Agent prompts ("May I send details on WhatsApp?").
//
// Only for the languages listed in INTERESTED_LEADS_CONSENT_QUESTION (default: none) AND while Interested leads' mode
// is not Off (consentQuestionForAgent; an unreadable mode counts as Off). For those, aiAgents.ts passes
// the block below to the compiler (aiAgentCompile.ts, input.whatsappConsentQuestion) and adds it to the agent's
// inputs hash, so the agents of that language show "unpublished changes" and get the question on their NEXT publish.
// For every other language — and for all of them while the variable is unset or the mode is Off — nothing changes: the
// same compiled flow, the same hash. Changing the mode therefore shows "unpublished changes" on the listed languages'
// agents; the question is added or removed on their next publish, never mid-call. Guided Call Flows are never touched.
//
// The question is said word for word, so the analysis can find it in the transcript next to the customer's answer
// (the consent evidence). Every line except English was written for this feature and MUST be checked by a native
// speaker before its language is switched on. "WhatsApp" is written in each language's own script for the voice.

import type { AiCallLanguage } from "@dispatch/shared";
import { consentQuestionLanguages, MODES } from "../../config/interestedLeads.js";
import { prisma } from "../../prisma.js";

export const CONSENT_QUESTION: Record<AiCallLanguage, string> = {
  en: "May I send the details on WhatsApp?",
  ta: "விவரங்களை வாட்ஸ்அப்பில் அனுப்பலாமா?",
  hi: "क्या मैं डिटेल्स व्हाट्सऐप पर भेज दूँ?",
  kn: "ವಿವರಗಳನ್ನು ವಾಟ್ಸಾಪ್‌ನಲ್ಲಿ ಕಳುಹಿಸಲೇ?",
  te: "వివరాలు వాట్సాప్‌లో పంపమంటారా?",
  ml: "വിവരങ്ങൾ വാട്സ്ആപ്പിൽ അയക്കട്ടെ?",
  mr: "मी माहिती व्हॉट्सॲपवर पाठवू का?",
  gu: "હું વિગતો વૉટ્સએપ પર મોકલું?",
  bn: "আমি কি বিস্তারিত হোয়াটসঅ্যাপে পাঠাতে পারি?",
  pa: "ਕੀ ਮੈਂ ਵੇਰਵੇ ਵਟਸਐਪ 'ਤੇ ਭੇਜ ਦਿਆਂ?",
  od: "ମୁଁ ବିବରଣୀ ହ୍ୱାଟସଆପରେ ପଠାଇବି କି?",
};

/**
 * The prompt block that makes the agent ask the fixed question (pure). It is the last block of the prompt, after the
 * compiler's HONEST ANSWERS and WHAT YOU CAN AND CANNOT DO rules ("you cannot send anything", "never ask for contact
 * details"), so it names itself their one exception: without that, the agent has two rules that disagree and may skip
 * the question. It says when to ask (after interest, before any goodbye, never in the opening or to someone who is not
 * the customer) and what to do with each kind of answer.
 */
export function consentQuestionText(language: AiCallLanguage): string {
  const q = CONSENT_QUESTION[language] ?? CONSENT_QUESTION.en;
  return (
    "# WHATSAPP CONSENT QUESTION (FIXED)\n\n" +
    `Ask this question ONCE, word for word: "${q}"\n\n` +
    "When to ask it:\n" +
    "* As soon as the customer has shown interest in what you offer, and in any case before you say goodbye to an interested " +
    "customer: also before a closing because of the call length, and before you ask who decides or whether someone else should join.\n" +
    "* Never in the opening: only after you have introduced yourself and the customer has shown interest.\n" +
    "* Never to someone who said they are not the customer, and never to a customer who said no, is not interested, is busy, " +
    "wants to end the call or asked not to be contacted.\n\n" +
    "This question is the one exception to HONEST ANSWERS and WHAT YOU CAN AND CANNOT DO: asking it is allowed. The rest of " +
    "those rules stays: never say that anything was sent or when it will arrive, and never ask for a phone number, an email " +
    "address or other contact details.\n\n" +
    "Their answer:\n" +
    "* Yes: thank them briefly and continue. Do not promise when the message will arrive.\n" +
    "* No, maybe or unsure: accept it politely, do not push and do not ask again.\n" +
    "* No answer (silence, or they talk about something else): do not repeat the question; carry on with the conversation.\n" +
    "* They want it another way (email, another call, an explanation now): say that from this call you can only offer the " +
    "details on WhatsApp, never ask for an email address, and answer their questions on the call. Do not ask the WhatsApp " +
    "question again.\n" +
    "* Never say that something was already sent on WhatsApp.\n\n---\n\n"
  );
}

/** The block for this language when INTERESTED_LEADS_CONSENT_QUESTION switches it on; null otherwise (no change). */
export function consentQuestionBlock(language: string): string | null {
  if (!consentQuestionLanguages().has(language)) return null;
  return consentQuestionText(language as AiCallLanguage);
}

/**
 * What aiAgents.ts compiles and hashes: the block only while INTERESTED_LEADS_CONSENT_QUESTION lists the language AND
 * Interested leads' mode is not Off. The mode is read only for a listed language (unlisted: no database read, exactly
 * as before). An unreadable mode — no settings table or row, a database error, an unknown value — counts as Off.
 */
export async function consentQuestionForAgent(language: string): Promise<string | null> {
  const block = consentQuestionBlock(language);
  if (!block) return null;
  try {
    const s = await prisma.interestedLeadSettings.findUnique({ where: { id: "default" }, select: { mode: true } });
    const mode = s?.mode ?? "off";
    return mode !== "off" && (MODES as readonly string[]).includes(mode) ? block : null;
  } catch {
    return null;
  }
}

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { aiAgentInput, callFlowDefinition, type AiCallLanguage, type CallFlowDefinition, type CallFlowTextBlock } from "@dispatch/shared";
import { compileAgentFlow, type CompileInput } from "../src/domain/aiAgentCompile.js";
import { CONSENT_QUESTION, consentQuestionBlock } from "../src/domain/interestedLeads/consentQuestion.js";
import { withoutNullOptionalSettings } from "../src/http/routes/callFlows.js";

// Interested leads — the fixed WhatsApp consent question in AI Agent prompts (INTERESTED_LEADS_CONSENT_QUESTION).
// Off (default): the compiled flow is byte-for-byte what it was. On for a language: one extra "whatsapp_consent" block
// with that language's fixed question, still a valid flow; other languages untouched.

const root = new URL("../../../", import.meta.url);
const read = (rel: string) => readFileSync(fileURLToPath(new URL(rel, root)), "utf8");
function builtinExecutive(language: AiCallLanguage): CallFlowDefinition {
  const served = JSON.parse(read(`kagzso-voice-backend-english/tests/fixtures/catalog/${language}.json`)).flows.executive;
  return callFlowDefinition.parse({ ...withoutNullOptionalSettings(served), language });
}
const input = (language: AiCallLanguage, over: Partial<CompileInput> = {}): CompileInput => ({
  language,
  agent: aiAgentInput.parse({
    name: "Test agent",
    objective: "Introduce our services and find out whether they want a follow-up.",
    contactName: "Ragul",
    contactGender: "male",
    contactPhone: "+919876543210",
    callbackNumber: "+919800012345",
    instructions: "Ask about their website.",
  }),
  knowledge: [],
  base: builtinExecutive(language),
  ...over,
});
const block = (d: CallFlowDefinition) => d.blocks.find((b) => b.id === "whatsapp_consent") as CallFlowTextBlock | undefined;

const saved = process.env.INTERESTED_LEADS_CONSENT_QUESTION;
afterEach(() => {
  if (saved === undefined) delete process.env.INTERESTED_LEADS_CONSENT_QUESTION;
  else process.env.INTERESTED_LEADS_CONSENT_QUESTION = saved;
});

describe("fixed WhatsApp consent question in agent prompts", () => {
  it.each(["en", "ta"] as AiCallLanguage[])("off (default): %s compiles exactly as before", (language) => {
    delete process.env.INTERESTED_LEADS_CONSENT_QUESTION;
    const before = compileAgentFlow(input(language));
    const now = compileAgentFlow(input(language, { whatsappConsentQuestion: consentQuestionBlock(language) }));
    expect(now).toEqual(before);
    expect(block(now)).toBeUndefined();
  });

  it("on for English only: English gets the block word for word, Tamil stays exactly as before", () => {
    process.env.INTERESTED_LEADS_CONSENT_QUESTION = "en";
    const en = compileAgentFlow(input("en", { whatsappConsentQuestion: consentQuestionBlock("en") }));
    expect(block(en)?.text).toContain(`"${CONSENT_QUESTION.en}"`);
    expect(block(en)?.group).toBe("rules");
    expect(callFlowDefinition.safeParse(en).success).toBe(true);
    const ta = compileAgentFlow(input("ta", { whatsappConsentQuestion: consentQuestionBlock("ta") }));
    expect(ta).toEqual(compileAgentFlow(input("ta")));
  });

  it("on for Tamil: the Tamil line, still a valid flow, after the call-length block", () => {
    process.env.INTERESTED_LEADS_CONSENT_QUESTION = "ta";
    const ta = compileAgentFlow(input("ta", { whatsappConsentQuestion: consentQuestionBlock("ta") }));
    expect(block(ta)?.text).toContain(CONSENT_QUESTION.ta);
    expect(callFlowDefinition.safeParse(ta).success).toBe(true);
    const ids = ta.blocks.map((b) => b.id);
    expect(ids.indexOf("whatsapp_consent")).toBe(ids.indexOf("call_length") + 1);
  });
});

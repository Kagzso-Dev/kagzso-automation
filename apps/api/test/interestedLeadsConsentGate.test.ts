import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { callFlowDefinition, type AiCallLanguage, type CallFlowDefinition, type CallFlowTextBlock } from "@dispatch/shared";

// Interested leads — the mode gate on the fixed WhatsApp consent question (aiAgents.ts → consentQuestionForAgent).
// The question is compiled into an AI Agent (and counted in its "unpublished changes" hash) only while
// INTERESTED_LEADS_CONSENT_QUESTION lists the agent's language AND Interested leads' mode is not Off:
//   - mode Off → no question; Review first / Shadow / Full auto → the question
//   - mode unreadable (no settings table, a database error, no settings row, an unknown value) → counts as Off
//   - language not listed → no question and the mode is never read (no database read: exactly as before the gate)
// Checked on consentQuestionForAgent itself and through the real compileAgent / agentInputsHash.

const db = vi.hoisted(() => ({
  settings: null as { mode: string } | null,
  fail: null as Error | null,
  reads: 0,
}));
vi.mock("../src/prisma.js", () => {
  const none = { findUnique: async () => null, findFirst: async () => null, findMany: async () => [], count: async () => 0 };
  return {
    prisma: new Proxy(
      {
        interestedLeadSettings: {
          findUnique: async () => {
            db.reads++;
            if (db.fail) throw db.fail;
            return db.settings;
          },
        },
      } as Record<string, unknown>,
      { get: (t, k: string) => t[k] ?? none },
    ),
  };
});

const root = new URL("../../../", import.meta.url);
// The built-in executive flow as the voice backend serves it, unset settings dropped (as the publish route does).
const builtinExecutive = async (language: AiCallLanguage) => {
  const { withoutNullOptionalSettings } = await import("../src/http/routes/callFlows.js");
  return withoutNullOptionalSettings(JSON.parse(readFileSync(fileURLToPath(new URL(`kagzso-voice-backend-english/tests/fixtures/catalog/${language}.json`, root)), "utf8")).flows.executive);
};
const agent = (language: AiCallLanguage) =>
  ({
    id: `agent-${language}`,
    language,
    name: "Test agent",
    mode: "AUTONOMOUS",
    objective: "Introduce our services and find out whether they want a follow-up.",
    contactName: "Ragul",
    contactGender: "male",
    contactPhone: "+919876543210",
    executiveName: null,
    companyName: null,
    callbackNumber: "+919800012345",
    personality: "friendly",
    instructions: "Ask about their website.",
    targetDurationSec: 180,
    maxDurationSec: 300,
    guidedFlowId: null,
    voiceId: null,
    voiceGender: null,
  }) as never;
const consentBlock = (d: CallFlowDefinition) => d.blocks.find((b) => b.id === "whatsapp_consent") as CallFlowTextBlock | undefined;

const saved = process.env.INTERESTED_LEADS_CONSENT_QUESTION;
beforeEach(() => {
  process.env.INTERESTED_LEADS_CONSENT_QUESTION = "en";
  db.settings = null;
  db.fail = null;
  db.reads = 0;
});
afterEach(() => {
  if (saved === undefined) delete process.env.INTERESTED_LEADS_CONSENT_QUESTION;
  else process.env.INTERESTED_LEADS_CONSENT_QUESTION = saved;
});

describe("consentQuestionForAgent: the language listed AND the mode not Off", () => {
  it.each([
    ["off", false],
    ["review_first", true],
    ["shadow", true],
    ["full_auto", true],
  ])("mode %s → question %s", async (mode, present) => {
    const { consentQuestionForAgent, consentQuestionBlock } = await import("../src/domain/interestedLeads/consentQuestion.js");
    db.settings = { mode };
    expect(await consentQuestionForAgent("en")).toBe(present ? consentQuestionBlock("en") : null);
  });

  it.each<[string, () => void]>([
    ["no settings table (migration not run)", () => (db.fail = Object.assign(new Error("The table `interested_leads_settings` does not exist"), { code: "P2021" }))],
    ["any database error", () => (db.fail = new Error("Can't reach database server"))],
    ["no settings row yet", () => (db.settings = null)],
    ["an unknown mode value", () => (db.settings = { mode: "everything" })],
  ])("mode unreadable (%s) → counts as Off: no question", async (_name, arrange) => {
    const { consentQuestionForAgent } = await import("../src/domain/interestedLeads/consentQuestion.js");
    arrange();
    expect(await consentQuestionForAgent("en")).toBeNull();
  });

  it("a language the variable does not list: no question, and the mode is never read", async () => {
    const { consentQuestionForAgent } = await import("../src/domain/interestedLeads/consentQuestion.js");
    db.settings = { mode: "shadow" };
    expect(await consentQuestionForAgent("ta")).toBeNull();
    delete process.env.INTERESTED_LEADS_CONSENT_QUESTION;
    expect(await consentQuestionForAgent("en")).toBeNull();
    expect(db.reads).toBe(0);
  });
});

describe("through aiAgents.ts: compileAgent and the unpublished-changes hash", () => {
  it("mode Off: compiled exactly as with the variable unset (same flow, same hash)", async () => {
    const { compileAgent, agentInputsHash } = await import("../src/domain/aiAgents.js");
    db.settings = { mode: "off" };
    const off = await compileAgent(agent("en"), await builtinExecutive("en"));
    const offHash = await agentInputsHash(agent("en"));
    delete process.env.INTERESTED_LEADS_CONSENT_QUESTION;
    expect(await compileAgent(agent("en"), await builtinExecutive("en"))).toEqual(off);
    expect(await agentInputsHash(agent("en"))).toBe(offHash);
    expect(consentBlock(off)).toBeUndefined();
  });

  it.each(["review_first", "shadow", "full_auto"])("mode %s: the question is compiled in and the hash changes (unpublished changes)", async (mode) => {
    const { compileAgent, agentInputsHash } = await import("../src/domain/aiAgents.js");
    const { CONSENT_QUESTION } = await import("../src/domain/interestedLeads/consentQuestion.js");
    db.settings = { mode: "off" };
    const offHash = await agentInputsHash(agent("en"));
    db.settings = { mode };
    const on = await compileAgent(agent("en"), await builtinExecutive("en"));
    expect(consentBlock(on)?.text).toContain(`"${CONSENT_QUESTION.en}"`);
    expect(callFlowDefinition.safeParse(on).success).toBe(true);
    expect(await agentInputsHash(agent("en"))).not.toBe(offHash);
  });

  it("mode unreadable: no question in the compiled flow", async () => {
    const { compileAgent } = await import("../src/domain/aiAgents.js");
    db.fail = Object.assign(new Error("missing table"), { code: "P2021" });
    expect(consentBlock(await compileAgent(agent("en"), await builtinExecutive("en")))).toBeUndefined();
  });
});

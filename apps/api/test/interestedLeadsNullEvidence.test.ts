import { describe, expect, it } from "vitest";
import { parseAnalysis } from "../src/domain/interestedLeads/analysis.js";

// The AI sometimes answers null for the interest quote ("evidence") or the consent lines. That used to fail the whole
// analysis ("invalid answer (evidence: Expected string, received null)"). It now means: nothing quoted, so no consent.

const T = "Agent: May I send the details on WhatsApp?\nCustomer: yes please, send it";
const LINES = T.split("\n");
const base = { interested: true, whatsapp_consent: true, whatsapp_offered: true, confidence: 0.95, field: "Restaurant", evidence: "yes please", consent_lines: LINES, stated_business: "restaurant", industry_confidence: 1 };
const read = (o: Record<string, unknown>, transcript = T) => parseAnalysis({ ...base, ...o }, ["Restaurant"], transcript);

describe("a null (or missing) quote or consent line", () => {
  it("with both there: consent, as before", () => {
    expect(read({})).toMatchObject({ interested: true, whatsappConsent: true, snippet: "yes please", evidence: [{ speaker: "agent" }, { speaker: "customer" }] });
  });

  it.each([null, undefined, "", "   "])("evidence %j: interested stays, no consent, and the rest of the answer is kept", (evidence) => {
    expect(read({ evidence })).toMatchObject({ interested: true, whatsappConsent: false, snippet: "", evidence: [], field: "Restaurant", statedBusiness: "restaurant", industryConfidence: 1, whatsappDeclined: false });
  });

  it.each([null, undefined, []])("consent_lines %j: no lines, so no consent evidence", (consent_lines) => {
    expect(read({ consent_lines })).toMatchObject({ interested: true, evidence: [], consentUntied: false });
  });

  it("not interested stays not interested", () => {
    expect(read({ interested: false, whatsapp_consent: false, evidence: null, consent_lines: null })).toMatchObject({ interested: false, whatsappConsent: false, evidence: [] });
  });

  it("a “don't contact me” is still found when the quote is null", () => {
    const stop = "Customer: don't contact me again";
    expect(read({ interested: false, whatsapp_consent: false, evidence: null, consent_lines: null, stop_request: true, stop_lines: [stop] }, `${T}\n${stop}`)).toMatchObject({ stopRequested: true, stopLine: stop });
  });

  it("any other wrong type is still an invalid answer", () => {
    expect(() => read({ evidence: 42 })).toThrow(/invalid answer \(evidence/);
    expect(() => read({ consent_lines: "yes" })).toThrow(/invalid answer \(consent_lines/);
    expect(() => read({ interested: null })).toThrow(/invalid answer \(interested/);
  });
});

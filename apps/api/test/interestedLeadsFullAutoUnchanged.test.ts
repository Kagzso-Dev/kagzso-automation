import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

// Phase D (Full auto) must leave manual send, bulk send, AI call follow-ups and the Inbox exactly as they were. These
// checks read the source: Full auto's own files reach the WhatsApp queue ONLY through the same separate sender a
// person's send uses (callFollowups/deps.ts createBatch → sender.ts), never through the bulk-send, AI-call, webhook,
// manual-send, Inbox or call-flow modules; and the manual send path still sends via "manual" with a person's email.
// Behaviour is checked in interestedLeadsFullAuto.test.ts (a person's send next to Full auto, a pause leaving a bulk
// send, a person's message and an AI call follow-up untouched) and by those features' own test files, unchanged.

const api = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const src = (p: string) => readFile(path.join(api, "src", p), "utf8");
const importsOf = (code: string) => [...code.matchAll(/^import[^;]*?from\s+"([^"]+)"/gms)].map((m) => m[1]!);

const FULL_AUTO_FILES = ["domain/interestedLeads/autoSend.ts", "domain/interestedLeads/autoRules.ts", "domain/interestedLeads/autoReview.ts"];
/** Modules Full auto must never import: the existing send paths, AI calls, the webhook, the Inbox, call flows. */
const FORBIDDEN = [
  /whatsappSend(\.js)?$/,
  /whatsappWebhook/,
  /manualSend/,
  /aiCalls(\.js)?$/,
  /aiCallFollowup/,
  /aiCallCustomers/,
  /inbox/i,
  /callFlows/,
  /aiAgentCompile/,
  /services\/whatsapp(\.js)?$/,
  /queue\//,
];

describe("Full auto touches no other send path", () => {
  it.each(FULL_AUTO_FILES)("%s imports none of the protected modules", async (file) => {
    const imports = importsOf(await src(file));
    expect(imports.length).toBeGreaterThan(0);
    for (const i of imports) for (const f of FORBIDDEN) expect(i, `${file} imports ${i}`).not.toMatch(f);
  });

  it("Full auto queues only through the separate follow-up sender (the one a person's send uses)", async () => {
    const code = await src("domain/interestedLeads/autoSend.ts");
    expect(code).toMatch(/followUpDeps\(\)\.createBatch\(/);
    expect(code).not.toMatch(/createWhatsAppSendBatch|enqueueWhatsAppBulkSend|createSendBatch\(/);
  });

  it("the manual send path is unchanged: it claims, logs via \"manual\" with the person's email, and never reads Full auto's floor", async () => {
    const code = await src("domain/callFollowups/send.ts");
    expect(code).toMatch(/sentVia: "manual"/);
    expect(code).toMatch(/via: "manual", templateId: copy\.sourceTemplateId, copyId: copy\.id, listingId: e\.listing\?\.id \?\? null, status: "queued", createdByEmail: actor\.email/);
    expect(code).not.toMatch(/fullAutoThreshold|FULL_AUTO_MIN_THRESHOLD|autoSend/);
  });

  it("only this feature's own waiting messages are cancelled by a pause: leads sent via auto", async () => {
    const code = await src("domain/interestedLeads/autoSend.ts");
    expect(code).toMatch(/where: \{ status: "sending", sentVia: "auto" \}/);
  });
});

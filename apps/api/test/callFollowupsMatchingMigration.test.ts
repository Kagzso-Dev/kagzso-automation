import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

// Migration 0056_call_followups_matching (Phase C): additive and reversible.
//   up   = ADD COLUMN (all NULL-able, no default needed) and two indexes, ONLY on this feature's own tables:
//          interested_leads_settings, interested_leads, interested_leads_sends, whatsapp_contact_tags (Phase 2a's).
//          No DROP / MODIFY / RENAME / UPDATE / DELETE, no foreign key.
//   down = drops exactly those indexes and columns.

const root = fileURLToPath(new URL("../../../", import.meta.url));
const read = (p: string) => readFile(root + p, "utf8");
const statements = (sql: string) =>
  sql
    .split("\n")
    .filter((l) => !l.trim().startsWith("--"))
    .join("\n")
    .split(";")
    .map((s) => s.trim())
    .filter(Boolean);
const DIR = "prisma/migrations/0056_call_followups_matching";
const OWN = ["interested_leads_settings", "interested_leads", "interested_leads_sends", "whatsapp_contact_tags"];
const COLUMNS: Record<string, string[]> = {
  interested_leads_settings: ["templateMapConvertedAt"],
  interested_leads: ["agentId", "budgetHint", "clientId", "copyId", "industryId", "listingId", "locationHint", "matchedBy", "suggestedListingIds", "topic"],
  interested_leads_sends: ["copyId", "listingId"],
  whatsapp_contact_tags: ["industryId"],
};
const INDEXES = ["interested_leads_industryId_idx", "whatsapp_contact_tags_industryId_idx"];

const added = (stmts: string[]) => {
  const out: Record<string, string[]> = {};
  for (const s of stmts.filter((x) => x.startsWith("ALTER TABLE"))) {
    const table = s.match(/ALTER TABLE `([^`]+)`/)![1]!;
    out[table] = [...s.matchAll(/ADD COLUMN `([^`]+)`/g)].map((m) => m[1]!).sort();
  }
  return out;
};

describe("migration 0056_call_followups_matching", () => {
  it("up only ADDs nullable columns and two indexes, on the feature's own tables", async () => {
    const up = statements(await read(`${DIR}/migration.sql`));
    expect(added(up)).toEqual(COLUMNS);
    for (const s of up.filter((x) => x.startsWith("ALTER TABLE"))) {
      expect(OWN).toContain(s.match(/ALTER TABLE `([^`]+)`/)![1]);
      expect(s.replace(/ADD COLUMN `[^`]+` [A-Z]+(\(\d+\))? NULL(,|$)/g, "").replace(/ALTER TABLE `[^`]+`/, "").trim()).toBe("");
    }
    const idx = up.filter((x) => x.startsWith("CREATE INDEX"));
    expect(idx.map((s) => s.match(/CREATE INDEX `([^`]+)`/)![1]).sort()).toEqual(INDEXES);
    expect(up.filter((x) => !x.startsWith("ALTER TABLE") && !x.startsWith("CREATE INDEX"))).toEqual([]);
    for (const s of up) expect(s).not.toMatch(/\bDROP\b|\bMODIFY\b|\bRENAME\b|\bUPDATE\b|\bDELETE\b|\bREFERENCES\b|FOREIGN KEY/i);
  });

  it("down drops exactly those indexes and columns", async () => {
    const down = statements(await read(`${DIR}/down.sql`));
    const dropped: Record<string, string[]> = {};
    const indexes: string[] = [];
    for (const s of down) {
      const table = s.match(/(?:ALTER TABLE|ON) `([^`]+)`/)?.[1];
      for (const m of s.matchAll(/DROP INDEX `([^`]+)`/g)) indexes.push(m[1]!);
      const cols = [...s.matchAll(/DROP COLUMN `([^`]+)`/g)].map((m) => m[1]!);
      if (table && cols.length) dropped[table] = [...(dropped[table] ?? []), ...cols].sort();
    }
    expect(dropped).toEqual(COLUMNS);
    expect(indexes.sort()).toEqual(INDEXES);
  });

  it("the Prisma schema has the columns, still with no relation to or from Call follow-ups' tables", async () => {
    const schema = await read("prisma/schema.prisma");
    const model = (name: string) => schema.split(/\nmodel /).find((m) => m.startsWith(`${name} `))!;
    for (const c of ["topic", "locationHint", "budgetHint", "industryId", "matchedBy", "agentId", "clientId", "suggestedListingIds", "copyId", "listingId"])
      expect(model("InterestedLead")).toMatch(new RegExp(`\\n\\s+${c}\\s+\\S+\\?`));
    expect(model("InterestedLeadSettings")).toMatch(/templateMapConvertedAt\s+DateTime\?/);
    expect(model("WhatsAppContactTag")).toMatch(/industryId\s+String\?/);
    expect(model("InterestedLeadSend")).toMatch(/copyId\s+String\?/);
  });
});

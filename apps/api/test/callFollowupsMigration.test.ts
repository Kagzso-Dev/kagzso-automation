import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

// Migration 0055_call_followups: additive and reversible.
//   up   = CREATE TABLE for the four followup_* tables (no foreign keys), then ONE INSERT IGNORE that copies the
//          existing interest fields (interested_leads_settings.fields, only read) into followup_industries.
//          No ALTER / DROP / UPDATE / DELETE on anything: leads, tags and the settings row stay as they are.
//   down = DROP TABLE IF EXISTS for exactly those four
//   the Prisma schema maps exactly these tables; no relation either way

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

const TABLES = ["followup_industries", "followup_clients", "followup_listings", "followup_template_copies"];
const MODELS = ["FollowUpIndustry", "FollowUpClient", "FollowUpListing", "FollowUpTemplateCopy"];
const DIR = "prisma/migrations/0055_call_followups";

describe("migration 0055_call_followups", () => {
  it("up creates the four new tables and copies the interest fields into industries; nothing else", async () => {
    const up = statements(await read(`${DIR}/migration.sql`));
    const creates = up.filter((s) => s.startsWith("CREATE TABLE"));
    expect(creates.map((s) => s.match(/CREATE TABLE `([^`]+)`/)![1]).sort()).toEqual([...TABLES].sort());
    const rest = up.filter((s) => !s.startsWith("CREATE TABLE"));
    expect(rest).toHaveLength(1);
    const insert = rest[0]!;
    expect(insert).toMatch(/^INSERT IGNORE INTO `followup_industries`/);
    expect(insert).toMatch(/FROM `interested_leads_settings` s/);
    expect(insert).toMatch(/JSON_TABLE\(s\.`fields`/);
    expect(insert).toMatch(/TRIM\(f\.`name`\) <> ''/); // blanks skipped; duplicates in another case collapse (same id, INSERT IGNORE)
    for (const s of up) expect(s).not.toMatch(/\bALTER\b|\bDROP\b|\bRENAME\b|\bTRUNCATE\b|\bDELETE\b|\bUPDATE\b|\bREFERENCES\b|FOREIGN KEY/i);
    const all = up.join("\n");
    expect(all).toContain("UNIQUE INDEX `followup_industries_name_key`(`name`)");
    expect(all).toContain("UNIQUE INDEX `followup_clients_industryId_name_key`(`industryId`, `name`)");
    expect(all).toMatch(/`active` BOOLEAN NOT NULL DEFAULT true/);
  });

  it("down drops exactly those four, and nothing else", async () => {
    const down = statements(await read(`${DIR}/down.sql`));
    expect(down.every((s) => s.startsWith("DROP TABLE IF EXISTS `followup_"))).toBe(true);
    expect(down.map((s) => s.match(/`([^`]+)`/)![1]).sort()).toEqual([...TABLES].sort());
  });

  it("the Prisma schema maps exactly these tables, with no relation either way", async () => {
    const schema = await read("prisma/schema.prisma");
    const mapped = [...schema.matchAll(/@@map\("(followup_[a-z_]+)"\)/g)].map((m) => m[1]);
    // + followup_email_templates (0063).
    expect(mapped.sort()).toEqual([...TABLES, "followup_email_templates"].sort());
    for (const m of schema.split(/\nmodel /).slice(1)) {
      const name = m.split(/\s/)[0]!;
      if (MODELS.includes(name)) {
        expect(m, `${name} must not point at another table`).not.toMatch(/@relation/);
        continue;
      }
      expect(m, `${name} must not reference Call follow-ups`).not.toMatch(/\bFollowUp(Industry|Client|Listing|TemplateCopy)\b/);
    }
  });
});

import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

// Migrations 0053_interested_leads and 0054_interested_leads_contacts: additive only, and reversible.
//   0053 up   = CREATE TABLE for the five interested_leads* tables; no foreign keys, no ALTER / DROP on anything
//   0053 down = DROP TABLE IF EXISTS for exactly those five, nothing else
//   0054 up   = two new tables (interested_leads_suppressions, whatsapp_contact_tags) + nullable columns and an index on
//               interested_leads (0053's own table); nothing on whatsapp_contacts or any other existing table
//   0054 down = drops exactly those
//   the Prisma schema maps exactly these tables, they point at no other model, and no other model points at them
//   the mode column defaults to 'off'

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

const TABLES = ["interested_leads_settings", "interested_leads", "interested_leads_sends", "interested_leads_shadow", "interested_leads_events"];
const TABLES_0054 = ["interested_leads_suppressions", "whatsapp_contact_tags"];
const COLUMNS_0054 = ["contactAt", "contactId", "contactNote", "contactResult", "qualifiedAt", "qualifiedBy", "wrongLeadAt", "wrongLeadByEmail"];

describe("migration 0053_interested_leads", () => {
  it("up only creates the five new tables (mode defaults to off)", async () => {
    const up = statements(await read("prisma/migrations/0053_interested_leads/migration.sql"));
    expect(up.every((s) => s.startsWith("CREATE TABLE `interested_leads"))).toBe(true);
    expect(up.map((s) => s.match(/CREATE TABLE `([^`]+)`/)![1]).sort()).toEqual([...TABLES].sort());
    for (const s of up) expect(s).not.toMatch(/\bALTER\b|\bDROP\b|\bRENAME\b|\bTRUNCATE\b|\bDELETE\b|\bUPDATE\b|\bREFERENCES\b|FOREIGN KEY/i);
    const all = up.join("\n");
    expect(all).toContain("`mode` VARCHAR(16) NOT NULL DEFAULT 'off'");
    expect(all).toContain("`confidenceThreshold` DOUBLE NOT NULL DEFAULT 0.85");
    expect(all).toContain("UNIQUE INDEX `interested_leads_callLogId_key`(`callLogId`)");
    expect(all).toContain("UNIQUE INDEX `interested_leads_shadow_leadId_key`(`leadId`)");
    expect(all).toContain("`startTime` VARCHAR(5) NOT NULL DEFAULT '09:00'");
    expect(all).toContain("`endTime` VARCHAR(5) NOT NULL DEFAULT '21:00'");
  });

  it("down drops exactly those five, and nothing else", async () => {
    const down = statements(await read("prisma/migrations/0053_interested_leads/down.sql"));
    expect(down.every((s) => s.startsWith("DROP TABLE IF EXISTS `interested_leads"))).toBe(true);
    expect(down.map((s) => s.match(/`([^`]+)`/)![1]).sort()).toEqual([...TABLES].sort());
  });

  it("the Prisma schema maps exactly these tables, with no relation either way", async () => {
    const schema = await read("prisma/schema.prisma");
    const mapped = [...schema.matchAll(/@@map\("(interested_leads[a-z_]*|whatsapp_contact_tags)"\)/g)].map((m) => m[1]);
    // + interested_leads_emails (0063), and interested_leads_auto (0061, Full auto's claims; il-0061-migration-check.mjs checks that migration).
    expect(mapped.sort()).toEqual([...TABLES, ...TABLES_0054, "interested_leads_auto", "interested_leads_emails"].sort());
    for (const m of schema.split(/\nmodel /).slice(1)) {
      const name = m.split(/\s/)[0];
      if (name.startsWith("InterestedLead") || name === "WhatsAppContactTag") {
        expect(m, `${name} must not point at another table`).not.toMatch(/@relation/);
        continue;
      }
      expect(m, `${name} must not reference Interested leads`).not.toMatch(/InterestedLead|WhatsAppContactTag/);
    }
  });
});

describe("migration 0054_interested_leads_contacts", () => {
  it("up: two new tables, nullable columns + one index on interested_leads, and nothing on any other table", async () => {
    const up = statements(await read("prisma/migrations/0054_interested_leads_contacts/migration.sql"));
    const created = up.filter((s) => s.startsWith("CREATE TABLE")).map((s) => s.match(/CREATE TABLE `([^`]+)`/)![1]);
    expect(created.sort()).toEqual([...TABLES_0054].sort());
    const others = up.filter((s) => !s.startsWith("CREATE TABLE"));
    expect(others).toHaveLength(2);
    const alter = others.find((s) => s.startsWith("ALTER TABLE"))!;
    expect(alter.startsWith("ALTER TABLE `interested_leads` ")).toBe(true);
    const added = [...alter.matchAll(/ADD COLUMN `([^`]+)` [^,]+ NULL/g)].map((m) => m[1]);
    expect(added.sort()).toEqual([...COLUMNS_0054].sort());
    expect(alter).not.toMatch(/NOT NULL|DROP|MODIFY|CHANGE|RENAME/);
    expect(others.find((s) => s.startsWith("CREATE INDEX"))).toBe("CREATE INDEX `interested_leads_qualifiedBy_qualifiedAt_idx` ON `interested_leads`(`qualifiedBy`, `qualifiedAt`)");
    for (const s of up) expect(s).not.toMatch(/whatsapp_contacts`|\bDROP\b|\bTRUNCATE\b|\bDELETE\b|\bUPDATE\b|\bREFERENCES\b|FOREIGN KEY/i);
    const all = up.join("\n");
    expect(all).toContain("UNIQUE INDEX `interested_leads_suppressions_phone_key`(`phone`)");
    expect(all).toContain("UNIQUE INDEX `whatsapp_contact_tags_contactId_label_key`(`contactId`, `label`)");
  });

  it("down drops exactly what up added", async () => {
    const down = statements(await read("prisma/migrations/0054_interested_leads_contacts/down.sql"));
    expect(down.filter((s) => s.startsWith("DROP TABLE")).map((s) => s.match(/`([^`]+)`/)![1]).sort()).toEqual([...TABLES_0054].sort());
    expect(down).toContain("DROP INDEX `interested_leads_qualifiedBy_qualifiedAt_idx` ON `interested_leads`");
    const alter = down.find((s) => s.startsWith("ALTER TABLE"))!;
    expect(alter.startsWith("ALTER TABLE `interested_leads` ")).toBe(true);
    expect([...alter.matchAll(/DROP COLUMN `([^`]+)`/g)].map((m) => m[1]).sort()).toEqual([...COLUMNS_0054].sort());
    expect(down).toHaveLength(4);
  });

  it("the WhatsAppContact model is unchanged: no tag relation, no new column", async () => {
    const schema = await read("prisma/schema.prisma");
    const model = schema.split(/\nmodel /).find((m) => m.startsWith("WhatsAppContact {"))!;
    expect(model).not.toMatch(/WhatsAppContactTag|\btags?\b|qualified|wrongLead/);
  });
});

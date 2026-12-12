import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

// Migration 0058_interested_leads_declined_industry: additive and reversible.
//   up   = four NULL-able columns on interested_leads (this feature's own table), nothing else.
//   down = drops exactly those four.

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
const DIR = "prisma/migrations/0058_interested_leads_declined_industry";
const COLUMNS = ["statedBusiness", "stopLine", "stopRequested", "whatsappDeclined"];

describe("migration 0058_interested_leads_declined_industry", () => {
  it("up only ADDs four nullable columns to interested_leads", async () => {
    const up = statements(await read(`${DIR}/migration.sql`));
    expect(up).toHaveLength(1);
    const s = up[0]!;
    expect(s.match(/ALTER TABLE `([^`]+)`/)![1]).toBe("interested_leads");
    expect([...s.matchAll(/ADD COLUMN `([^`]+)`/g)].map((m) => m[1]).sort()).toEqual(COLUMNS);
    expect(s.replace(/ADD COLUMN `[^`]+` [A-Z]+(\(\d+\))? NULL(,|$)/g, "").replace(/ALTER TABLE `[^`]+`/, "").trim()).toBe("");
    expect(s).not.toMatch(/\bDROP\b|\bMODIFY\b|\bRENAME\b|\bUPDATE\b|\bDELETE\b|\bREFERENCES\b|FOREIGN KEY|\bDEFAULT\b/i);
  });

  it("down drops exactly those four columns", async () => {
    const down = statements(await read(`${DIR}/down.sql`));
    expect(down).toHaveLength(1);
    expect(down[0]!.match(/ALTER TABLE `([^`]+)`/)![1]).toBe("interested_leads");
    expect([...down[0]!.matchAll(/DROP COLUMN `([^`]+)`/g)].map((m) => m[1]).sort()).toEqual(COLUMNS);
  });

  it("the Prisma schema has the same four columns, all optional", async () => {
    const schema = await read("prisma/schema.prisma");
    const model = schema.slice(schema.indexOf("model InterestedLead {"), schema.indexOf("@@map(\"interested_leads\")"));
    expect(model).toMatch(/whatsappDeclined\s+Boolean\?/);
    expect(model).toMatch(/stopRequested\s+Boolean\?/);
    expect(model).toMatch(/stopLine\s+String\?\s+@db\.VarChar\(300\)/);
    expect(model).toMatch(/statedBusiness\s+String\?\s+@db\.VarChar\(60\)/);
  });
});

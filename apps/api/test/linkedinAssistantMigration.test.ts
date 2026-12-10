import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

// Migration 0052_linkedin_assistant (LinkedIn Outreach): additive only, and reversible.
//   up   = CREATE TABLE for the five linkedin_assistant_* tables; no foreign keys, no ALTER / DROP on anything
//   down = DROP TABLE IF EXISTS for exactly those five, nothing else
//   the Prisma schema maps exactly those five, and no other model points at them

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

const TABLES = ["linkedin_assistant_settings", "linkedin_assistant_templates", "linkedin_assistant_contacts", "linkedin_assistant_events", "linkedin_assistant_do_not_contact"];

describe("migration 0052_linkedin_assistant", () => {
  it("up only creates the five new tables", async () => {
    const up = statements(await read("prisma/migrations/0052_linkedin_assistant/migration.sql"));
    expect(up.every((s) => s.startsWith("CREATE TABLE `linkedin_assistant_"))).toBe(true);
    const created = up.map((s) => s.match(/CREATE TABLE `([^`]+)`/)![1]);
    expect(created.sort()).toEqual([...TABLES].sort());
    for (const s of up) expect(s).not.toMatch(/\bALTER\b|\bDROP\b|\bRENAME\b|\bTRUNCATE\b|\bDELETE\b|\bUPDATE\b|\bREFERENCES\b|FOREIGN KEY/i);
    const all = up.join("\n");
    expect(all).toContain("UNIQUE INDEX `linkedin_assistant_contacts_profileUrl_key`(`profileUrl`)");
    expect(all).toContain("UNIQUE INDEX `linkedin_assistant_do_not_contact_profileUrl_key`(`profileUrl`)");
  });

  it("down drops exactly those five, and nothing else", async () => {
    const down = statements(await read("prisma/migrations/0052_linkedin_assistant/down.sql"));
    expect(down.every((s) => s.startsWith("DROP TABLE IF EXISTS `linkedin_assistant_"))).toBe(true);
    expect(down.map((s) => s.match(/`([^`]+)`/)![1]).sort()).toEqual([...TABLES].sort());
  });

  it("the Prisma schema maps exactly these five, and no other model points at them", async () => {
    const schema = await read("prisma/schema.prisma");
    const mapped = [...schema.matchAll(/@@map\("(linkedin_assistant_[a-z_]+)"\)/g)].map((m) => m[1]);
    expect(mapped.sort()).toEqual([...TABLES].sort());
    for (const m of schema.split(/\nmodel /).slice(1)) {
      const name = m.split(/\s/)[0];
      if (name.startsWith("LinkedInAssistant")) {
        expect(m, `${name} must not point at another table`).not.toMatch(/@relation/);
        continue;
      }
      expect(m, `${name} must not reference LinkedIn Outreach`).not.toMatch(/LinkedInAssistant/);
    }
  });
});

import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

// Migrations 0049_linkedin_inbox and 0050_linkedin_inbox_runs (Run DM): additive only, and reversible.
//   up   = CREATE TABLE for the six linkedin_inbox_* tables + the one foreign key between two of them; nothing else
//   down = DROP TABLE for exactly those six (child before parent), nothing else
//   the Prisma schema maps exactly those six tables
// (A real MySQL up → down → up round-trip was also run by hand on a throwaway database; see the hand-over notes.)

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

const RUN_TABLES = ["linkedin_inbox_runs", "linkedin_inbox_run_steps"];

const TABLES = [
  "linkedin_inbox_templates",
  "linkedin_inbox_media",
  "linkedin_inbox_contacts",
  "linkedin_inbox_actions",
  "linkedin_inbox_settings",
  "linkedin_inbox_events",
];

describe("migration 0049_linkedin_inbox", () => {
  it("up only creates the six new tables and their own foreign key", async () => {
    const up = statements(await read("prisma/migrations/0049_linkedin_inbox/migration.sql"));
    const created = up.filter((s) => s.startsWith("CREATE TABLE")).map((s) => s.match(/CREATE TABLE `([^`]+)`/)![1]);
    expect(created.sort()).toEqual([...TABLES].sort());
    const others = up.filter((s) => !s.startsWith("CREATE TABLE"));
    expect(others).toEqual([
      "ALTER TABLE `linkedin_inbox_media` ADD CONSTRAINT `linkedin_inbox_media_templateId_fkey` FOREIGN KEY (`templateId`) REFERENCES `linkedin_inbox_templates`(`id`) ON DELETE CASCADE ON UPDATE CASCADE",
    ]);
    for (const s of up) {
      const body = s.replace(/ON (DELETE|UPDATE) CASCADE/g, ""); // the foreign key's own clauses
      expect(body).not.toMatch(/\bDROP\b|\bRENAME\b|\bTRUNCATE\b|\bDELETE\b|\bUPDATE\b/i);
      for (const name of s.matchAll(/`([a-zA-Z_]+)`\s*\(/g)) if (/REFERENCES/.test(s)) expect(name[1]).toMatch(/^linkedin_inbox_/);
    }
    expect(up.join("\n")).toContain("UNIQUE INDEX `linkedin_inbox_actions_contactId_templateId_kind_key`(`contactId`, `templateId`, `kind`)");
    expect(up.join("\n")).toContain("UNIQUE INDEX `linkedin_inbox_contacts_profileUrl_key`(`profileUrl`)");
  });

  it("down drops exactly those six, the media table before the templates it points at", async () => {
    const down = statements(await read("prisma/migrations/0049_linkedin_inbox/down.sql"));
    expect(down.every((s) => s.startsWith("DROP TABLE IF EXISTS `linkedin_inbox_"))).toBe(true);
    const dropped = down.map((s) => s.match(/`([^`]+)`/)![1]);
    expect([...dropped].sort()).toEqual([...TABLES].sort());
    expect(dropped.indexOf("linkedin_inbox_media")).toBeLessThan(dropped.indexOf("linkedin_inbox_templates"));
  });

  it("the Prisma schema maps exactly these tables (+ 0050's two), and no existing model points at them", async () => {
    const schema = await read("prisma/schema.prisma");
    const mapped = [...schema.matchAll(/@@map\("(linkedin_inbox_[a-z_]+)"\)/g)].map((m) => m[1]);
    expect(mapped.sort()).toEqual([...TABLES, ...RUN_TABLES].sort());
    const models = schema.split(/\nmodel /).slice(1);
    for (const m of models) {
      const name = m.split(/\s/)[0];
      if (name.startsWith("LinkedInInbox")) continue;
      expect(m, `${name} must not reference LinkedIn Inbox`).not.toMatch(/LinkedInInbox/);
    }
  });
});

describe("migration 0050_linkedin_inbox_runs", () => {
  it("up only creates the two Run DM tables and their own foreign key", async () => {
    const up = statements(await read("prisma/migrations/0050_linkedin_inbox_runs/migration.sql"));
    const created = up.filter((s) => s.startsWith("CREATE TABLE")).map((s) => s.match(/CREATE TABLE `([^`]+)`/)![1]);
    expect(created.sort()).toEqual([...RUN_TABLES].sort());
    expect(up.filter((s) => !s.startsWith("CREATE TABLE"))).toEqual([
      "ALTER TABLE `linkedin_inbox_run_steps` ADD CONSTRAINT `linkedin_inbox_run_steps_runId_fkey` FOREIGN KEY (`runId`) REFERENCES `linkedin_inbox_runs`(`id`) ON DELETE CASCADE ON UPDATE CASCADE",
    ]);
    for (const s of up) expect(s.replace(/ON (DELETE|UPDATE) CASCADE/g, "")).not.toMatch(/DROP|RENAME|TRUNCATE|DELETE|UPDATE/i);
  });

  it("down drops exactly those two, the steps before the runs they point at", async () => {
    const down = statements(await read("prisma/migrations/0050_linkedin_inbox_runs/down.sql"));
    expect(down).toEqual(["DROP TABLE IF EXISTS `linkedin_inbox_run_steps`", "DROP TABLE IF EXISTS `linkedin_inbox_runs`"]);
  });
});

describe("migration 0051_linkedin_inbox_run_dm_settings", () => {
  const COLUMNS = [
    "runDmEnabled",
    "runDmHelperUrl",
    "runDmHelperTokenHash",
    "runDmHelperTokenHint",
    "runDmHelperTokenAt",
    "runDmHelperTokenBy",
    "runDmDailyDmCap",
    "runDmDailyRequestCap",
    "runDmWeeklyRequestCap",
    "runDmGapMinSeconds",
    "runDmGapMaxSeconds",
    "runDmStartTime",
    "runDmEndTime",
    "runDmTimezone",
    "runDmFallbackCompany",
    "runDmFallbackPosition",
  ];

  it("up only ADDs the 16 Run DM columns to linkedin_inbox_settings, each nullable or with a default (Run DM off)", async () => {
    const up = statements(await read("prisma/migrations/0051_linkedin_inbox_run_dm_settings/migration.sql"));
    expect(up).toHaveLength(1);
    expect(up[0]).toMatch(/^ALTER TABLE `linkedin_inbox_settings` ADD COLUMN/);
    expect(up[0]).not.toMatch(/\b(DROP|MODIFY|CHANGE|RENAME)\b/);
    const added = [...up[0]!.matchAll(/ADD COLUMN `([^`]+)` ([^,]+)/g)].map((m) => ({ name: m[1]!, def: m[2]! }));
    expect(added.map((c) => c.name).sort()).toEqual([...COLUMNS].sort());
    for (const c of added) expect(c.def, c.name).toMatch(/\bNULL\b|DEFAULT/);
    expect(added.find((c) => c.name === "runDmEnabled")!.def).toMatch(/DEFAULT false/);
  });

  it("down drops exactly those columns and nothing else", async () => {
    const down = statements(await read("prisma/migrations/0051_linkedin_inbox_run_dm_settings/down.sql"));
    expect(down).toHaveLength(1);
    expect(down[0]).toMatch(/^ALTER TABLE `linkedin_inbox_settings`/);
    expect([...down[0]!.matchAll(/DROP COLUMN `([^`]+)`/g)].map((m) => m[1]).sort()).toEqual([...COLUMNS].sort());
    expect(down[0]).not.toMatch(/DROP TABLE/);
  });
});

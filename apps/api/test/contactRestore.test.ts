import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { byRestoredFirst, restoredByStatus, restoredFirstPage, restoredFromArchive } from "../src/domain/contactRestore.js";

// Restored contacts come first (migration 0064): the shared order and paging on their own. The same through the real HTTP
// routes on a real MySQL, for every screen: contactRestore.db.test.ts.

interface Row {
  id: string;
  createdAt: Date;
  restoredAt: Date | null;
}
const at = (minute: number) => new Date(Date.UTC(2026, 11, 1, 0, minute));
const row = (id: string, created: number, restored?: number): Row => ({ id, createdAt: at(created), restoredAt: restored === undefined ? null : at(restored) });

/** Prisma's part: filter, sort and slice as asked. */
const finder = (rows: Row[], reads: number[] = []) => async (q: Parameters<Parameters<typeof restoredFirstPage<Row>>[1]>[0]) => {
  const hits = rows.filter((r) => (q.where.restoredAt === null) === (r.restoredAt === null));
  hits.sort((a, b) => {
    for (const o of q.orderBy) {
      const key = Object.keys(o)[0] as keyof Row;
      if (+a[key]! !== +b[key]! && key !== "id") return +b[key]! - +a[key]!;
      if (key === "id" && a.id !== b.id) return a.id < b.id ? 1 : -1;
    }
    return 0;
  });
  const page = hits.slice(q.skip, q.skip + q.take);
  reads.push(page.length);
  return page;
};
const ids = (rows: Row[]) => rows.map((r) => r.id);

describe("restored first", () => {
  it("nothing restored: newest first, as before", async () => {
    const rows = [row("a", 1), row("b", 2), row("c", 3)];
    expect(ids(await restoredFirstPage({ skip: 0, take: 2 }, finder(rows)))).toEqual(["c", "b"]);
    expect(ids(await restoredFirstPage({ skip: 2, take: 2 }, finder(rows)))).toEqual(["a"]);
  });

  it("the last restored is first; a contact added after that is above it", async () => {
    const rows = [row("old", 1, 50), row("older", 0, 60), row("b", 2), row("new", 70)];
    expect(ids(await restoredFirstPage({ skip: 0, take: 10 }, finder(rows)))).toEqual(["new", "older", "old", "b"]);
  });

  it("restored together: on top, in the order they had", async () => {
    const rows = [row("a", 1, 50), row("b", 2, 50), row("c", 3, 50), row("d", 4)];
    expect(ids(await restoredFirstPage({ skip: 0, take: 10 }, finder(rows)))).toEqual(["c", "b", "a", "d"]);
  });

  it("every page of every size is the same cut of the same order: no row twice, none missing", async () => {
    // Restored rows at the top, between the others, and at the end; dates that repeat.
    const rows = Array.from({ length: 41 }, (_, i) => row(`r${String(i).padStart(2, "0")}`, Math.floor(i / 2), i % 3 === 0 ? Math.floor(i / 2) + ((i * 7) % 23) : undefined));
    const whole = ids([...rows].sort(byRestoredFirst));
    for (const take of [1, 2, 5, 25, 100])
      for (let skip = 0; skip < rows.length + take; skip += take) expect(ids(await restoredFirstPage({ skip, take }, finder(rows))), `skip ${skip} take ${take}`).toEqual(whole.slice(skip, skip + take));
  });

  it("page 1 reads a page of each kind, however many were restored", async () => {
    const reads: number[] = [];
    await restoredFirstPage({ skip: 0, take: 25 }, finder(Array.from({ length: 500 }, (_, i) => row(`r${i}`, i, i % 2 ? 1000 + i : undefined)), reads));
    expect(reads).toEqual([25, 25]);
  });
});

describe("what a restore writes", () => {
  it("out of the archive, with the time; nothing else is touched", () => {
    expect(restoredFromArchive(at(5))).toEqual({ archivedAt: null, archiveReason: null, restoredAt: at(5) });
  });

  it("a status: only an opted-out contact made Active again", () => {
    for (const before of ["UNSUBSCRIBED", "BLOCKED", "BOUNCED", "COMPLAINED"]) expect(restoredByStatus(before, "ACTIVE")).toEqual({ restoredAt: expect.any(Date) });
    for (const [before, after] of [["PAUSED", "ACTIVE"], ["ACTIVE", "ACTIVE"], ["ACTIVE", "UNSUBSCRIBED"], ["UNSUBSCRIBED", undefined], ["UNSUBSCRIBED", "BLOCKED"]] as const)
      expect(restoredByStatus(before, after)).toEqual({});
  });
});

describe("migration 0064_restored_first", () => {
  const sql = (file: string) =>
    readFileSync(fileURLToPath(new URL(`../../../prisma/migrations/0064_restored_first/${file}`, import.meta.url)), "utf8")
      .split("\n")
      .filter((l) => !l.startsWith("--"))
      .join("\n");
  it("only adds a nullable column and its index to the four tables; down takes out exactly those", () => {
    const up = sql("migration.sql").split(";").map((s) => s.trim()).filter(Boolean);
    const tables = ["Contact", "whatsapp_contacts", "ai_call_customers", "interested_leads"];
    expect(up).toEqual(tables.flatMap((t) => [`ALTER TABLE \`${t}\` ADD COLUMN \`restoredAt\` DATETIME(3) NULL`, `CREATE INDEX \`${t}_restoredAt_idx\` ON \`${t}\`(\`restoredAt\`)`]));
    const down = sql("down.sql");
    for (const t of tables) expect(down).toContain(`ALTER TABLE \`${t}\` DROP INDEX \`${t}_restoredAt_idx\`, DROP COLUMN \`restoredAt\``);
    expect(down.match(/DROP COLUMN/g)).toHaveLength(tables.length);
  });
});

// In-memory Prisma for LinkedIn Outreach (migration 0052) — enough of Prisma's API for domain/linkedinAssistant/store.ts
// and routes/linkedinAssistant.ts. It also holds a `linkedInInboxContact` table, which the feature may only READ: any
// create / update / delete on it is recorded in `assistant.inboxWrites` so a test can assert there were none.
// `assistant.missing = true` makes the feature's own tables fail like a database without the migration (P2021).
// Not a test file itself. Use it as:
//
//   vi.mock("../src/prisma.js", async () => ({ prisma: (await import("./fakePrismaLinkedInAssistant.js")).db }));

type Row = Record<string, any>;

const DEFAULTS: Record<string, () => Row> = {
  linkedInAssistantSettings: () => ({ samplesAddedAt: null, updatedByEmail: null }),
  linkedInAssistantTemplate: () => ({ followUp1: null, followUp2: null, isSample: false }),
  linkedInAssistantContact: () => ({
    firstName: null,
    lastName: null,
    company: null,
    role: null,
    notes: null,
    sourceContactId: null,
    templateId: null,
    status: "new",
    skippedOn: null,
    sentAt: null,
    acceptedAt: null,
    repliedAt: null,
    whatsappAt: null,
    closedAt: null,
    followUps: 0,
    lastFollowUpAt: null,
  }),
  linkedInAssistantEvent: () => ({ contactId: null, contactName: null, fromStatus: null, toStatus: null, detail: null, userId: null, userEmail: null }),
  linkedInAssistantDoNotContact: () => ({ name: null }),
  // LinkedIn Inbox (READ ONLY for this feature)
  linkedInInboxContact: () => ({ firstName: null, lastName: null, email: null, company: null, position: null }),
};
const OWN = new Set(["linkedInAssistantSettings", "linkedInAssistantTemplate", "linkedInAssistantContact", "linkedInAssistantEvent", "linkedInAssistantDoNotContact"]);
const UNIQUE: Record<string, string[]> = { linkedInAssistantContact: ["profileUrl"], linkedInAssistantDoNotContact: ["profileUrl"], linkedInInboxContact: ["profileUrl"] };
const HAS_UPDATED_AT = new Set(["linkedInAssistantSettings", "linkedInAssistantTemplate", "linkedInAssistantContact"]);

export const assistant = {
  tables: Object.fromEntries(Object.keys(DEFAULTS).map((k) => [k, [] as Row[]])) as Record<string, Row[]>,
  missing: false,
  inboxWrites: [] as string[],
  reset() {
    for (const k of Object.keys(this.tables)) this.tables[k] = [];
    this.missing = false;
    this.inboxWrites = [];
  },
  /** Seed a LinkedIn Inbox contact directly (as the Inbox's own import would have). */
  seedInbox(r: Row) {
    const row = { id: cuid(), ...DEFAULTS.linkedInInboxContact(), createdAt: new Date(), ...r };
    this.tables.linkedInInboxContact.push(row);
    return row;
  },
};

let seq = 0;
const cuid = () => `c${(++seq).toString(36).padStart(8, "0")}`;
const clone = (r: Row) => ({ ...r });

function cmp(a: unknown, b: unknown): number {
  const x = a instanceof Date ? a.getTime() : a;
  const y = b instanceof Date ? b.getTime() : b;
  if (x == null && y == null) return 0;
  if (x == null) return -1;
  if (y == null) return 1;
  return (x as number) < (y as number) ? -1 : (x as number) > (y as number) ? 1 : 0;
}
const same = (a: unknown, b: unknown) => (a instanceof Date || b instanceof Date ? a != null && b != null && cmp(a, b) === 0 : a === b);

function matchField(value: unknown, cond: unknown): boolean {
  if (cond === null) return value === null || value === undefined;
  if (cond instanceof Date || typeof cond !== "object") return same(value, cond);
  const c = cond as Row;
  if ("in" in c && !(c.in as unknown[]).some((v) => same(value, v))) return false;
  if ("notIn" in c && (c.notIn as unknown[]).some((v) => same(value, v))) return false;
  if ("not" in c && (c.not === null ? value == null : matchField(value, c.not))) return false;
  if ("gte" in c && (value == null || cmp(value, c.gte) < 0)) return false;
  if ("gt" in c && (value == null || cmp(value, c.gt) <= 0)) return false;
  if ("lte" in c && (value == null || cmp(value, c.lte) > 0)) return false;
  if ("lt" in c && (value == null || cmp(value, c.lt) >= 0)) return false;
  if ("contains" in c && !(typeof value === "string" && value.toLowerCase().includes(String(c.contains).toLowerCase()))) return false;
  return true;
}

function matches(r: Row, where: Row = {}): boolean {
  return Object.entries(where).every(([k, v]) => {
    if (v === undefined) return true;
    if (k === "AND") return (v as Row[]).every((w) => matches(r, w));
    if (k === "OR") return (v as Row[]).some((w) => matches(r, w));
    if (k === "NOT") return !matches(r, v as Row);
    return matchField(r[k], v);
  });
}

function order(rows: Row[], orderBy?: Row | Row[]): Row[] {
  if (!orderBy) return rows;
  const keys = (Array.isArray(orderBy) ? orderBy : [orderBy]).flatMap((o) => Object.entries(o));
  return [...rows].sort((a, b) => {
    for (const [k, dir] of keys) {
      const c = cmp(a[k], b[k]);
      if (c !== 0) return dir === "desc" ? -c : c;
    }
    return 0;
  });
}

const p2002 = (model: string) => Object.assign(new Error(`Unique constraint failed on ${model}`), { code: "P2002" });
const p2025 = () => Object.assign(new Error("Record to update not found."), { code: "P2025" });
const p2021 = () => Object.assign(new Error("The table `linkedin_assistant_settings` does not exist in the current database."), { code: "P2021" });

function checkUnique(model: string, row: Row, except?: Row) {
  const keys = UNIQUE[model] ?? [];
  if (assistant.tables[model].some((o) => o !== except && (o.id === row.id || keys.every((k) => same(o[k], row[k])) && keys.length > 0))) throw p2002(model);
}

const pick = (row: Row, select?: Row) => (select ? Object.fromEntries(Object.keys(select).filter((k) => select[k]).map((k) => [k, row[k]])) : row);

function apply(model: string, row: Row, data: Row) {
  for (const [k, v] of Object.entries(data)) {
    if (v === undefined) continue;
    if (v && typeof v === "object" && !(v instanceof Date) && "increment" in v) row[k] = (row[k] ?? 0) + v.increment;
    else row[k] = v;
  }
  if (HAS_UPDATED_AT.has(model)) row.updatedAt = new Date();
}

function model(name: string) {
  const table = () => assistant.tables[name];
  const guard =
    <A extends unknown[], R>(fn: (...a: A) => R, writes = false) =>
    async (...a: A): Promise<Awaited<R>> => {
      if (assistant.missing && OWN.has(name)) throw p2021();
      if (writes && !OWN.has(name)) assistant.inboxWrites.push(name);
      return await fn(...a);
    };
  return {
    findUnique: guard(({ where, select }: Row) => {
      const r = table().find((x) => matches(x, where));
      return r ? pick(clone(r), select) : null;
    }),
    findFirst: guard(({ where, orderBy }: Row = {}) => {
      const r = order(table().filter((x) => matches(x, where)), orderBy)[0];
      return r ? clone(r) : null;
    }),
    findMany: guard(({ where, orderBy, skip = 0, take, select }: Row = {}) => {
      const rows = order(table().filter((x) => matches(x, where)), orderBy);
      return rows.slice(skip, take === undefined ? undefined : skip + take).map((r) => pick(clone(r), select));
    }),
    count: guard(({ where }: Row = {}) => table().filter((x) => matches(x, where)).length),
    create: guard(({ data }: Row) => {
      const now = new Date();
      const row: Row = { id: cuid(), ...DEFAULTS[name](), createdAt: now, ...(HAS_UPDATED_AT.has(name) ? { updatedAt: now } : {}) };
      for (const [k, v] of Object.entries(data)) if (v !== undefined) row[k] = v;
      checkUnique(name, row);
      table().push(row);
      return clone(row);
    }, true),
    update: guard(({ where, data }: Row) => {
      const r = table().find((x) => matches(x, where));
      if (!r) throw p2025();
      const next = { ...r };
      apply(name, next, data);
      checkUnique(name, next, r);
      Object.assign(r, next);
      return clone(r);
    }, true),
    updateMany: guard(({ where, data }: Row) => {
      const rows = table().filter((x) => matches(x, where));
      for (const r of rows) apply(name, r, data);
      return { count: rows.length };
    }, true),
    upsert: guard(() => {
      throw new Error("upsert is not used by LinkedIn Outreach");
    }, true),
    delete: guard(({ where }: Row) => {
      const r = table().find((x) => matches(x, where));
      if (!r) throw p2025();
      assistant.tables[name] = table().filter((x) => x !== r);
      return clone(r);
    }, true),
    deleteMany: guard(({ where }: Row = {}) => {
      const before = table().length;
      assistant.tables[name] = table().filter((x) => !matches(x, where));
      return { count: before - table().length };
    }, true),
  };
}

export const db = Object.fromEntries(Object.keys(DEFAULTS).map((k) => [k, model(k)])) as Record<string, ReturnType<typeof model>>;

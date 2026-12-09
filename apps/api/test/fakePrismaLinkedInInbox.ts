// In-memory Prisma for the LinkedIn Inbox tables (migrations 0049 + 0050) — enough of Prisma's API for
// domain/linkedinInbox/store.ts and routes/linkedinInbox.ts: findUnique / findFirst / findMany (where with equality,
// in, gte, lt, contains, OR, AND; orderBy; skip / take; include media), count, create, update, updateMany, delete,
// deleteMany. Unique keys raise P2002 like MySQL. `inbox.missing = true` makes every call fail like a database
// without the migration (P2021). Not a test file itself. Use it as:
//
//   vi.mock("../src/prisma.js", async () => ({ prisma: (await import("./fakePrismaLinkedInInbox.js")).db }));

type Row = Record<string, any>;

const DEFAULTS: Record<string, () => Row> = {
  linkedInInboxTemplate: () => ({ connectionNote: null }),
  linkedInInboxMedia: () => ({ position: 0 }),
  linkedInInboxContact: () => ({
    firstName: null,
    lastName: null,
    email: null,
    company: null,
    position: null,
    connectedOn: null,
    isBusiness: false,
    connectionStatus: "unknown",
    messageStatus: null,
    lastError: null,
    lastActionAt: null,
    requestSentAt: null,
    connectedAt: null,
    repliedAt: null,
  }),
  linkedInInboxAction: () => ({
    mode: null,
    messageText: null,
    error: null,
    queuedAt: new Date(),
    claimedAt: null,
    claimedBy: null,
    doneAt: null,
    doneByEmail: null,
  }),
  linkedInInboxSettings: () => ({
    mode: "assisted",
    dailyDmCap: 20,
    dailyRequestCap: 10,
    weeklyRequestCap: 60,
    gapMinSeconds: 60,
    gapMaxSeconds: 180,
    startTime: "10:00",
    endTime: "18:00",
    timezone: "Asia/Kolkata",
    startDate: null,
    endDate: null,
    paused: false,
    pauseReason: null,
    pausedAt: null,
    consecutiveFailures: 0,
    nextActionAt: null,
    fullAutoConsentById: null,
    fullAutoConsentByEmail: null,
    fullAutoConsentAt: null,
    runnerKeyHash: null,
    runnerKeyExpiresAt: null,
    runnerSeenAt: null,
    runnerLoggedIn: false,
    // Settings → Run DM (migration 0051)
    runDmEnabled: false,
    runDmHelperUrl: null,
    runDmHelperTokenHash: null,
    runDmHelperTokenHint: null,
    runDmHelperTokenAt: null,
    runDmHelperTokenBy: null,
    runDmDailyDmCap: 20,
    runDmDailyRequestCap: 10,
    runDmWeeklyRequestCap: 60,
    runDmGapMinSeconds: 60,
    runDmGapMaxSeconds: 180,
    runDmStartTime: "10:00",
    runDmEndTime: "18:00",
    runDmTimezone: "Asia/Kolkata",
    runDmFallbackCompany: null,
    runDmFallbackPosition: null,
  }),
  linkedInInboxEvent: () => ({ detail: null, userId: null, userEmail: null }),
  linkedInInboxRun: () => ({
    processed: 0,
    sentDm: 0,
    sentRequest: 0,
    skipped: 0,
    pending: 0,
    failed: 0,
    replied: 0,
    selectorMisses: 0,
    currentStep: "write",
    currentContactName: null,
    currentActionId: null,
    lastResult: null,
    nextActionAt: null,
    stopRequested: false,
    endReason: null,
    endMessage: null,
    helperSeenAt: null,
    startedAt: inbox.now(),
    endedAt: null,
  }),
  linkedInInboxRunStep: () => ({ contactName: null, actionId: null, result: null, detail: null, error: null }),
};

const UNIQUE: Record<string, string[][]> = {
  linkedInInboxContact: [["profileUrl"]],
  linkedInInboxAction: [["contactId", "templateId", "kind"]],
};
const HAS_UPDATED_AT = new Set(["linkedInInboxTemplate", "linkedInInboxContact", "linkedInInboxAction", "linkedInInboxSettings", "linkedInInboxRun"]);

export const inbox = {
  tables: Object.fromEntries(Object.keys(DEFAULTS).map((k) => [k, [] as Row[]])) as Record<string, Row[]>,
  missing: false,
  /** The clock used for createdAt / updatedAt (tests may move it). */
  now: () => new Date(),
  reset() {
    for (const k of Object.keys(this.tables)) this.tables[k] = [];
    this.missing = false;
    this.now = () => new Date();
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
const same = (a: unknown, b: unknown) => (a instanceof Date || b instanceof Date ? cmp(a, b) === 0 && a != null && b != null : a === b);

function matchField(value: unknown, cond: unknown): boolean {
  if (cond === null) return value === null || value === undefined;
  if (cond instanceof Date || typeof cond !== "object") return same(value, cond);
  const c = cond as Row;
  if ("in" in c && !(c.in as unknown[]).some((v) => same(value, v))) return false;
  if ("notIn" in c && (c.notIn as unknown[]).some((v) => same(value, v))) return false;
  if ("not" in c && matchField(value, c.not)) return false;
  if ("equals" in c && !same(value, c.equals)) return false;
  if ("gte" in c && (value == null || cmp(value, c.gte) < 0)) return false;
  if ("gt" in c && (value == null || cmp(value, c.gt) <= 0)) return false;
  if ("lte" in c && (value == null || cmp(value, c.lte) > 0)) return false;
  if ("lt" in c && (value == null || cmp(value, c.lt) >= 0)) return false;
  if ("contains" in c && !(typeof value === "string" && value.toLowerCase().includes(String(c.contains).toLowerCase()))) return false;
  return true;
}

export function matches(r: Row, where: Row = {}): boolean {
  return Object.entries(where).every(([k, v]) => {
    if (v === undefined) return true;
    if (k === "AND") return (v as Row[]).every((w) => matches(r, w));
    if (k === "OR") return (v as Row[]).some((w) => matches(r, w));
    if (k === "NOT") return !matches(r, v as Row);
    if (k === "contactId_templateId_kind") return matches(r, v as Row);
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
const p2021 = () => Object.assign(new Error("The table `linkedin_inbox_settings` does not exist in the current database."), { code: "P2021" });

function checkUnique(model: string, row: Row, except?: Row) {
  for (const keys of UNIQUE[model] ?? []) {
    if (inbox.tables[model].some((o) => o !== except && keys.every((k) => same(o[k], row[k])))) throw p2002(model);
  }
  if (inbox.tables[model].some((o) => o !== except && o.id === row.id)) throw p2002(model);
}

function withInclude(model: string, row: Row, include?: Row): Row {
  const out = clone(row);
  if (model === "linkedInInboxTemplate" && include?.media) {
    out.media = order(inbox.tables.linkedInInboxMedia.filter((m) => m.templateId === row.id), { position: "asc" }).map(clone);
  }
  return out;
}

function pick(row: Row, select?: Row): Row {
  if (!select) return row;
  return Object.fromEntries(Object.keys(select).filter((k) => select[k]).map((k) => [k, row[k]]));
}

function apply(model: string, row: Row, data: Row) {
  for (const [k, v] of Object.entries(data)) {
    if (v === undefined) continue;
    if (v && typeof v === "object" && !(v instanceof Date) && "increment" in v) row[k] = (row[k] ?? 0) + v.increment;
    else row[k] = v;
  }
  if (HAS_UPDATED_AT.has(model)) row.updatedAt = new Date(Math.max(inbox.now().getTime(), (row.updatedAt?.getTime?.() ?? 0) + 1));
}

function model(name: string) {
  const table = () => inbox.tables[name];
  const guard =
    <A extends unknown[], R>(fn: (...a: A) => R) =>
    async (...a: A): Promise<Awaited<R>> => {
      if (inbox.missing) throw p2021();
      return await fn(...a);
    };
  return {
    findUnique: guard(({ where, include, select }: Row) => {
      const r = table().find((x) => matches(x, where));
      return r ? pick(withInclude(name, r, include), select) : null;
    }),
    findFirst: guard(({ where, orderBy, include }: Row = {}) => {
      const r = order(table().filter((x) => matches(x, where)), orderBy)[0];
      return r ? withInclude(name, r, include) : null;
    }),
    findMany: guard(({ where, orderBy, skip = 0, take, include, select }: Row = {}) => {
      const rows = order(table().filter((x) => matches(x, where)), orderBy);
      return rows.slice(skip, take === undefined ? undefined : skip + take).map((r) => pick(withInclude(name, r, include), select));
    }),
    count: guard(({ where }: Row = {}) => table().filter((x) => matches(x, where)).length),
    create: guard(({ data, include }: Row) => {
      const now = inbox.now();
      const row: Row = { id: cuid(), ...DEFAULTS[name](), createdAt: now, ...(HAS_UPDATED_AT.has(name) ? { updatedAt: now } : {}) };
      if (name === "linkedInInboxAction") row.queuedAt = now;
      for (const [k, v] of Object.entries(data)) if (v !== undefined) row[k] = v;
      checkUnique(name, row);
      table().push(row);
      return withInclude(name, row, include);
    }),
    update: guard(({ where, data, include }: Row) => {
      const r = table().find((x) => matches(x, where));
      if (!r) throw p2025();
      const next = { ...r };
      apply(name, next, data);
      checkUnique(name, next, r);
      Object.assign(r, next);
      return withInclude(name, r, include);
    }),
    updateMany: guard(({ where, data }: Row) => {
      const rows = table().filter((x) => matches(x, where));
      for (const r of rows) {
        const next = { ...r };
        apply(name, next, data);
        checkUnique(name, next, r);
        Object.assign(r, next);
      }
      return { count: rows.length };
    }),
    delete: guard(({ where }: Row) => {
      const r = table().find((x) => matches(x, where));
      if (!r) throw p2025();
      inbox.tables[name] = table().filter((x) => x !== r);
      if (name === "linkedInInboxTemplate") inbox.tables.linkedInInboxMedia = inbox.tables.linkedInInboxMedia.filter((m) => m.templateId !== r.id);
      return clone(r);
    }),
    deleteMany: guard(({ where }: Row = {}) => {
      const before = table().length;
      inbox.tables[name] = table().filter((x) => !matches(x, where));
      return { count: before - table().length };
    }),
  };
}

export const db = Object.fromEntries(Object.keys(DEFAULTS).map((k) => [k, model(k)])) as Record<string, ReturnType<typeof model>>;

// In-memory Prisma for Interested leads + Call follow-ups (migrations 0053, 0054, 0055, 0056) — enough of Prisma's API for domain/interestedLeads/* and
// routes/interestedLeads.ts. It also holds the existing tables the feature reads (call logs, WhatsApp templates /
// contacts / inbound messages / sends / batches). Every write is recorded in `fake.writes` ("model.op") so a test can
// assert the feature never writes a table it must only read. `fake.missing = true` makes the feature's own tables fail
// like a database without the migration (P2021). Not a test file itself. Use it as:
//
//   vi.mock("../src/prisma.js", async () => ({ prisma: (await import("./fakePrismaInterestedLeads.js")).db }));

type Row = Record<string, any>;

const DEFAULTS: Record<string, () => Row> = {
  interestedLeadSettings: () => ({
    mode: "off",
    confidenceThreshold: 0.85,
    dailyCap: 50,
    gapMinSec: 20,
    gapMaxSec: 60,
    startTime: "09:00",
    endTime: "21:00",
    timezone: "Asia/Kolkata",
    fields: null,
    templateMap: null,
    optOutPausePct: 3,
    failurePauseCount: 3,
    shadowMinDays: 7,
    shadowMinDecisions: 50,
    shadowStartedAt: null,
    shadowEndedAt: null,
    scanFrom: null,
    scanCursor: null,
    updatedByEmail: null,
    templateMapConvertedAt: null, // 0056
    // Full auto (0061)
    pausedAt: null,
    pausedReason: null,
    pausedByEmail: null,
    testMode: true,
    testAllowlist: null,
    autoDailyCap: 20,
    autoFromAt: null,
    nextAutoSendAt: null,
    // Email follow-ups (0063)
    emailAutoEnabled: false,
    emailAutoFromAt: null,
    emailAutoDailyCap: 20,
    emailTestMode: true,
    emailTestAllowlist: null,
    emailNextAutoSendAt: null,
    // The default message (0065)
    waDefaultCopies: null,
    waDefaultMissingFromAt: null,
    waDefaultUnclearFromAt: null,
    emailDefaultMissingFromAt: null,
    emailDefaultUnclearFromAt: null,
    // Auto WhatsApp per call stage (0067)
    autoStages: null,
    randomDelayEnabled: false,
    randomDelayMinSec: 30,
    randomDelayMaxSec: 180,
  }),
  interestedLead: () => ({
    deletedAt: null,
    deletedByEmail: null,
    waPhone: null,
    customerName: null,
    language: "en",
    callOutcome: null,
    status: "analysing",
    reason: null,
    interested: null,
    whatsappConsent: null,
    confidence: null,
    field: null,
    snippet: null,
    analysisError: null,
    analysedAt: null,
    consentLines: null,
    consentCallId: null,
    consentAt: null,
    consentSavedAt: null,
    consentSource: null,
    consentByEmail: null,
    templateId: null,
    sentVia: null,
    sendAttempts: 0,
    whatsappSendId: null,
    sentAt: null,
    result: null,
    resultAt: null,
    qualifiedAt: null,
    qualifiedBy: null,
    contactId: null,
    contactResult: null,
    contactNote: null,
    contactAt: null,
    wrongLeadAt: null,
    wrongLeadByEmail: null,
    // Call follow-ups, Phase C (0056)
    topic: null,
    locationHint: null,
    budgetHint: null,
    industryId: null,
    matchedBy: null,
    agentId: null,
    clientId: null,
    suggestedListingIds: null,
    copyId: null,
    listingId: null,
    // Follow-ups by industry (0063)
    industryConfirmed: null,
    industryConfidence: null,
    industryConfirmedByEmail: null,
    industryConfirmedAt: null,
    aiComment: null,
    transcriptComment: null,
    scheduledAt: null,
    scheduledByEmail: null,
    stage: null, // 0067
    addedByEmail: null, // 0067
  }),
  interestedLeadEmail: () => ({ defaultUsed: null, email: null, contactId: null, status: "new", reason: null, templateId: null, sentVia: null, attempts: 0, batchId: null, scheduledAt: null, scheduledByEmail: null, claimedAt: null, sentByEmail: null, sentAt: null, result: null, resultAt: null }),
  followUpEmailTemplate: () => ({ industryId: "", approvedAt: null, approvedByEmail: null, createdByEmail: null }),
  interestedLeadSend: () => ({ batchId: null, whatsappSendId: null, status: "queued", error: null, errorCode: null, sentAt: null, deliveredAt: null, readAt: null, repliedAt: null, optedOutAt: null, createdByEmail: null, copyId: null, listingId: null }),
  interestedLeadShadow: () => ({ code: null, waPhone: null, customerName: null, field: null, templateId: null, confidence: null }),
  interestedLeadEvent: () => ({ leadId: null, oldValue: null, newValue: null, detail: null, userId: null, userEmail: null }),
  // Phase 2a (0054)
  interestedLeadSuppression: () => ({ leadId: null, note: null, addedByEmail: null, addedAt: new Date() }),
  whatsAppContactTag: () => ({ kind: "interested", field: null, callDate: null, callLanguage: null, sourceCallId: null, leadId: null, createdByEmail: null, industryId: null }),
  // Call follow-ups (0055)
  followUpIndustry: () => ({ keywords: null, createdByEmail: null, autoSend: false, emailAutoSend: false }),
  // Full auto (0061)
  interestedLeadAuto: () => ({ defaultUsed: null, code: null, reason: null, waitUntil: null, sendNotBefore: null, attempts: 0, sendId: null, industryId: null, copyId: null, listingId: null, confidence: null, claimedAt: new Date(), finishedAt: null, feedback: null, feedbackByEmail: null, feedbackAt: null }),
  followUpClient: () => ({ agentIds: null }),
  followUpListing: () => ({ area: null, location: null, price: null, details: null, photoUrls: null, active: true }),
  followUpTemplateCopy: () => ({ industryId: null, clientId: null, listingId: null, headerType: null, approvalDetail: null, approvalCheckedAt: null, placeholderMap: null, createdByEmail: null }),
  aiAgent: () => ({ language: "en", name: "Agent" }),
  // Existing tables (read by the feature; only the WhatsApp send path — the fake createSendBatch — writes them).
  aiCallLog: () => ({ customerName: null, outcome: null, insights: null, transcript: null, providerCallId: null, voiceCallId: null, startedAt: null, endedAt: null, status: "COMPLETED" }),
  aiCallRun: () => ({ total: 1 }),
  aiCallRunFlow: () => ({}),
  // The email side (read; the Contact is created and the batch made by the deps a test replaces).
  contact: () => ({ firstName: null, lastName: null, phone: null, businessName: null, customFields: {}, status: "ACTIVE", gender: "unspecified" }),
  template: () => ({ kind: "LETTER", subject: "Hello", htmlBody: "<p>Hi {{first_name}}</p>", textBody: null, variables: [], links: null, meeting: null, imageUrl: null, videoUrl: null, images: null, videos: null }),
  emailLog: () => ({ status: "QUEUED", idempotencyKey: "", campaignId: null, triggerId: null, subject: null, sentAt: null, failedAt: null }),
  manualSendBatchItem: () => ({ status: "PENDING", error: null, sentAt: null, emailLogId: null }),
  // Read by the "Already received" check (earlierMessages.ts).
  manualSendBatch: () => ({ templateId: null, deletedTemplateName: null }),
  scheduledSendRun: () => ({ batchId: null }),
  campaign: () => ({ scheduleType: "ONCE" }),
  trigger: () => ({}),
  aiCallCustomer: () => ({ doNotCall: false, stage: "NOT_CALLED", language: "en", needsReview: false, deletedAt: null }),
  // Read (and, with INTERESTED_LEADS_STOP_AUTO_OPTOUT on, written) by doNotCall.ts: the call → customer link, the
  // customer's timeline, its follow-ups (cancelled like a person's "Mark Do not call").
  aiCallCustomerCall: () => ({}),
  aiCallCustomerEvent: () => ({ stage: null, detail: null, refId: null, actorEmail: null }),
  aiCallFollowup: () => ({ status: "PENDING_APPROVAL", error: null, sourceCallLogId: null }),
  whatsAppTemplate: () => ({ providerTemplateName: null, languageCode: "en", body: "Hi {{first_name}}", variables: ["first_name"], buttonLabels: [] }),
  whatsAppContact: () => ({ firstName: null, lastName: null, businessName: null, status: "ACTIVE" }),
  whatsAppInboundMessage: () => ({ body: null, replyPayload: null, messageType: "text" }),
  whatsAppSendBatch: () => ({ status: "RUNNING", nextItemAt: null }),
  whatsAppSend: () => ({ batchId: null, whatsappContactId: null, templateId: null, name: null, businessName: null, body: "", status: "QUEUED", error: null, errorCode: null, sentAt: null, deliveredAt: null, readAt: null, failedAt: null }),
};
const OWN = new Set([
  "interestedLeadSettings",
  "interestedLead",
  "interestedLeadSend",
  "interestedLeadShadow",
  "interestedLeadEvent",
  "interestedLeadSuppression",
  "whatsAppContactTag",
  "followUpIndustry",
  "followUpClient",
  "followUpListing",
  "followUpTemplateCopy",
  "interestedLeadAuto",
  "interestedLeadEmail",
  "followUpEmailTemplate",
]);
const UNIQUE: Record<string, string[]> = {
  interestedLead: ["callLogId"],
  interestedLeadShadow: ["leadId"],
  interestedLeadAuto: ["leadId"],
  interestedLeadEmail: ["leadId"],
  followUpEmailTemplate: ["industryId", "language"],
  contact: ["email"],
  interestedLeadSuppression: ["phone"],
  whatsAppContactTag: ["contactId", "label"],
  whatsAppContact: ["phone"],
  followUpIndustry: ["name"],
  followUpClient: ["industryId", "name"],
};
const HAS_UPDATED_AT = new Set([
  "interestedLeadSettings",
  "interestedLead",
  "interestedLeadSend",
  "whatsAppSend",
  "whatsAppSendBatch",
  "aiCallLog",
  "aiCallCustomer",
  "aiCallFollowup",
  "whatsAppContactTag",
  "whatsAppContact",
  "followUpIndustry",
  "followUpClient",
  "followUpListing",
  "followUpTemplateCopy",
  "interestedLeadEmail",
  "followUpEmailTemplate",
  "template",
]);

export const fake = {
  tables: Object.fromEntries(Object.keys(DEFAULTS).map((k) => [k, [] as Row[]])) as Record<string, Row[]>,
  missing: false,
  writes: [] as string[],
  reset() {
    for (const k of Object.keys(this.tables)) this.tables[k] = [];
    this.missing = false;
    this.writes = [];
  },
  /** Insert a row directly (as another feature would have), not recorded as a write. */
  seed(model: string, r: Row) {
    const now = new Date();
    const row = { id: cuid(), ...DEFAULTS[model](), createdAt: now, ...(HAS_UPDATED_AT.has(model) ? { updatedAt: now } : {}), ...r };
    this.tables[model].push(row);
    return row;
  },
  /** Writes to tables other than the feature's own (minus the given models). */
  foreignWrites(except: string[] = []) {
    return this.writes.filter((w) => !OWN.has(w.split(".")[0]) && !except.includes(w.split(".")[0]));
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
  if ("startsWith" in c && !(typeof value === "string" && value.startsWith(String(c.startsWith)))) return false;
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

const p2002 = (m: string) => Object.assign(new Error(`Unique constraint failed on ${m}`), { code: "P2002" });
const p2025 = () => Object.assign(new Error("Record to update not found."), { code: "P2025" });
const p2021 = () => Object.assign(new Error("The table `interested_leads_settings` does not exist in the current database."), { code: "P2021" });

function checkUnique(model: string, row: Row, except?: Row) {
  const keys = UNIQUE[model] ?? [];
  if (fake.tables[model].some((o) => o !== except && (o.id === row.id || (keys.length > 0 && keys.every((k) => same(o[k], row[k])))))) throw p2002(model);
}

const pick = (row: Row, select?: Row) => (select ? Object.fromEntries(Object.keys(select).filter((k) => select[k]).map((k) => [k, row[k]])) : row);

function apply(model: string, row: Row, data: Row) {
  for (const [k, v] of Object.entries(data)) {
    if (v === undefined) continue;
    if (v && typeof v === "object" && !(v instanceof Date) && !Array.isArray(v) && "increment" in v) row[k] = (row[k] ?? 0) + v.increment;
    else row[k] = v;
  }
  if (HAS_UPDATED_AT.has(model)) row.updatedAt = new Date();
}

function model(name: string) {
  const table = () => fake.tables[name];
  const guard =
    <A extends unknown[], R>(fn: (...a: A) => R, op: string | null = null) =>
    async (...a: A): Promise<Awaited<R>> => {
      if (fake.missing && OWN.has(name)) throw p2021();
      if (op) fake.writes.push(`${name}.${op}`);
      return await fn(...a);
    };
  return {
    findUnique: guard(({ where, select }: Row) => {
      const r = table().find((x) => matches(x, where));
      return r ? pick(clone(r), select) : null;
    }),
    findFirst: guard(({ where, orderBy, select }: Row = {}) => {
      const r = order(table().filter((x) => matches(x, where)), orderBy)[0];
      return r ? pick(clone(r), select) : null;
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
    }, "create"),
    update: guard(({ where, data }: Row) => {
      const r = table().find((x) => matches(x, where));
      if (!r) throw p2025();
      const next = { ...r };
      apply(name, next, data);
      checkUnique(name, next, r);
      Object.assign(r, next);
      return clone(r);
    }, "update"),
    updateMany: guard(({ where, data }: Row) => {
      const rows = table().filter((x) => matches(x, where));
      for (const r of rows) apply(name, r, data);
      return { count: rows.length };
    }, "updateMany"),
    delete: guard(({ where }: Row) => {
      const r = table().find((x) => matches(x, where));
      if (!r) throw p2025();
      fake.tables[name] = table().filter((x) => x !== r);
      return clone(r);
    }, "delete"),
    deleteMany: guard(({ where }: Row = {}) => {
      const before = table().length;
      fake.tables[name] = table().filter((x) => !matches(x, where));
      return { count: before - table().length };
    }, "deleteMany"),
  };
}

export const db = Object.fromEntries(Object.keys(DEFAULTS).map((k) => [k, model(k)])) as Record<string, ReturnType<typeof model>>;

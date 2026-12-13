import { beforeEach, describe, expect, it, vi } from "vitest";
import { parseTemplateLocation, sendWhatsAppBulkInput, templateLocationInput } from "@dispatch/shared";

// LOCATION header templates (migration 0060): the location rules, which location a
// send uses (the batch's own, else the template's default), and the drip worker
// sending it as Meta's location header parameter — or failing the message without
// calling Meta when there is none. Templates without a location header send as
// before. In-memory Prisma; Meta mocked.

type Row = Record<string, any>;
const t = vi.hoisted(() => ({ batches: [] as Row[], sends: [] as Row[], sendCalls: [] as Row[] }));

const match = (row: Row, where: Row = {}) => Object.entries(where).every(([k, v]) => row[k] === v);
const table = (rows: () => Row[]) => ({
  findUnique: async ({ where }: Row) => rows().find((r) => r.id === where.id) ?? null,
  findFirst: async ({ where }: Row) => rows().find((r) => match(r, where)) ?? null,
  findMany: async ({ where }: Row) => rows().filter((r) => match(r, where)),
  count: async ({ where }: Row) => rows().filter((r) => match(r, where)).length,
  update: async ({ where, data }: Row) => Object.assign(rows().find((r) => r.id === where.id)!, data),
  updateMany: async ({ where, data }: Row) => {
    const hit = rows().filter((r) => match(r, where));
    hit.forEach((r) => Object.assign(r, data));
    return { count: hit.length };
  },
  groupBy: async () => [],
});
vi.mock("../src/prisma.js", () => ({
  prisma: {
    whatsAppSendBatch: table(() => t.batches),
    whatsAppSend: table(() => t.sends),
    whatsAppSendMedia: { upsert: async () => ({}) },
  },
}));
vi.mock("../src/services/whatsapp.js", async (orig) => ({
  ...(await orig<object>()),
  sendTemplateMessage: vi.fn(async (input: Row) => {
    t.sendCalls.push(input);
    return { providerMessageId: `wamid.${t.sendCalls.length}` };
  }),
}));
const headerMedia = vi.hoisted(() => vi.fn(async (): Promise<unknown> => null));
vi.mock("../src/domain/whatsappTemplateHeader.js", () => ({ headerComponentForTemplate: headerMedia }));
vi.mock("../src/domain/whatsappTemplateVerify.js", () => ({ metaTemplateCategory: async () => "MARKETING" }));
vi.mock("../src/domain/whatsappCooldown.js", () => ({ marketingCooldownUntil: async () => null }));

const { locationHeaderForSend, resolveSendLocation, LOCATION_MISSING } = await import("../src/domain/whatsappTemplateLocation.js");
const { processWhatsAppBulkSend } = await import("../src/queue/whatsappBulkSend.js");
const { WhatsAppSendError } = await import("../src/services/whatsapp.js");

const OFFICE = { latitude: 13.0827, longitude: 80.2707, name: "Kagzso Office", address: "1 Anna Salai, Chennai" };
const BRANCH = { latitude: -33.8688, longitude: 151.2093, name: "Sydney Branch", address: "2 George St, Sydney" };
const metaHeader = (l: typeof OFFICE) => ({
  type: "header",
  parameters: [{ type: "location", location: { latitude: String(l.latitude), longitude: String(l.longitude), name: l.name, address: l.address } }],
});

describe("location rules", () => {
  it("accepts a valid location; numbers typed as text become numbers", () => {
    expect(templateLocationInput.parse({ ...OFFICE, latitude: " 13.0827 ", longitude: "80.2707" })).toEqual(OFFICE);
    expect(templateLocationInput.parse({ latitude: -90, longitude: 180, name: " A ", address: " B " })).toEqual({ latitude: -90, longitude: 180, name: "A", address: "B" });
  });

  it.each([
    [{ latitude: 90.0001 }, /latitude must be between -90 and 90/],
    [{ latitude: -91 }, /latitude must be between -90 and 90/],
    [{ longitude: 180.5 }, /longitude must be between -180 and 180/],
    [{ longitude: -181 }, /longitude must be between -180 and 180/],
    [{ latitude: "" }, /Enter the latitude/], // an empty box is "required", never 0
    [{ longitude: null }, /Enter the longitude/],
    [{ latitude: "north" }, /latitude must be a number/],
    [{ name: "   " }, /Enter the place name/],
    [{ address: "" }, /Enter the address/],
    [{ address: undefined }, /Enter the address/],
  ])("rejects %o", (over, msg) => {
    const r = templateLocationInput.safeParse({ ...OFFICE, ...over });
    expect(r.success).toBe(false);
    expect(JSON.stringify(r.error?.issues)).toMatch(msg);
  });

  it("parseTemplateLocation: a stored location when complete and valid, else null (never throws)", () => {
    expect(parseTemplateLocation(OFFICE)).toEqual(OFFICE);
    for (const bad of [null, undefined, "x", {}, { ...OFFICE, latitude: 200 }, { ...OFFICE, name: "" }]) expect(parseTemplateLocation(bad)).toBeNull();
  });

  it("the send body takes an optional location; without one it parses as before", () => {
    const base = { templateId: "tpl", contactIds: ["c1"], source: "whatsapp" };
    expect(sendWhatsAppBulkInput.parse(base)).toEqual({ ...base, purgeAfter: false });
    expect(sendWhatsAppBulkInput.parse({ ...base, headerLocation: OFFICE }).headerLocation).toEqual(OFFICE);
    expect(sendWhatsAppBulkInput.safeParse({ ...base, headerLocation: { ...OFFICE, longitude: 999 } }).success).toBe(false);
  });
});

describe("which location a send uses", () => {
  const loc = { headerType: "LOCATION", headerLocation: OFFICE };

  it("the batch's own location wins over the template's default", () => {
    expect(resolveSendLocation(loc, { headerLocation: BRANCH })).toEqual(BRANCH);
    expect(locationHeaderForSend(loc, { headerLocation: BRANCH })).toEqual(metaHeader(BRANCH));
  });

  it("no batch location: the template's default", () => {
    expect(locationHeaderForSend(loc, { headerLocation: null })).toEqual(metaHeader(OFFICE));
  });

  it("LOCATION template with no valid location: a permanent error, so Meta is never called", () => {
    for (const headerLocation of [null, { ...OFFICE, latitude: 100 }]) {
      let err: unknown;
      try {
        locationHeaderForSend({ headerType: "LOCATION", headerLocation }, { headerLocation: null });
      } catch (e) {
        err = e;
      }
      expect(err).toBeInstanceOf(WhatsAppSendError);
      expect((err as InstanceType<typeof WhatsAppSendError>).retryable).toBe(false);
      expect((err as Error).message).toBe(LOCATION_MISSING);
    }
  });

  it("any other template: no location header, even with a stale default stored", () => {
    for (const headerType of [null, "IMAGE", "TEXT"]) expect(locationHeaderForSend({ headerType, headerLocation: OFFICE }, { headerLocation: null })).toBeNull();
  });

  it("a row registered before 0060 (no header type) uses the location its batch was given", () => {
    expect(locationHeaderForSend({ headerType: null, headerLocation: null }, { headerLocation: BRANCH })).toEqual(metaHeader(BRANCH));
  });
});

describe("drip worker", () => {
  const template = (over: Row = {}) => ({ id: "tpl", name: "Visit us", providerTemplateName: "kagzso_visit_us", languageCode: "en", headerType: null, headerLocation: null, ...over });
  const run = async () => processWhatsAppBulkSend({ batchId: "b1" }).catch((e) => e);

  beforeEach(() => {
    for (const k of ["batches", "sends", "sendCalls"] as const) t[k].length = 0;
    headerMedia.mockClear();
    t.sends.push({ id: "s1", batchId: "b1", phone: "919876500001", status: "QUEUED", contentVariables: { "1": "Ada" }, createdAt: new Date() });
  });
  const batch = (tpl: Row, headerLocation: unknown = null) =>
    t.batches.push({ id: "b1", status: "RUNNING", minDelaySec: 1, maxDelaySec: 1, purgeAfter: false, headerLocation, template: tpl });

  it("LOCATION template: sends the template's default location as the header, then the body", async () => {
    batch(template({ headerType: "LOCATION", headerLocation: OFFICE }));
    await run();
    expect(t.sendCalls).toHaveLength(1);
    expect(t.sendCalls[0]!.components).toEqual([metaHeader(OFFICE), { type: "body", parameters: [{ type: "text", text: "Ada" }] }]);
    expect(t.sends[0]).toMatchObject({ status: "SENT" });
    expect(headerMedia).not.toHaveBeenCalled(); // no media lookup for a location header
  });

  it("the batch's location (send form) overrides the default", async () => {
    batch(template({ headerType: "LOCATION", headerLocation: OFFICE }), BRANCH);
    await run();
    expect(t.sendCalls[0]!.components[0]).toEqual(metaHeader(BRANCH));
  });

  it("LOCATION template with no location: the message FAILS with a clear reason and Meta is not called", async () => {
    batch(template({ headerType: "LOCATION" }));
    await run();
    expect(t.sendCalls).toHaveLength(0);
    expect(t.sends[0]).toMatchObject({ status: "FAILED", error: LOCATION_MISSING });
  });

  it("a template without a location header sends exactly as before (body only)", async () => {
    batch(template());
    await run();
    expect(t.sendCalls[0]!.components).toEqual([{ type: "body", parameters: [{ type: "text", text: "Ada" }] }]);
    expect(headerMedia).toHaveBeenCalledTimes(1);
  });
});

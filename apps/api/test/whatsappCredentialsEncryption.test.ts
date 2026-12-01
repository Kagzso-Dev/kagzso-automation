import { beforeEach, describe, expect, it, vi } from "vitest";

// WhatsApp credentials saved in Settings: ENCRYPT_WHATSAPP_CREDENTIALS off (default) stores them exactly as before;
// on encrypts the secrets at rest. Reading understands both, and an undecryptable value falls back to .env.

const h = vi.hoisted(() => {
  Object.assign(process.env, {
    WHATSAPP_PROVIDER: "meta",
    META_WHATSAPP_ACCESS_TOKEN: "env-token",
    META_WHATSAPP_PHONE_NUMBER_ID: "111",
    META_WHATSAPP_APP_SECRET: "env-app-secret",
    META_WHATSAPP_WEBHOOK_VERIFY_TOKEN: "env-verify",
    ENCRYPT_WHATSAPP_CREDENTIALS: "",
    SETTINGS_ENCRYPTION_KEY: "test-settings-key",
  });
  return { rows: new Map<string, unknown>() };
});

vi.mock("../src/prisma.js", () => ({
  prisma: {
    setting: {
      findUnique: async ({ where }: { where: { key: string } }) =>
        h.rows.has(where.key) ? { key: where.key, value: h.rows.get(where.key) } : null,
      upsert: async ({ where, create, update }: { where: { key: string }; create: { value: unknown }; update: { value: unknown } }) => {
        h.rows.set(where.key, JSON.parse(JSON.stringify(h.rows.has(where.key) ? update.value : create.value)));
        return {};
      },
    },
  },
}));

const { getWhatsAppCredentials, getWhatsAppCredentialsView, setWhatsAppCredentials } = await import(
  "../src/domain/whatsappCredentials.js"
);
const { whatsappConfig } = await import("../src/config/whatsapp.js");

const stored = () => h.rows.get("whatsappMetaCredentials") as Record<string, string>;

beforeEach(() => {
  h.rows.clear();
  process.env.ENCRYPT_WHATSAPP_CREDENTIALS = "";
  process.env.SETTINGS_ENCRYPTION_KEY = "test-settings-key";
});

describe("WhatsApp credentials at rest", () => {
  it("switch off (default): stored as plain text, exactly as before", async () => {
    await setWhatsAppCredentials({ accessToken: "db-token", appSecret: "db-secret" });
    expect(stored()).toMatchObject({ accessToken: "db-token", appSecret: "db-secret" });
    const c = await getWhatsAppCredentials();
    expect(c.accessToken).toBe("db-token");
    expect(c.source).toBe("database");
  });

  it("nothing saved: .env values are used", async () => {
    const c = await getWhatsAppCredentials();
    expect(c.accessToken).toBe(whatsappConfig.accessToken);
    expect(c.source).toBe("environment");
    expect((await getWhatsAppCredentialsView()).unreadableFields).toEqual([]);
  });

  it("switch on: secrets are stored encrypted, ids stay plain, and sends read the real value", async () => {
    process.env.ENCRYPT_WHATSAPP_CREDENTIALS = "true";
    await setWhatsAppCredentials({ accessToken: "db-token", phoneNumberId: "222", webhookVerifyToken: "db-verify" });
    const raw = stored();
    expect(raw.accessToken).toMatch(/^v1:/);
    expect(raw.webhookVerifyToken).toMatch(/^v1:/);
    expect(JSON.stringify(raw)).not.toContain("db-token");
    expect(raw.phoneNumberId).toBe("222");
    const c = await getWhatsAppCredentials();
    expect(c).toMatchObject({ accessToken: "db-token", phoneNumberId: "222", webhookVerifyToken: "db-verify" });
  });

  it("switch on: a plain value saved earlier is encrypted on the next save, and keeps working before that", async () => {
    await setWhatsAppCredentials({ appSecret: "old-plain-secret" });
    process.env.ENCRYPT_WHATSAPP_CREDENTIALS = "true";
    expect((await getWhatsAppCredentials()).appSecret).toBe("old-plain-secret");
    await setWhatsAppCredentials({ wabaId: "333" });
    expect(stored().appSecret).toMatch(/^v1:/);
    expect((await getWhatsAppCredentials()).appSecret).toBe("old-plain-secret");
  });

  it("encrypted values still read after the switch is turned off again (safe rollback)", async () => {
    process.env.ENCRYPT_WHATSAPP_CREDENTIALS = "true";
    await setWhatsAppCredentials({ accessToken: "db-token" });
    process.env.ENCRYPT_WHATSAPP_CREDENTIALS = "";
    expect((await getWhatsAppCredentials()).accessToken).toBe("db-token");
  });

  it("encryption key changed: that field falls back to .env and the view reports it", async () => {
    process.env.ENCRYPT_WHATSAPP_CREDENTIALS = "true";
    await setWhatsAppCredentials({ accessToken: "db-token", phoneNumberId: "222" });
    process.env.SETTINGS_ENCRYPTION_KEY = "a-different-key";
    const c = await getWhatsAppCredentials();
    expect(c.accessToken).toBe(whatsappConfig.accessToken);
    expect(c.phoneNumberId).toBe("222");
    const view = await getWhatsAppCredentialsView();
    expect(view.unreadableFields).toEqual(["accessToken"]);
    expect(JSON.stringify(view)).not.toContain("db-token");
  });

  it("clearing a field with an empty string still falls back to .env", async () => {
    process.env.ENCRYPT_WHATSAPP_CREDENTIALS = "true";
    await setWhatsAppCredentials({ accessToken: "db-token" });
    await setWhatsAppCredentials({ accessToken: "" });
    expect(stored().accessToken).toBeUndefined();
    expect((await getWhatsAppCredentials()).accessToken).toBe(whatsappConfig.accessToken);
  });
});

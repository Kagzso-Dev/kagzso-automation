// DB-backed override for the Meta WhatsApp Cloud API credentials that
// config/whatsapp.ts seeds from the environment. Lets an admin set/change the
// access token, phone number id, WABA id, app secret and webhook verify token
// from the Settings page instead of editing .env and restarting the API.
//
// Isolated from email: this reuses the generic Setting key-value store
// (domain/settings.ts) under its own key, the same way bulk-send pacing does —
// nothing email-related reads or writes this key, and nothing here touches
// EMAIL_*/SMTP_* settings.
//
// Encryption at rest (ENCRYPT_WHATSAPP_CREDENTIALS, off by default): when on, the access token, app secret and
// webhook verify token are stored encrypted (domain/secretBox.ts, the SMTP password's key) the next time the
// form is saved. Reading always understands both forms, so plain values saved before keep working, and a value
// that can no longer be decrypted (the key changed) falls back to .env for that field. Off = stored as before.

import { getSetting, setSetting } from "./settings.js";
import { whatsappConfig } from "../config/whatsapp.js";
import { settingsEncryptionSecret } from "../config/smtpSettings.js";
import { openSecret, sealSecret } from "./secretBox.js";
import { logger } from "../logger.js";

const KEY = "whatsappMetaCredentials";

interface StoredWhatsAppCredentials {
  accessToken?: string;
  phoneNumberId?: string;
  wabaId?: string;
  appSecret?: string;
  webhookVerifyToken?: string;
}

const FIELDS = ["accessToken", "phoneNumberId", "wabaId", "appSecret", "webhookVerifyToken"] as const;
type Field = (typeof FIELDS)[number];
const SECRET_FIELDS: readonly Field[] = ["accessToken", "appSecret", "webhookVerifyToken"];

/** True only when ENCRYPT_WHATSAPP_CREDENTIALS says on. Read at call time. */
export function isWhatsAppCredentialEncryptionOn(): boolean {
  return ["true", "1", "yes", "on"].includes((process.env.ENCRYPT_WHATSAPP_CREDENTIALS ?? "").trim().toLowerCase());
}

const purpose = (f: Field) => `whatsapp:${f}`;

/** A value written by sealSecret ("v1:<iv>:<tag>:<ciphertext>"). Meta ids and tokens never contain ":". */
function isSealed(v: string): boolean {
  return v.startsWith("v1:") && v.split(":").length === 4;
}

const warnedUnreadable = new Set<string>();

/** The saved overrides as plain text; a sealed value that can't be decrypted is left out (and reported). */
async function readStored(): Promise<{ values: StoredWhatsAppCredentials; unreadable: Field[] }> {
  const raw = (await getSetting<StoredWhatsAppCredentials | null>(KEY, null)) ?? {};
  const values: StoredWhatsAppCredentials = {};
  const unreadable: Field[] = [];
  for (const f of FIELDS) {
    const v = clean(raw[f]);
    if (!v) continue;
    if (SECRET_FIELDS.includes(f) && isSealed(v)) {
      const opened = openSecret(v, settingsEncryptionSecret(), purpose(f));
      if (opened === null) {
        unreadable.push(f);
        if (!warnedUnreadable.has(v)) {
          warnedUnreadable.add(v);
          logger.warn({ field: f }, "WhatsApp credential saved in Settings can't be decrypted (encryption key changed?) — using .env");
        }
        continue;
      }
      values[f] = opened;
    } else {
      values[f] = v;
    }
  }
  return { values, unreadable };
}

function seal(f: Field, v: string): string {
  if (!SECRET_FIELDS.includes(f) || isSealed(v)) return v;
  try {
    return sealSecret(v, settingsEncryptionSecret(), purpose(f));
  } catch (err) {
    logger.warn({ field: f, err: (err as Error).message }, "WhatsApp credential not encrypted (no encryption key) — stored as before");
    return v;
  }
}

export interface WhatsAppCredentials extends StoredWhatsAppCredentials {
  provider: string;
  graphApiBaseUrl: string;
  graphApiVersion: string;
  /** Whether any field above came from the Settings-page override rather than .env. */
  source: "database" | "environment";
}

/** Safe-to-return view: never includes the access token, app secret or verify token. */
export interface WhatsAppCredentialsView {
  provider: string;
  graphApiVersion: string;
  phoneNumberId: string | null;
  wabaId: string | null;
  hasAccessToken: boolean;
  hasAppSecret: boolean;
  hasWebhookVerifyToken: boolean;
  /** Outbound sending works. */
  configured: boolean;
  /** Inbound webhook can be verified and its signatures checked. */
  webhookConfigured: boolean;
  source: "database" | "environment";
  /** Saved secrets that can't be decrypted any more (encryption key changed): .env is used for these. */
  unreadableFields: string[];
}

function clean(v: string | undefined | null): string | undefined {
  const t = (v ?? "").trim();
  return t.length > 0 ? t : undefined;
}

/** Current effective credentials: a saved override wins over .env, field by field. */
export async function getWhatsAppCredentials(): Promise<WhatsAppCredentials> {
  return (await resolveCredentials()).creds;
}

async function resolveCredentials(): Promise<{ creds: WhatsAppCredentials; unreadable: Field[] }> {
  const { values: stored, unreadable } = await readStored();
  const out: WhatsAppCredentials = {
    provider: whatsappConfig.provider,
    graphApiBaseUrl: whatsappConfig.graphApiBaseUrl,
    graphApiVersion: whatsappConfig.graphApiVersion,
    source: "environment",
  };
  for (const f of FIELDS) {
    const override = clean(stored[f]);
    if (override) out.source = "database";
    out[f] = override ?? whatsappConfig[f];
  }
  return { creds: out, unreadable };
}

export function isSendConfigured(c: WhatsAppCredentials): boolean {
  return Boolean(c.provider === "meta" && c.accessToken && c.phoneNumberId);
}

export async function getWhatsAppCredentialsView(): Promise<WhatsAppCredentialsView> {
  const { creds, unreadable } = await resolveCredentials();
  return {
    provider: creds.provider,
    graphApiVersion: creds.graphApiVersion,
    phoneNumberId: creds.phoneNumberId ?? null,
    wabaId: creds.wabaId ?? null,
    hasAccessToken: Boolean(creds.accessToken),
    hasAppSecret: Boolean(creds.appSecret),
    hasWebhookVerifyToken: Boolean(creds.webhookVerifyToken),
    configured: isSendConfigured(creds),
    webhookConfigured: Boolean(creds.appSecret && creds.webhookVerifyToken),
    source: creds.source,
    unreadableFields: unreadable,
  };
}

export type WhatsAppCredentialsInput = StoredWhatsAppCredentials;

/**
 * Save admin-entered credentials into the Setting table. A field sent as an
 * empty string clears that override so it falls back to .env again; a field
 * left out of the input entirely is left untouched. With ENCRYPT_WHATSAPP_CREDENTIALS on, every secret field
 * (including one saved earlier as plain text) is stored encrypted.
 */
export async function setWhatsAppCredentials(
  input: WhatsAppCredentialsInput,
): Promise<WhatsAppCredentialsView> {
  const existing = (await getSetting<StoredWhatsAppCredentials | null>(KEY, null)) ?? {};
  const next: StoredWhatsAppCredentials = { ...existing };
  for (const f of FIELDS) {
    if (input[f] !== undefined) next[f] = clean(input[f]);
  }
  if (isWhatsAppCredentialEncryptionOn()) {
    for (const f of SECRET_FIELDS) {
      const v = clean(next[f]);
      if (v) next[f] = seal(f, v);
    }
  }
  await setSetting(KEY, next);
  return getWhatsAppCredentialsView();
}

/** "Reset to environment values" — removes every saved override. */
export async function clearWhatsAppCredentials(): Promise<WhatsAppCredentialsView> {
  await setSetting(KEY, {});
  return getWhatsAppCredentialsView();
}

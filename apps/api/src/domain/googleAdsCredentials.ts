// Settings → Google Ads credentials: the Google Ads developer token, OAuth client, refresh token and account ids,
// editable by admins instead of .env. On only when ENABLE_GOOGLE_ADS and ENABLE_AUTOMATION_CREDENTIAL_SETTINGS are both
// on; otherwise nothing here reads the database and every value comes from .env.
//
// The same mechanism as Settings → Automation credentials (domain/automationCredentials.ts, unchanged), under its own
// key: saved field by field as an override on top of .env; secrets sealed with the SMTP password's key
// (domain/secretBox.ts) and never returned — only "saved / from .env / not set". Ids are returned so the admin can
// see them. Kept in memory for a few seconds; refreshGoogleAdsCredentials() runs before every Google Ads request.

import { z } from "zod";
import {
  GOOGLE_ADS_SECRET_VARS,
  GOOGLE_ADS_VARS,
  isGoogleAdsCredentialSettingsEnabled,
  setGoogleAdsCredentialOverrides,
  type GoogleAdsVar,
} from "../config/googleAds.js";
import { settingsEncryptionSecret } from "../config/smtpSettings.js";
import { logger } from "../logger.js";
import { openSecret, sealSecret } from "./secretBox.js";
import { getSetting, setSetting } from "./settings.js";

export const GOOGLE_ADS_CREDENTIALS_KEY = "googleAdsCredentials";
const CACHE_MS = 10_000;

const isSecret = (v: GoogleAdsVar) => GOOGLE_ADS_SECRET_VARS.includes(v);
const purpose = (v: GoogleAdsVar) => `google-ads:${v}`;

interface Stored {
  values: Partial<Record<GoogleAdsVar, string>>;
  updatedBy?: string;
  updatedAt?: string;
}

function clean(v: unknown): string | undefined {
  const t = typeof v === "string" ? v.trim() : "";
  return t.length > 0 ? t : undefined;
}

function normalize(raw: unknown): Stored {
  const r = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const rawValues = (r.values && typeof r.values === "object" ? r.values : {}) as Record<string, unknown>;
  const values: Stored["values"] = {};
  for (const v of GOOGLE_ADS_VARS) {
    const c = clean(rawValues[v]);
    if (c) values[v] = c;
  }
  return { values, updatedBy: clean(r.updatedBy), updatedAt: clean(r.updatedAt) };
}

const warned = new Set<string>();

function open(stored: Stored): { plain: Partial<Record<GoogleAdsVar, string>>; unreadable: GoogleAdsVar[] } {
  const plain: Partial<Record<GoogleAdsVar, string>> = {};
  const unreadable: GoogleAdsVar[] = [];
  for (const v of GOOGLE_ADS_VARS) {
    const s = stored.values[v];
    if (!s) continue;
    if (!isSecret(v)) {
      plain[v] = s;
      continue;
    }
    const opened = openSecret(s, settingsEncryptionSecret(), purpose(v));
    if (opened === null) {
      unreadable.push(v);
      if (!warned.has(s)) {
        warned.add(s);
        logger.warn({ field: v }, "Google Ads secret saved in Settings can't be decrypted (encryption key changed?) — using .env");
      }
    } else {
      plain[v] = opened;
    }
  }
  return { plain, unreadable };
}

let cache: { at: number; stored: Stored } | null = null;

async function readStored(fresh = false): Promise<Stored> {
  if (!fresh && cache && Date.now() - cache.at < CACHE_MS) return cache.stored;
  const stored = normalize(await getSetting<unknown>(GOOGLE_ADS_CREDENTIALS_KEY, null));
  cache = { at: Date.now(), stored };
  return stored;
}

/** Drop this process's cached copy (after a save, and in tests). */
export function forgetCachedGoogleAdsCredentials(): void {
  cache = null;
}

/** Load the saved values into config/googleAds.ts. Switch off: clears them. Never fails the request. */
export async function refreshGoogleAdsCredentials(fresh = false): Promise<void> {
  if (!isGoogleAdsCredentialSettingsEnabled()) {
    setGoogleAdsCredentialOverrides({});
    return;
  }
  try {
    setGoogleAdsCredentialOverrides(open(await readStored(fresh)).plain);
  } catch (err) {
    logger.warn({ err: (err as Error).message }, "Google Ads credentials: saved values could not be read — using what was loaded before / .env");
  }
}

export interface GoogleAdsCredentialField {
  name: GoogleAdsVar;
  secret: boolean;
  source: "database" | "environment" | null;
  /** Ids only; secrets are never returned. */
  value: string | null;
  unreadable: boolean;
}

export interface GoogleAdsCredentialsView {
  fields: GoogleAdsCredentialField[];
  source: "database" | "environment";
  updatedBy: string | null;
  updatedAt: string | null;
}

export async function getGoogleAdsCredentialsView(): Promise<GoogleAdsCredentialsView> {
  const stored = await readStored(true);
  const { plain, unreadable } = open(stored);
  setGoogleAdsCredentialOverrides(plain);
  const fields = GOOGLE_ADS_VARS.map((name): GoogleAdsCredentialField => {
    const saved = plain[name];
    const fromEnv = clean(process.env[name]);
    return {
      name,
      secret: isSecret(name),
      source: saved ? "database" : fromEnv ? "environment" : null,
      value: isSecret(name) ? null : (saved ?? fromEnv ?? null),
      unreadable: unreadable.includes(name),
    };
  });
  return { fields, source: Object.keys(stored.values).length > 0 ? "database" : "environment", updatedBy: stored.updatedBy ?? null, updatedAt: stored.updatedAt ?? null };
}

const SECRET = z.string().trim().max(4096).regex(/^\S*$/, "A secret can't contain spaces");
const CUSTOMER = z
  .string()
  .trim()
  .max(20)
  .refine((v) => v === "" || /^\d{3}-?\d{3}-?\d{4}$/.test(v), "Use the 10-digit customer ID, e.g. 123-456-7890");

/** "" clears a field (back to .env); a field left out is untouched. */
export const googleAdsCredentialsInput = z
  .object({
    GOOGLE_ADS_DEVELOPER_TOKEN: SECRET,
    GOOGLE_ADS_CLIENT_ID: z.string().trim().max(300).regex(/^\S*$/, "The client ID can't contain spaces"),
    GOOGLE_ADS_CLIENT_SECRET: SECRET,
    GOOGLE_ADS_REFRESH_TOKEN: SECRET,
    GOOGLE_ADS_CUSTOMER_ID: CUSTOMER,
    GOOGLE_ADS_LOGIN_CUSTOMER_ID: CUSTOMER,
  })
  .partial()
  .strict();
export type GoogleAdsCredentialsInput = z.infer<typeof googleAdsCredentialsInput>;

export async function setGoogleAdsCredentials(input: GoogleAdsCredentialsInput, actorEmail: string): Promise<GoogleAdsCredentialsView> {
  const current = await readStored(true);
  const values = { ...current.values };
  for (const name of GOOGLE_ADS_VARS) {
    const raw = input[name];
    if (raw === undefined) continue;
    const v = clean(raw);
    if (!v) delete values[name];
    else values[name] = isSecret(name) ? sealSecret(v, settingsEncryptionSecret(), purpose(name)) : v;
  }
  await setSetting(GOOGLE_ADS_CREDENTIALS_KEY, { values, updatedBy: actorEmail, updatedAt: new Date().toISOString() });
  logger.info({ by: actorEmail, fields: Object.keys(input) }, "Google Ads credentials saved");
  forgetCachedGoogleAdsCredentials();
  return getGoogleAdsCredentialsView();
}

export async function clearGoogleAdsCredentials(actorEmail: string): Promise<GoogleAdsCredentialsView> {
  await setSetting(GOOGLE_ADS_CREDENTIALS_KEY, { values: {}, updatedBy: actorEmail, updatedAt: new Date().toISOString() });
  logger.info({ by: actorEmail }, "Google Ads credentials reset to .env");
  forgetCachedGoogleAdsCredentials();
  return getGoogleAdsCredentialsView();
}

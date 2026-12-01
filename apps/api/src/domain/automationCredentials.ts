// Settings → Automation credentials: the LinkedIn / Meta Ads / Instagram tokens and account ids, editable by admins
// instead of .env. Off unless ENABLE_AUTOMATION_CREDENTIAL_SETTINGS=true (config/automation.ts); off, nothing here
// reads the database and every value comes from .env exactly as before.
//
// Saved in the generic Setting table under its own key, field by field, as an override on top of .env: a field
// saved here wins, anything not saved falls back to .env. Tokens are stored encrypted (domain/secretBox.ts, the
// SMTP password's key) and never leave the server; only "saved / from .env / not set" is returned. Account ids are
// not secret and are returned so the admin can see them. A token that can no longer be decrypted (the encryption
// key changed) falls back to .env and is reported.
//
// The values are kept in memory for a few seconds (like the SMTP settings) so a change reaches the API without a
// restart. refreshAutomationCredentials() runs before every /api/automation request.

import { z } from "zod";
import {
  AUTOMATION_CREDENTIAL_VARS,
  isAutomationCredentialSettingsEnabled,
  setAutomationCredentialOverrides,
  type AutomationCredentialVar,
} from "../config/automation.js";
import { settingsEncryptionSecret } from "../config/smtpSettings.js";
import { logger } from "../logger.js";
import { openSecret, sealSecret } from "./secretBox.js";
import { getSetting, setSetting } from "./settings.js";

export const AUTOMATION_CREDENTIALS_KEY = "automationCredentials";
const CACHE_MS = 10_000;

const TOKEN_VARS: readonly AutomationCredentialVar[] = [
  "LINKEDIN_ACCESS_TOKEN",
  "META_ADS_ACCESS_TOKEN",
  "INSTAGRAM_MESSAGING_ACCESS_TOKEN",
];
const isToken = (v: AutomationCredentialVar) => TOKEN_VARS.includes(v);
const purpose = (v: AutomationCredentialVar) => `automation:${v}`;

interface Stored {
  /** Tokens sealed, ids plain. */
  values: Partial<Record<AutomationCredentialVar, string>>;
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
  for (const v of AUTOMATION_CREDENTIAL_VARS) {
    const c = clean(rawValues[v]);
    if (c) values[v] = c;
  }
  return { values, updatedBy: clean(r.updatedBy), updatedAt: clean(r.updatedAt) };
}

const warned = new Set<string>();

/** Saved values as plain text; a token that can't be decrypted is left out and listed. */
function open(stored: Stored): { plain: Partial<Record<AutomationCredentialVar, string>>; unreadable: AutomationCredentialVar[] } {
  const plain: Partial<Record<AutomationCredentialVar, string>> = {};
  const unreadable: AutomationCredentialVar[] = [];
  for (const v of AUTOMATION_CREDENTIAL_VARS) {
    const s = stored.values[v];
    if (!s) continue;
    if (!isToken(v)) {
      plain[v] = s;
      continue;
    }
    const opened = openSecret(s, settingsEncryptionSecret(), purpose(v));
    if (opened === null) {
      unreadable.push(v);
      if (!warned.has(s)) {
        warned.add(s);
        logger.warn({ field: v }, "automation token saved in Settings can't be decrypted (encryption key changed?) — using .env");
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
  const stored = normalize(await getSetting<unknown>(AUTOMATION_CREDENTIALS_KEY, null));
  cache = { at: Date.now(), stored };
  return stored;
}

/** Drop this process's cached copy (after a save, and in tests). */
export function forgetCachedAutomationCredentials(): void {
  cache = null;
}

/**
 * Load the saved values into config/automation.ts. Switch off: clears them, no database read. A failed read keeps
 * the values already loaded (or none, so .env is used) — it never fails the request.
 */
export async function refreshAutomationCredentials(fresh = false): Promise<void> {
  if (!isAutomationCredentialSettingsEnabled()) {
    setAutomationCredentialOverrides({});
    return;
  }
  try {
    setAutomationCredentialOverrides(open(await readStored(fresh)).plain);
  } catch (err) {
    logger.warn({ err: (err as Error).message }, "automation credentials: saved values could not be read — using what was loaded before / .env");
  }
}

export interface AutomationCredentialField {
  name: AutomationCredentialVar;
  secret: boolean;
  /** Where the value in use comes from. */
  source: "database" | "environment" | null;
  /** Account ids only; tokens are never returned. */
  value: string | null;
  /** Saved here but can't be decrypted any more — .env is used for it. */
  unreadable: boolean;
}

export interface AutomationCredentialsView {
  fields: AutomationCredentialField[];
  source: "database" | "environment";
  updatedBy: string | null;
  updatedAt: string | null;
}

export async function getAutomationCredentialsView(): Promise<AutomationCredentialsView> {
  const stored = await readStored(true);
  const { plain, unreadable } = open(stored);
  setAutomationCredentialOverrides(plain);
  const fields = AUTOMATION_CREDENTIAL_VARS.map((name): AutomationCredentialField => {
    const saved = plain[name];
    const fromEnv = clean(process.env[name]);
    const value = saved ?? fromEnv;
    return {
      name,
      secret: isToken(name),
      source: saved ? "database" : fromEnv ? "environment" : null,
      value: isToken(name) ? null : value ?? null,
      unreadable: unreadable.includes(name),
    };
  });
  return {
    fields,
    source: Object.keys(stored.values).length > 0 ? "database" : "environment",
    updatedBy: stored.updatedBy ?? null,
    updatedAt: stored.updatedAt ?? null,
  };
}

const TOKEN = z.string().trim().max(4096).regex(/^\S*$/, "A token can't contain spaces");
const ID = (re: RegExp, example: string) =>
  z.string().trim().max(200).refine((v) => v === "" || re.test(v), `Use digits only, e.g. ${example}`);

/** "" clears a field (back to .env); a field left out is untouched. */
export const automationCredentialsInput = z
  .object({
    LINKEDIN_ACCESS_TOKEN: TOKEN,
    LINKEDIN_AD_ACCOUNT_ID: ID(/^(urn:li:sponsoredAccount:)?\d{1,30}$/, "512345678"),
    META_ADS_ACCESS_TOKEN: TOKEN,
    META_AD_ACCOUNT_ID: ID(/^(act_)?\d{1,30}$/, "act_1234567890"),
    INSTAGRAM_MESSAGING_ACCESS_TOKEN: TOKEN,
    INSTAGRAM_PAGE_ID: ID(/^\d{1,30}$/, "102290129340398"),
    INSTAGRAM_ACCOUNT_ID: ID(/^\d{1,30}$/, "17841400000000000"),
  })
  .partial()
  .strict();
export type AutomationCredentialsInput = z.infer<typeof automationCredentialsInput>;

export async function setAutomationCredentials(input: AutomationCredentialsInput, actorEmail: string): Promise<AutomationCredentialsView> {
  const current = await readStored(true);
  const values = { ...current.values };
  for (const name of AUTOMATION_CREDENTIAL_VARS) {
    const raw = input[name];
    if (raw === undefined) continue;
    const v = clean(raw);
    if (!v) delete values[name];
    else values[name] = isToken(name) ? sealSecret(v, settingsEncryptionSecret(), purpose(name)) : v;
  }
  await setSetting(AUTOMATION_CREDENTIALS_KEY, { values, updatedBy: actorEmail, updatedAt: new Date().toISOString() });
  logger.info({ by: actorEmail, fields: Object.keys(input) }, "automation credentials saved");
  forgetCachedAutomationCredentials();
  return getAutomationCredentialsView();
}

/** "Reset to .env values": removes everything saved here. */
export async function clearAutomationCredentials(actorEmail: string): Promise<AutomationCredentialsView> {
  await setSetting(AUTOMATION_CREDENTIALS_KEY, { values: {}, updatedBy: actorEmail, updatedAt: new Date().toISOString() });
  logger.info({ by: actorEmail }, "automation credentials reset to .env");
  forgetCachedAutomationCredentials();
  return getAutomationCredentialsView();
}

// Google Ads (Search campaigns) — its own switch and its own keys, separate from src/env.ts and config/automation.ts.
//
// Reads only its own variables, at call time, and NEVER throws.
//
//   ENABLE_GOOGLE_ADS=true            (and ENABLE_AUTOMATION=true) admins get a "Google Ads" page in the Automation menu;
//                                     /api/automation/google-ads answers (ADMIN only)
//   unset, empty or anything else     off (default): no menu item, the address goes to the Dashboard, and EVERY
//                                     /api/automation/google-ads endpoint answers 404
//
//   GOOGLE_ADS_DEVELOPER_TOKEN        from the manager account's API Center (secret). A test-level token works on
//                                     test accounts only; Basic / Standard access needs Google's approval.
//   GOOGLE_ADS_CLIENT_ID              OAuth client id (Google Cloud console)
//   GOOGLE_ADS_CLIENT_SECRET          OAuth client secret (secret)
//   GOOGLE_ADS_REFRESH_TOKEN          OAuth refresh token for a Google user with access to the account (secret). If the
//                                     OAuth consent screen is still in "Testing", Google expires it after 7 days.
//   GOOGLE_ADS_CUSTOMER_ID            the advertising account, 10 digits (dashes are removed)
//   GOOGLE_ADS_LOGIN_CUSTOMER_ID      the manager account, only when access goes through one (optional)
//   GOOGLE_ADS_API_VERSION            e.g. v26 (optional; default below)
//
// With ENABLE_AUTOMATION_CREDENTIAL_SETTINGS=true as well, admins may save these in Settings → Google Ads credentials
// (domain/googleAdsCredentials.ts, secrets encrypted). A saved value wins over .env, field by field. Tokens and secrets
// are used only in request headers / the OAuth form, never returned by an endpoint and never logged.

import { isAutomationCredentialSettingsEnabled } from "./automation.js";

const ON_VALUES = ["true", "1", "yes", "on"];
const on = (v: string | undefined) => ON_VALUES.includes((v ?? "").trim().toLowerCase());
const str = (v: string | undefined): string | undefined => {
  const t = (v ?? "").trim();
  return t.length > 0 ? t : undefined;
};

/** True only when ENABLE_GOOGLE_ADS says on. (The routes also need ENABLE_AUTOMATION.) */
export function isGoogleAdsEnabled(): boolean {
  return on(process.env.ENABLE_GOOGLE_ADS);
}

/** Settings → Google Ads credentials: both the Google switch and the shared credential-settings switch on. */
export function isGoogleAdsCredentialSettingsEnabled(): boolean {
  return isGoogleAdsEnabled() && isAutomationCredentialSettingsEnabled();
}

export const GOOGLE_ADS_VARS = [
  "GOOGLE_ADS_DEVELOPER_TOKEN",
  "GOOGLE_ADS_CLIENT_ID",
  "GOOGLE_ADS_CLIENT_SECRET",
  "GOOGLE_ADS_REFRESH_TOKEN",
  "GOOGLE_ADS_CUSTOMER_ID",
  "GOOGLE_ADS_LOGIN_CUSTOMER_ID",
] as const;
export type GoogleAdsVar = (typeof GOOGLE_ADS_VARS)[number];
export const GOOGLE_ADS_SECRET_VARS: readonly GoogleAdsVar[] = ["GOOGLE_ADS_DEVELOPER_TOKEN", "GOOGLE_ADS_CLIENT_SECRET", "GOOGLE_ADS_REFRESH_TOKEN"];

// This process's copy of the values saved in Settings (plain text, in memory only). Empty unless that switch is on.
let overrides: Partial<Record<GoogleAdsVar, string>> = {};
export function setGoogleAdsCredentialOverrides(o: Partial<Record<GoogleAdsVar, string>>): void {
  overrides = { ...o };
}

function cred(name: GoogleAdsVar): string | undefined {
  return (isGoogleAdsCredentialSettingsEnabled() ? str(overrides[name]) : undefined) ?? str(process.env[name]);
}

/** The newest Google Ads API version when this was built (2026-12); versions sunset about a year after release. */
export const DEFAULT_GOOGLE_ADS_API_VERSION = "v26";

const digits = (v: string | undefined) => {
  const d = v?.replace(/-/g, "");
  return d && /^\d{10}$/.test(d) ? d : undefined;
};

export interface GoogleAdsSettings {
  configured: boolean;
  developerToken?: string;
  clientId?: string;
  clientSecret?: string;
  refreshToken?: string;
  /** 10 digits, no dashes. */
  customerId?: string;
  loginCustomerId?: string;
  apiVersion: string;
  /** Which required keys are missing (names only). */
  missing: GoogleAdsVar[];
}

export function googleAdsSettings(): GoogleAdsSettings {
  const s = {
    developerToken: cred("GOOGLE_ADS_DEVELOPER_TOKEN"),
    clientId: cred("GOOGLE_ADS_CLIENT_ID"),
    clientSecret: cred("GOOGLE_ADS_CLIENT_SECRET"),
    refreshToken: cred("GOOGLE_ADS_REFRESH_TOKEN"),
    customerId: digits(cred("GOOGLE_ADS_CUSTOMER_ID")),
    loginCustomerId: digits(cred("GOOGLE_ADS_LOGIN_CUSTOMER_ID")),
  };
  const missing: GoogleAdsVar[] = [];
  if (!s.developerToken) missing.push("GOOGLE_ADS_DEVELOPER_TOKEN");
  if (!s.clientId) missing.push("GOOGLE_ADS_CLIENT_ID");
  if (!s.clientSecret) missing.push("GOOGLE_ADS_CLIENT_SECRET");
  if (!s.refreshToken) missing.push("GOOGLE_ADS_REFRESH_TOKEN");
  if (!s.customerId) missing.push("GOOGLE_ADS_CUSTOMER_ID");
  const v = str(process.env.GOOGLE_ADS_API_VERSION);
  return { ...s, configured: missing.length === 0, missing, apiVersion: v && /^v\d{2,3}$/.test(v) ? v : DEFAULT_GOOGLE_ADS_API_VERSION };
}

/** Every Google secret in use (and the .env ones too while Settings overrides are on): scrubbed from any text. */
export function googleAdsSecrets(): string[] {
  const out = new Set<string>();
  for (const v of GOOGLE_ADS_SECRET_VARS) {
    const a = cred(v);
    if (a) out.add(a);
    const e = str(process.env[v]);
    if (e) out.add(e);
  }
  return [...out].filter((x) => x.length >= 6);
}

/** The Review step warns above these daily amounts (account currency). Other currencies: no comparison. */
export const GOOGLE_ADS_WARN_DAILY: Readonly<Record<string, number>> = { USD: 50, INR: 4000 };

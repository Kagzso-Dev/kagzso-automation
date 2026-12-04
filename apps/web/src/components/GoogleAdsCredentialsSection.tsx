import { useEffect, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "../lib/api";
import { useAutomationState } from "../lib/automation";
import { useGoogleAds } from "../lib/googleAds";
import { formatDateTime } from "../lib/schedule";
import { useConfirm } from "./confirm";
import { PasswordInput } from "./PasswordInput";
import { ErrorNote, Spinner } from "./ui";

// Settings → Google Ads credentials (ENABLE_GOOGLE_ADS + ENABLE_AUTOMATION_CREDENTIAL_SETTINGS, admins): the developer
// token, OAuth client, refresh token and account ids, saved here instead of .env (saved values win, field by field).
// Its own section and endpoint (/api/automation/google-ads/credentials) — Settings → Automation credentials is
// unchanged. Not an admin, or either switch off (the endpoint answers 403 / 404): renders nothing.

interface Field {
  name: string;
  secret: boolean;
  source: "database" | "environment" | null;
  value: string | null;
  unreadable: boolean;
}
interface View {
  fields: Field[];
  source: "database" | "environment";
  updatedBy: string | null;
  updatedAt: string | null;
}

const URL_ = "/api/automation/google-ads/credentials";
const QUERY = ["google-ads-credentials"] as const;

const ROWS: { name: string; label: string; placeholder?: string }[] = [
  { name: "GOOGLE_ADS_DEVELOPER_TOKEN", label: "Developer token" },
  { name: "GOOGLE_ADS_CLIENT_ID", label: "OAuth client ID", placeholder: "…apps.googleusercontent.com" },
  { name: "GOOGLE_ADS_CLIENT_SECRET", label: "OAuth client secret" },
  { name: "GOOGLE_ADS_REFRESH_TOKEN", label: "Refresh token" },
  { name: "GOOGLE_ADS_CUSTOMER_ID", label: "Customer ID (advertising account)", placeholder: "123-456-7890" },
  { name: "GOOGLE_ADS_LOGIN_CUSTOMER_ID", label: "Manager customer ID (optional)", placeholder: "123-456-7890" },
];

export function GoogleAdsCredentialsSection({ isAdmin }: { isAdmin: boolean }) {
  // Asks nothing unless automation is on; the credentials only when Google Ads says the setting is available.
  const automation = useAutomationState();
  const google = useGoogleAds(isAdmin && automation.enabled);
  const on = !!google.config?.credentialSettings;
  const view = useQuery({ queryKey: QUERY, queryFn: () => api<View>(URL_), enabled: on, retry: false });
  if (!on || view.isError || (!view.isLoading && !view.data)) return null;
  return (
    <section className="settings-section">
      <h2 className="settings-heading">Google Ads credentials</h2>
      {view.isLoading || !view.data ? (
        <div className="settings-card">
          <Spinner />
        </div>
      ) : (
        <Form data={view.data} />
      )}
    </section>
  );
}

function Form({ data }: { data: View }) {
  const qc = useQueryClient();
  const confirm = useConfirm();
  const [edits, setEdits] = useState<Record<string, string>>({});
  useEffect(() => {
    setEdits({});
  }, [data]);
  const byName = Object.fromEntries(data.fields.map((f) => [f.name, f]));
  const dirty = Object.keys(edits).length > 0;
  const onSaved = (v: View) => {
    qc.setQueryData(QUERY, v);
    qc.invalidateQueries({ queryKey: ["automation", "google-ads"] });
    setEdits({});
  };
  const save = useMutation({
    mutationFn: (body: Record<string, string>) => api<View>(URL_, { method: "PUT", json: body, notify: "Google Ads credentials saved" }),
    onSuccess: onSaved,
  });
  const reset = useMutation({
    mutationFn: () => api<View>(URL_, { method: "DELETE", notify: "Google Ads credentials reset to .env" }),
    onSuccess: onSaved,
  });
  const busy = save.isPending || reset.isPending;
  const sourceText = (f?: Field) => (!f || !f.source ? "Not set" : f.source === "database" ? "Saved here" : "From .env");

  return (
    <form
      className="settings-card space-y-4"
      onSubmit={(e) => {
        e.preventDefault();
        const body = Object.fromEntries(Object.entries(edits).filter(([name, v]) => !(byName[name]?.secret && v.trim() === "")));
        if (Object.keys(body).length > 0) save.mutate(body);
      }}
    >
      {data.fields.some((f) => f.unreadable) && (
        <p role="alert" className="rounded-lg border border-warn/40 bg-warn-soft px-4 py-3 text-sm text-warn">
          A secret saved here can't be read any more (the encryption key changed), so the .env value is being used. Type it again and save.
        </p>
      )}
      <p className="text-sm text-slate-550">
        {data.source === "database" ? "Values saved here take priority over .env; anything not saved here comes from .env. " : "Using the values from .env — save below to change them without a restart. "}
        Secrets are stored encrypted and are never shown again. A change applies within about 10 seconds.
        {data.updatedBy && data.updatedAt ? ` Last changed by ${data.updatedBy}, ${formatDateTime(data.updatedAt)}.` : ""}
      </p>
      <div className="grid gap-3 sm:grid-cols-2">
        {ROWS.map((r) => {
          const f = byName[r.name];
          const id = `gac-${r.name}`;
          const value = edits[r.name] ?? (f?.secret ? "" : (f?.value ?? ""));
          const set = (v: string) => setEdits((cur) => ({ ...cur, [r.name]: v }));
          return (
            <div key={r.name}>
              <label className="label" htmlFor={id}>
                {r.label} <span className="text-xs font-normal text-slate-550">· {sourceText(f)}</span>
              </label>
              {f?.secret ? (
                <PasswordInput
                  id={id}
                  className="input font-mono text-xs"
                  value={value}
                  autoComplete="new-password"
                  placeholder={f.source ? `${sourceText(f)} — type to replace` : "Not set"}
                  disabled={busy}
                  onChange={(e) => set(e.target.value)}
                />
              ) : (
                <input id={id} className="input font-mono text-xs" value={value} autoComplete="off" placeholder={r.placeholder} disabled={busy} onChange={(e) => set(e.target.value)} />
              )}
              <p className="mt-1 text-xs text-slate-550">
                <code className="code-chip">{r.name}</code>
                {f?.source === "database" && (
                  <button type="button" className="ml-2 underline" disabled={busy} onClick={() => save.mutate({ [r.name]: "" })}>
                    Use .env instead
                  </button>
                )}
              </p>
            </div>
          );
        })}
      </div>
      {save.error && <ErrorNote error={save.error} />}
      {reset.error && <ErrorNote error={reset.error} />}
      <div className="flex flex-wrap items-center gap-3">
        <button className="btn-primary settings-btn" disabled={!dirty || busy}>
          {save.isPending ? "Saving…" : "Save"}
        </button>
        {dirty && (
          <button type="button" className="btn-ghost settings-btn" disabled={busy} onClick={() => setEdits({})}>
            Discard changes
          </button>
        )}
        {data.source === "database" && !dirty && (
          <button
            type="button"
            className="btn-ghost settings-btn"
            disabled={busy}
            onClick={async () => {
              const ok = await confirm({
                title: "Reset to .env values?",
                body: "This removes every Google Ads secret and id saved here. Google Ads then uses the values in .env.",
                confirmText: "Reset",
                tone: "danger",
              });
              if (ok) reset.mutate();
            }}
          >
            {reset.isPending ? "Resetting…" : "Reset to .env values"}
          </button>
        )}
      </div>
    </form>
  );
}

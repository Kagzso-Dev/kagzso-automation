import { useEffect, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "../lib/api";
import { formatDateTime } from "../lib/schedule";
import { useConfirm } from "./confirm";
import { PasswordInput } from "./PasswordInput";
import { ErrorNote, Spinner } from "./ui";

/** GET /api/settings/automation-credentials — tokens are never included, only where each value comes from. */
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

const QUERY = ["automation-credentials"] as const;

const GROUPS: { title: string; rows: { name: string; label: string; placeholder?: string }[] }[] = [
  {
    title: "LinkedIn ads",
    rows: [
      { name: "LINKEDIN_ACCESS_TOKEN", label: "Access token" },
      { name: "LINKEDIN_AD_ACCOUNT_ID", label: "Ad account ID", placeholder: "e.g. 512345678" },
    ],
  },
  {
    title: "Instagram ads (Meta)",
    rows: [
      { name: "META_ADS_ACCESS_TOKEN", label: "Access token" },
      { name: "META_AD_ACCOUNT_ID", label: "Ad account ID", placeholder: "e.g. act_1234567890" },
    ],
  },
  {
    title: "Instagram messages",
    rows: [
      { name: "INSTAGRAM_MESSAGING_ACCESS_TOKEN", label: "Page access token" },
      { name: "INSTAGRAM_PAGE_ID", label: "Facebook Page ID", placeholder: "digits" },
      { name: "INSTAGRAM_ACCOUNT_ID", label: "Instagram account ID", placeholder: "digits" },
    ],
  },
];

/**
 * Settings → Automation credentials: the LinkedIn / Meta / Instagram tokens and ids, saved here instead of .env
 * (saved values win, field by field). Renders nothing unless ENABLE_AUTOMATION_CREDENTIAL_SETTINGS is on.
 */
export function AutomationCredentialsSection({ isAdmin }: { isAdmin: boolean }) {
  const config = useQuery({
    queryKey: ["send-config"],
    queryFn: () => api<{ automationCredentialSettings?: boolean }>("/api/settings/config"),
  });
  if (!config.data?.automationCredentialSettings) return null;

  return (
    <section className="settings-section">
      <h2 className="settings-heading">Automation credentials</h2>
      {isAdmin ? (
        <Form />
      ) : (
        <div className="settings-card text-slate-550">Only admins can see and change the automation credentials.</div>
      )}
    </section>
  );
}

function Form() {
  const qc = useQueryClient();
  const confirm = useConfirm();
  const { data, isLoading, error } = useQuery({
    queryKey: QUERY,
    queryFn: () => api<View>("/api/settings/automation-credentials"),
  });
  // Only what the admin typed or changed is sent; a blank token field keeps what is there.
  const [edits, setEdits] = useState<Record<string, string>>({});

  useEffect(() => {
    setEdits({});
  }, [data]);

  const byName = Object.fromEntries((data?.fields ?? []).map((f) => [f.name, f]));
  const dirty = Object.keys(edits).length > 0;

  const onSaved = (v: View) => {
    qc.setQueryData(QUERY, v);
    qc.invalidateQueries({ queryKey: ["automation"] });
    setEdits({});
  };

  const save = useMutation({
    mutationFn: (body: Record<string, string>) =>
      api<View>("/api/settings/automation-credentials", {
        method: "PUT",
        json: body,
        notify: "Automation credentials saved",
      }),
    onSuccess: onSaved,
  });
  const reset = useMutation({
    mutationFn: () =>
      api<View>("/api/settings/automation-credentials", {
        method: "DELETE",
        notify: "Automation credentials reset to .env",
      }),
    onSuccess: onSaved,
  });

  if (error) return <div className="settings-card"><ErrorNote error={error} /></div>;
  if (isLoading || !data) return <div className="settings-card"><Spinner /></div>;
  const busy = save.isPending || reset.isPending;

  const sourceText = (f?: Field) =>
    !f || !f.source ? "Not set" : f.source === "database" ? "Saved here" : "From .env";

  return (
    <form
      className="settings-card space-y-4"
      onSubmit={(e) => {
        e.preventDefault();
        // A token left blank is not sent (keeps what is there).
        const body = Object.fromEntries(
          Object.entries(edits).filter(([name, v]) => !(byName[name]?.secret && v.trim() === "")),
        );
        if (Object.keys(body).length > 0) save.mutate(body);
      }}
    >
      {data.fields.some((f) => f.unreadable) && (
        <p role="alert" className="rounded-lg border border-warn/40 bg-warn-soft px-4 py-3 text-sm text-warn">
          A token saved here can't be read any more (the encryption key changed), so the .env value is being used.
          Type it again and save.
        </p>
      )}

      <p className="text-sm text-slate-550">
        {data.source === "database"
          ? "Values saved here take priority over .env; anything not saved here comes from .env. "
          : "Using the values from .env — save below to change them without a restart. "}
        Tokens are stored encrypted and are never shown again. A change applies within about 10 seconds.
        {data.updatedBy && data.updatedAt ? ` Last changed by ${data.updatedBy}, ${formatDateTime(data.updatedAt)}.` : ""}
      </p>

      {GROUPS.map((g) => (
        <fieldset key={g.title} className="space-y-2 border-t border-line-subtle pt-3">
          <legend className="text-sm font-medium">{g.title}</legend>
          <div className="grid gap-3 sm:grid-cols-2">
            {g.rows.map((r) => {
              const f = byName[r.name];
              const id = `ac-${r.name}`;
              const value = edits[r.name] ?? (f?.secret ? "" : f?.value ?? "");
              const set = (v: string) => setEdits((e) => ({ ...e, [r.name]: v }));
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
                    <input
                      id={id}
                      className="input font-mono text-xs"
                      value={value}
                      autoComplete="off"
                      placeholder={r.placeholder}
                      disabled={busy}
                      onChange={(e) => set(e.target.value)}
                    />
                  )}
                  <p className="mt-1 text-xs text-slate-550">
                    <code className="code-chip">{r.name}</code>
                    {f?.source === "database" && (
                      <button
                        type="button"
                        className="ml-2 underline"
                        disabled={busy}
                        onClick={() => save.mutate({ [r.name]: "" })}
                      >
                        Use .env instead
                      </button>
                    )}
                  </p>
                </div>
              );
            })}
          </div>
        </fieldset>
      ))}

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
                body: "This removes every automation token and id saved here. LinkedIn and Instagram then use the values in .env.",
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

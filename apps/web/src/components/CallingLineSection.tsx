import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api, ApiError } from "../lib/api";
import { formatDateTime } from "../lib/schedule";
import { useConfirm } from "./confirm";
import { PasswordInput } from "./PasswordInput";
import { Switch } from "./Switch";
import { Badge, ErrorNote } from "./ui";

/** GET /api/ai-providers/:lang/telephony — the Auth Token is never included. */
interface LineView {
  id: "plivo" | "twilio";
  label: string;
  account_label: string;
  enabled: boolean;
  account: string | null;
  from_number: string | null;
  token_saved: boolean;
  token_unreadable: boolean;
  env: { account: string | null; from_number: string | null; token_set: boolean };
  in_use_for_calls: boolean;
  last_test_status: string | null;
  last_test_message: string | null;
  last_test_at: string | null;
}
interface View {
  telephony_provider: string;
  lines: LineView[];
  secrets_problem: string | null;
}

const queryKey = (language: string) => ["ai-providers", language, "telephony"] as const;

/**
 * AI providers → Calling line: the Plivo / Twilio credentials for this language, saved here instead of the voice
 * backend's .env. Renders nothing unless TELEPHONY_CREDENTIAL_SETTINGS is on in that voice backend (it answers 404).
 */
export function CallingLineSection({ language }: { language: string }) {
  const q = useQuery({
    queryKey: queryKey(language),
    queryFn: () => api<View>(`/api/ai-providers/${language}/telephony`, { notify: false }),
    retry: false,
  });
  if (q.error instanceof ApiError && q.error.status === 404) return null;
  if (q.isLoading) return null;
  if (q.error) return <ErrorNote error={q.error} />;
  // Not the expected answer (e.g. an older voice backend): show nothing rather than break the page.
  if (!q.data || !Array.isArray(q.data.lines)) return null;
  const view = q.data;

  return (
    <section className="space-y-3">
      <h2 className="settings-heading">Calling line</h2>
      <p className="text-sm text-slate-550">
        The phone account calls are placed with. Each line has its own switch: while it is off, calls use the voice
        backend's .env credentials exactly as before. Switched on, a value saved here replaces the .env one (anything
        left empty still comes from .env). Calls in this language go out on{" "}
        <b>{view.telephony_provider === "twilio" ? "Twilio" : "Plivo"}</b> (TELEPHONY_PROVIDER). Incoming call
        updates are accepted with either the .env or the saved token, so a wrong token here can't block them.
      </p>
      {view.secrets_problem && (
        <p className="rounded-lg bg-warn-soft px-3 py-2 text-sm text-warn">
          Tokens can't be saved: {view.secrets_problem}. Add it to this voice backend's .env and restart it.
        </p>
      )}
      {view.lines.map((l) => (
        <LineCard key={l.id} language={language} line={l} />
      ))}
    </section>
  );
}

function LineCard({ language, line }: { language: string; line: LineView }) {
  const qc = useQueryClient();
  const confirm = useConfirm();
  const [account, setAccount] = useState<string | null>(null);
  const [fromNumber, setFromNumber] = useState<string | null>(null);
  const [token, setToken] = useState("");
  const dirty = account !== null || fromNumber !== null || token !== "";

  const onDone = (v: View) => {
    qc.setQueryData(queryKey(language), v);
    setAccount(null);
    setFromNumber(null);
    setToken("");
  };
  const save = useMutation({
    mutationFn: (body: Record<string, unknown>) =>
      api<View>(`/api/ai-providers/${language}/telephony/${line.id}`, {
        method: "PUT",
        json: body,
        notify: `${line.label} calling line saved`,
      }),
    onSuccess: onDone,
  });
  const test = useMutation({
    mutationFn: () => api<View>(`/api/ai-providers/${language}/telephony/${line.id}/test`, { method: "POST" }),
    onSuccess: (v) => qc.setQueryData(queryKey(language), v),
  });
  const busy = save.isPending || test.isPending;

  const toggle = async (on: boolean) => {
    if (on && !(await confirm({
      title: `Use the saved ${line.label} credentials?`,
      body: line.in_use_for_calls
        ? "Calls that start from now on are placed with the values saved here (empty fields still come from .env). Test the connection first."
        : `This language's calls go out on another provider, so nothing changes for calls until TELEPHONY_PROVIDER is ${line.id}.`,
      confirmText: "Use for calls",
    }))) return;
    save.mutate({ enabled: on });
  };

  const tokenText = line.token_unreadable
    ? "Saved token can't be read on this server — type it again"
    : line.token_saved
      ? "Saved (encrypted) — type to replace"
      : line.env.token_set
        ? "From .env — type to replace"
        : "Not set";

  return (
    <form
      className="settings-card space-y-3"
      onSubmit={(e) => {
        e.preventDefault();
        const body: Record<string, unknown> = {};
        if (account !== null) body.account = account.trim();
        if (fromNumber !== null) body.from_number = fromNumber.trim();
        if (token.trim()) body.auth_token = token.trim();
        if (Object.keys(body).length > 0) save.mutate(body);
      }}
    >
      <div className="flex items-center justify-between gap-4">
        <div className="flex items-center gap-2">
          <span className="font-semibold text-ink">{line.label}</span>
          {line.in_use_for_calls && <Badge tone="ok">Used for this language</Badge>}
          {line.enabled ? <Badge tone="ok">Saved values on</Badge> : <Badge tone="neutral">Using .env</Badge>}
        </div>
        <Switch on={line.enabled} label={`Use saved ${line.label} credentials`} disabled={busy} onChange={toggle} />
      </div>

      <div className="grid gap-3 sm:grid-cols-3">
        <div>
          <label className="label" htmlFor={`tel-${line.id}-account`}>{line.account_label}</label>
          <input
            id={`tel-${line.id}-account`}
            className="input font-mono text-xs"
            value={account ?? line.account ?? ""}
            placeholder={line.env.account ? `.env: ${line.env.account}` : "Not set"}
            autoComplete="off"
            disabled={busy}
            onChange={(e) => setAccount(e.target.value)}
          />
        </div>
        <div>
          <label className="label" htmlFor={`tel-${line.id}-token`}>Auth Token</label>
          <PasswordInput
            id={`tel-${line.id}-token`}
            className="input font-mono text-xs"
            value={token}
            autoComplete="new-password"
            placeholder={tokenText}
            disabled={busy}
            onChange={(e) => setToken(e.target.value)}
          />
        </div>
        <div>
          <label className="label" htmlFor={`tel-${line.id}-from`}>From number</label>
          <input
            id={`tel-${line.id}-from`}
            className="input font-mono text-xs"
            value={fromNumber ?? line.from_number ?? ""}
            placeholder={line.env.from_number ? `.env: ${line.env.from_number}` : "+918035000000"}
            autoComplete="off"
            disabled={busy}
            onChange={(e) => setFromNumber(e.target.value)}
          />
        </div>
      </div>

      {save.error && <ErrorNote error={save.error} />}
      {test.error && <ErrorNote error={test.error} />}
      {line.last_test_status && (
        <p className={`text-sm ${line.last_test_status === "ok" ? "text-ok" : "text-crit"}`}>
          Last test: {line.last_test_message}
          {line.last_test_at ? ` (${formatDateTime(line.last_test_at)})` : ""}
        </p>
      )}

      <div className="flex flex-wrap items-center gap-3">
        <button className="btn-primary settings-btn" disabled={!dirty || busy}>
          {save.isPending ? "Saving…" : "Save"}
        </button>
        <button
          type="button"
          className="btn-ghost settings-btn"
          disabled={dirty || busy}
          title={dirty ? "Save first — the test uses the saved values" : undefined}
          onClick={() => test.mutate()}
        >
          {test.isPending ? "Testing…" : "Test connection"}
        </button>
        {line.token_saved && !dirty && (
          <button type="button" className="btn-ghost settings-btn" disabled={busy}
            onClick={() => save.mutate({ remove_token: true })}>
            Remove saved token
          </button>
        )}
      </div>
    </form>
  );
}

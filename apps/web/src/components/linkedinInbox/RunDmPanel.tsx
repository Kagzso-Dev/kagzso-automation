// LinkedIn Inbox → Queue → Run DM (Full auto; ADMIN; LINKEDIN_FULL_AUTO_ENABLED — the API hides all of it when off).
//
//   Form: template (only ones with queued contacts), how many contacts (capped by today's remaining limits), the red
//   risk warning + its checkbox, "Run DM". The helper on the admin's PC picks the run up and opens a visible browser.
//   Live panel: the flow's CURRENT STEP highlighted (Step 1 … Step 8), the current contact, the countdown to the next
//   action, the counts, Stop, and the run log. "Flow" shows the same flow as a chart.
//   End of run: a summary with the reason (a red banner when the run was paused).

import { useEffect, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api, ApiError } from "../../lib/api";
import {
  countdown,
  LINKEDIN_INBOX_API,
  RUN_ACTIVE,
  RUN_RESULT_LABEL,
  RUN_STATUS_LABEL,
  type InboxOverview,
  type InboxRun,
  type InboxRunCurrent,
} from "../../lib/linkedinInbox";
import { useConfirm } from "../confirm";
import { TABLE_ROW } from "../PageHeader";
import { Badge, ErrorNote, Spinner, Table } from "../ui";
import { Field } from "./parts";
import { RunFlowChart, RunStepList } from "./RunFlowChart";

export const RUN_KEY = ["automation", "linkedin-inbox", "runs", "current"] as const;

function useNow(on: boolean) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!on) return;
    const t = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(t);
  }, [on]);
  return now;
}

export function RunDmPanel({ overview, warning }: { overview: InboxOverview; warning: string }) {
  const qc = useQueryClient();
  const [view, setView] = useState<"steps" | "flow">("steps");
  const q = useQuery({
    queryKey: RUN_KEY,
    queryFn: () => api<InboxRunCurrent>(`${LINKEDIN_INBOX_API}/runs/current`),
    refetchInterval: (query) => (query.state.data?.run && RUN_ACTIVE.includes(query.state.data.run.status) ? 2000 : 15000),
  });
  const run = q.data?.run ?? null;
  const active = !!run && RUN_ACTIVE.includes(run.status);

  // The page counters (Sent today, Remaining, Requests pending, Replied, Failed) follow the run live.
  const seen = useRef("");
  useEffect(() => {
    const sig = run ? `${run.id}:${run.status}:${run.processed}:${run.counts.skipped}` : "";
    if (seen.current && sig !== seen.current) void qc.invalidateQueries({ queryKey: ["automation", "linkedin-inbox", "overview"] });
    seen.current = sig;
  }, [run, qc]);

  if (q.isLoading) return <Spinner />;
  if (q.error) return <ErrorNote error={q.error} />;
  const data = q.data!;

  return (
    <section aria-label="Run DM" className="space-y-4 rounded-2xl border border-crit-line bg-surface p-5 shadow-card">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h2 className="text-base font-semibold text-ink">Run DM</h2>
        <div className="flex items-center gap-2">
          <HelperBadge helper={data.helper} />
          <div className="inline-flex rounded-[10px] border border-line-strong p-0.5 text-sm" role="group" aria-label="View">
            {(["steps", "flow"] as const).map((v) => (
              <button
                key={v}
                type="button"
                aria-pressed={view === v}
                className={`rounded-lg px-3 py-1 font-medium ${view === v ? "bg-accent-soft text-accent-ink" : "text-slate-600 hover:bg-tint"}`}
                onClick={() => setView(v)}
              >
                {v === "steps" ? "Live panel" : "Flow"}
              </button>
            ))}
          </div>
        </div>
      </div>

      {view === "flow" ? (
        <RunFlowChart flow={data.flow} active={active ? run!.currentStep : null} />
      ) : active ? (
        <LivePanel data={data} run={run!} />
      ) : (
        <>
          {run && <EndSummary run={run} />}
          <RunForm data={data} overview={overview} warning={warning} />
        </>
      )}

      <HelperSetup helper={data.helper} />
      {data.steps.length > 0 && <RunLog data={data} />}
    </section>
  );
}

function HelperBadge({ helper }: { helper: InboxRunCurrent["helper"] }) {
  const online = !!helper.seenAt && Date.now() - new Date(helper.seenAt).getTime() < 60_000;
  return <Badge tone={online ? "ok" : "neutral"}>{online ? (helper.loggedIn ? "Helper online, signed in" : "Helper online") : "Helper offline"}</Badge>;
}

/* ------------------------------------------------------------------ the form */

function RunForm({ data, overview, warning }: { data: InboxRunCurrent; overview: InboxOverview; warning: string }) {
  const qc = useQueryClient();
  const templates = data.options.templates;
  const [templateId, setTemplateId] = useState(templates[0]?.id ?? "");
  const [count, setCount] = useState(10);
  const [agreed, setAgreed] = useState(false);
  const chosen = templates.find((t) => t.id === templateId) ?? templates[0];
  const max = Math.max(0, Math.min(chosen?.queued ?? 0, data.options.capacity.total, data.options.maxContacts));
  const start = useMutation({
    mutationFn: () =>
      api<{ run: InboxRun }>(`${LINKEDIN_INBOX_API}/runs`, { method: "POST", json: { templateId: chosen!.id, count: Math.min(count, max), confirm: agreed }, notify: false }),
    onSuccess: () => {
      setAgreed(false);
      void qc.invalidateQueries({ queryKey: ["automation", "linkedin-inbox"] });
    },
  });
  const problems = start.error instanceof ApiError ? ((start.error.details as { problems?: string[] } | undefined)?.problems ?? []) : [];
  const blocked = data.options.enabled === false
    ? "Run DM is off. Turn it on in Settings → Run DM."
    : overview.settings.paused
    ? "Paused: an admin resumes first (banner above)."
    : !data.options.window.open
      ? "Outside Run DM's working hours (Settings → Run DM): it can start when the window opens."
      : data.options.capacity.total <= 0
        ? "Today's limits are reached. Run DM can start again tomorrow."
        : templates.length === 0
          ? "Nothing is queued. Select contacts on the Contacts tab and press “Add to queue” first."
          : null;

  return (
    <div className="space-y-4">
      <p className="text-sm text-slate-600">
        The helper on your PC opens a visible browser, waits while you sign in to LinkedIn yourself, then works through the queue one contact at a time: a
        message with the template's image or video to connections, a connection request with the note to everyone else. The caps, the random gap and the
        working hours in Settings → Run DM apply; it stops at the first warning.
      </p>
      <div className="grid gap-4 sm:grid-cols-2">
        <Field label="Template" htmlFor="li-run-template">
          <select id="li-run-template" className="input" value={chosen?.id ?? ""} onChange={(e) => setTemplateId(e.target.value)} disabled={templates.length === 0}>
            {templates.map((t) => (
              <option key={t.id} value={t.id}>
                {t.name} ({t.queued} queued)
              </option>
            ))}
          </select>
        </Field>
        <Field label="How many contacts" htmlFor="li-run-count" hint={`Up to ${max} now: ${data.options.capacity.dm} messages and ${data.options.capacity.request} connection requests left today.`}>
          <input
            id="li-run-count"
            type="number"
            className="input"
            min={1}
            max={Math.max(1, max)}
            value={count}
            onChange={(e) => setCount(Math.max(1, Math.min(Number(e.target.value) || 1, Math.max(1, max))))}
          />
        </Field>
      </div>
      <div role="alert" className="rounded-xl border border-crit-line bg-crit-soft px-4 py-3 text-sm font-semibold text-crit">
        {warning}
      </div>
      <label className="flex items-start gap-2 text-sm text-ink">
        <input type="checkbox" className="mt-0.5" checked={agreed} onChange={(e) => setAgreed(e.target.checked)} />
        I understand LinkedIn may restrict or ban this account, and I accept the risk. (Your email and the time are recorded.)
      </label>
      {blocked && <p className="text-sm text-slate-600">{blocked}</p>}
      {start.error && (
        <div className="space-y-2">
          <ErrorNote error={start.error} />
          {problems.length > 0 && (
            <ul className="list-disc space-y-1 pl-5 text-sm text-crit" aria-label="Fix before running">
              {problems.map((p) => (
                <li key={p}>{p}</li>
              ))}
            </ul>
          )}
        </div>
      )}
      <div className="flex justify-end">
        <button type="button" className="btn-danger" disabled={!agreed || !!blocked || !chosen || max <= 0 || start.isPending} onClick={() => start.mutate()}>
          Run DM
        </button>
      </div>
    </div>
  );
}

/* ------------------------------------------------------------------ live */

function LivePanel({ data, run }: { data: InboxRunCurrent; run: InboxRun }) {
  const qc = useQueryClient();
  const confirm = useConfirm();
  const now = useNow(true);
  const stop = useMutation({
    mutationFn: () => api(`${LINKEDIN_INBOX_API}/runs/${run.id}/stop`, { method: "POST", notify: "Run stopped" }),
    onSuccess: () => void qc.invalidateQueries({ queryKey: ["automation", "linkedin-inbox"] }),
  });
  const step = data.flow.find((s) => s.key === run.currentStep);
  const waiting = run.nextActionAt && new Date(run.nextActionAt).getTime() > now;
  return (
    <div className="space-y-4" aria-live="polite">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <p className="text-xs font-semibold uppercase tracking-[0.06em] text-slate-550">{RUN_STATUS_LABEL[run.status]}</p>
          <p className="mt-1 text-lg font-bold text-ink" data-testid="li-run-step">
            {step ? `Step ${step.n} - ${step.name}` : "Starting"}
          </p>
          <p className="text-sm text-slate-600">
            {run.currentContactName ? <>Contact: <span className="font-medium text-ink">{run.currentContactName}</span> · </> : null}
            {run.processed} of {run.maxCount} done · template “{run.templateName}”
          </p>
          {run.status === "waiting_helper" && <p className="mt-1 text-sm text-warn">Start the helper on your PC (below) if it isn't running: it opens the browser.</p>}
          {run.status === "logging_in" && <p className="mt-1 text-sm text-warn">Sign in to LinkedIn in the browser window the helper opened (2FA included).</p>}
        </div>
        <div className="flex flex-col items-end gap-2">
          {waiting && (
            <span className="rounded-lg bg-surface-muted px-3 py-1 font-mono text-sm text-ink" data-testid="li-run-countdown">
              Next action in {countdown(run.nextActionAt, now)}
            </span>
          )}
          <button
            type="button"
            className="btn-danger"
            disabled={stop.isPending}
            onClick={async () => {
              if (await confirm({ title: "Stop this run?", body: "The helper stops before the next Send. What was already sent stays recorded.", confirmText: "Stop", tone: "danger" })) stop.mutate();
            }}
          >
            Stop
          </button>
        </div>
      </div>
      <RunStepList flow={data.flow} active={run.currentStep} />
      <RunCounts run={run} />
    </div>
  );
}

function RunCounts({ run }: { run: InboxRun }) {
  const c = run.counts;
  const items: Array<[string, number]> = [
    ["Messages sent", c.sentDm],
    ["Requests sent", c.sentRequest],
    ["Request pending", c.pending],
    ["Skipped", c.skipped],
    ["Replied", c.replied],
    ["Failed", c.failed],
  ];
  return (
    <dl className="grid grid-cols-3 gap-2 text-sm sm:grid-cols-6">
      {items.map(([k, v]) => (
        <div key={k} className="rounded-lg border border-line/70 bg-surface-muted px-3 py-2">
          <dt className="text-xs text-slate-550">{k}</dt>
          <dd className="font-semibold text-ink">{v}</dd>
        </div>
      ))}
    </dl>
  );
}

/** End of run: why it stopped, and what it did. Paused = a red banner. */
function EndSummary({ run }: { run: InboxRun }) {
  const paused = run.status === "paused";
  return (
    <div
      role={paused ? "alert" : "status"}
      className={`space-y-3 rounded-xl border px-4 py-3 text-sm ${paused ? "border-crit-line bg-crit-soft text-crit" : "border-line/70 bg-surface-muted text-ink"}`}
    >
      <p className="font-semibold">
        {paused ? "Last run paused" : "Last run finished"}: {run.endMessage ?? run.endReason}
      </p>
      <p className={paused ? "" : "text-slate-600"}>
        “{run.templateName}”, {run.processed} of {run.maxCount} contact(s), started by {run.startedByEmail} {new Date(run.startedAt).toLocaleString()}.
      </p>
      <RunCounts run={run} />
    </div>
  );
}

function RunLog({ data }: { data: InboxRunCurrent }) {
  const name = (key: string) => {
    const s = data.flow.find((x) => x.key === key);
    return s ? `${s.n} ${s.name}` : key;
  };
  return (
    <details className="group" open={!!data.run && RUN_ACTIVE.includes(data.run.status)}>
      <summary className="cursor-pointer text-sm font-semibold text-ink">Run log</summary>
      <div className="mt-2">
        <Table head={["Time", "Step", "Contact", "Result", "Details"]}>
          {data.steps.map((s) => (
            <tr key={s.id} className={TABLE_ROW}>
              <td className="whitespace-nowrap px-4 py-2 text-xs text-slate-550">{new Date(s.createdAt).toLocaleTimeString()}</td>
              <td className="whitespace-nowrap px-4 py-2 text-sm">{name(s.step)}</td>
              <td className="px-4 py-2 text-sm">{s.contactName ?? "—"}</td>
              <td className="px-4 py-2">
                {s.result ? <Badge tone={s.result === "failed" || s.result === "paused" ? "crit" : s.result === "sent" || s.result === "request_sent" || s.result === "ok" ? "ok" : "neutral"}>{RUN_RESULT_LABEL[s.result] ?? s.result}</Badge> : null}
              </td>
              <td className="px-4 py-2 text-xs text-slate-600">{s.error ? <span className="text-crit">{s.error}</span> : s.detail}</td>
            </tr>
          ))}
        </Table>
      </div>
    </details>
  );
}

/* ------------------------------------------------------------------ the helper on the PC */

function HelperSetup({ helper }: { helper: InboxRunCurrent["helper"] }) {
  const qc = useQueryClient();
  const [key, setKey] = useState<{ key: string; expiresAt: string } | null>(null);
  const create = useMutation({
    mutationFn: () => api<{ key: string; expiresAt: string }>(`${LINKEDIN_INBOX_API}/full-auto/runner-key`, { method: "POST", notify: false }),
    onSuccess: (k) => {
      setKey(k);
      void qc.invalidateQueries({ queryKey: RUN_KEY });
    },
  });
  const revoke = useMutation({
    mutationFn: () => api(`${LINKEDIN_INBOX_API}/full-auto/runner-key`, { method: "DELETE", notify: "Helper key cancelled" }),
    onSuccess: () => {
      setKey(null);
      void qc.invalidateQueries({ queryKey: RUN_KEY });
    },
  });
  const apiBase = typeof window !== "undefined" ? window.location.origin : "";
  return (
    <details className="rounded-xl border border-line/70 bg-surface-muted p-4 text-sm" open={!helper.keyActive}>
      <summary className="cursor-pointer font-semibold text-ink">
        Helper on your PC{" "}
        {helper.keyActive && helper.keyExpiresAt
          ? `(key valid until ${new Date(helper.keyExpiresAt).toLocaleTimeString()})`
          : helper.tokenSet
            ? "(helper token set in Settings → Run DM)"
            : "(no key)"}
      </summary>
      {helper.url && (
        <p className="mt-2 text-slate-600" data-testid="li-run-helper-url">
          Helper address: <code className="text-xs">{helper.url}</code>
        </p>
      )}
      <p className="mt-2 text-slate-600">
        The helper runs on your own computer, never on the server. It opens a normal, visible Chrome window; you sign in to LinkedIn there yourself. No password or
        cookie is sent here, and the browser profile is deleted when the run ends.
      </p>
      <div className="mt-3 flex flex-wrap gap-2">
        <button type="button" className="btn-primary" disabled={create.isPending} onClick={() => create.mutate()}>
          {helper.keyActive ? "New helper key" : "Create helper key"}
        </button>
        {helper.keyActive && (
          <button type="button" className="btn-ghost" onClick={() => revoke.mutate()}>
            Cancel helper key
          </button>
        )}
      </div>
      {create.error && (
        <div className="mt-3">
          <ErrorNote error={create.error} />
        </div>
      )}
      {key && (
        <div className="mt-3 rounded-lg border border-line/70 bg-surface p-3">
          <p className="font-semibold text-ink">Helper key (shown once, valid 12 hours)</p>
          <code className="mt-1 block break-all rounded bg-surface-muted px-2 py-1 text-xs" data-testid="li-runner-key">
            {key.key}
          </code>
        </div>
      )}
      <p className="mt-3 text-slate-600">On your computer, in the project folder (once: npm install), then leave it running:</p>
      <pre className="mt-1 overflow-x-auto rounded bg-surface px-2 py-1 text-xs">{`cd tools/linkedin-inbox-runner
npm install
$env:LINKEDIN_RUNNER_KEY="<the key, or the helper token from Settings → Run DM>"; node runner.mjs --api ${apiBase}`}</pre>
      <p className="mt-1 text-xs text-slate-550">macOS / Linux: LINKEDIN_RUNNER_KEY=… node runner.mjs --api {apiBase}. Stop it with Ctrl+C.</p>
    </details>
  );
}

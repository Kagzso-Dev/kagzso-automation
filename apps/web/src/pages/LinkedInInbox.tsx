import { useState } from "react";
import { Navigate, useNavigate } from "react-router-dom";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "../lib/api";
import { useAuth } from "../lib/auth";
import { canUseAutomation, useAutomationState } from "../lib/automation";
import { LINKEDIN_INBOX_API, useLinkedInInbox, type InboxOverview, type LinkedInInboxConfig } from "../lib/linkedinInbox";
import { fullNumber } from "../lib/numberFormat";
import { PageHeader } from "../components/PageHeader";
import { useToast } from "../components/toast";
import { ErrorNote, Modal, SkeletonCards, Spinner, Tabs } from "../components/ui";
import { ContactsTab } from "../components/linkedinInbox/ContactsTab";
import { downloadLogCsv, LogTab } from "../components/linkedinInbox/LogTab";
import { StatCard } from "../components/linkedinInbox/parts";
import { QueueTab } from "../components/linkedinInbox/QueueTab";
import { SettingsTab } from "../components/linkedinInbox/SettingsTab";
import { TemplatesTab } from "../components/linkedinInbox/TemplatesTab";

// Automation → LinkedIn Inbox (ENABLE_AUTOMATION + ENABLE_LINKEDIN_INBOX; admins and editors). Flag off, or another
// role → Dashboard. Templates (compose), Contacts (import, filters, Add to queue), Queue (Assisted cards, or the
// Full auto runner), Log (+ CSV), Settings (admins: caps, gap, working hours, audit trail).

export function LinkedInInboxPage() {
  const { user } = useAuth();
  const automation = useAutomationState();
  const allowed = automation.enabled && canUseAutomation(user?.role);
  const inbox = useLinkedInInbox(allowed);
  if (automation.loading || inbox.loading) return <Spinner />;
  if (!inbox.config) return <Navigate to="/" replace />;
  return <InboxPage config={inbox.config} isAdmin={user?.role === "ADMIN"} />;
}

type Tab = "queue" | "contacts" | "templates" | "log" | "settings";

function InboxPage({ config, isAdmin }: { config: LinkedInInboxConfig; isAdmin: boolean }) {
  const navigate = useNavigate();
  const toast = useToast();
  const qc = useQueryClient();
  const [tab, setTab] = useState<Tab>("queue");
  const [importOpen, setImportOpen] = useState(false);
  const [fullAutoOpen, setFullAutoOpen] = useState(false);
  const overview = useQuery({
    queryKey: ["automation", "linkedin-inbox", "overview"],
    queryFn: () => api<InboxOverview>(`${LINKEDIN_INBOX_API}/overview`),
    refetchInterval: 30_000,
  });
  const resume = useMutation({
    mutationFn: () => api(`${LINKEDIN_INBOX_API}/resume`, { method: "POST", notify: "Resumed" }),
    onSuccess: () => void qc.invalidateQueries({ queryKey: ["automation", "linkedin-inbox"] }),
  });
  const setMode = useMutation({
    mutationFn: (mode: "assisted" | "full_auto") => api(`${LINKEDIN_INBOX_API}/mode`, { method: "POST", json: { mode }, notify: "Switched to Assisted" }),
    onSuccess: () => void qc.invalidateQueries({ queryKey: ["automation", "linkedin-inbox"] }),
  });

  const o = overview.data;
  const s = o?.stats;
  const n = (v: number) => fullNumber.format(v);
  const count = (v: number, one: string, many: string) => `${n(v)} ${v === 1 ? one : many}`;
  const tabs: { value: Tab; label: string }[] = [
    { value: "queue", label: "Queue" },
    { value: "contacts", label: "Contacts" },
    { value: "templates", label: "Templates" },
    { value: "log", label: "Log" },
    ...(isAdmin ? [{ value: "settings" as const, label: "Settings" }] : []),
  ];

  return (
    <div>
      <PageHeader
        title="LinkedIn Inbox"
        subtitle="Personalised LinkedIn messages and connection requests, one at a time, within daily limits. In Assisted mode you send each one on LinkedIn yourself; nothing here touches your LinkedIn account."
        primaryAction={{ label: "Import contacts", onClick: () => { setTab("contacts"); setImportOpen(true); }, title: "Connections.csv, or a CSV / XLSX with a LinkedIn URL column" }}
        secondaryActions={[
          { label: "Export log", onClick: () => void downloadLogCsv((err) => toast.fromError(err, "Export failed")), title: "Every action as CSV" },
          { label: "LinkedIn Automation", onClick: () => navigate("/automation/linkedin"), title: "Back to LinkedIn Ads campaigns" },
        ]}
      />

      {o?.settings.paused && (
        <div role="alert" className="mb-4 flex flex-wrap items-start justify-between gap-3 rounded-xl border border-crit-line bg-crit-soft px-4 py-3 text-sm text-crit">
          <div>
            <p className="font-semibold">Paused — nothing will be sent</p>
            <p className="mt-0.5">{o.settings.pauseReason ?? "The run was paused."}</p>
          </div>
          {isAdmin ? (
            <button type="button" className="btn-danger shrink-0" disabled={resume.isPending} onClick={() => resume.mutate()}>
              Resume
            </button>
          ) : (
            <span className="text-xs">An admin can resume.</span>
          )}
        </div>
      )}

      <div className="mb-4 flex flex-wrap items-center gap-3 text-sm">
        <span className="font-medium text-ink">Mode:</span>
        <div className="inline-flex rounded-[10px] border border-line-strong p-0.5" role="group" aria-label="Mode">
          <button
            type="button"
            aria-pressed={o?.settings.mode !== "full_auto"}
            className={`rounded-lg px-3 py-1.5 font-medium ${o?.settings.mode !== "full_auto" ? "bg-accent-soft text-accent-ink" : "text-slate-600 hover:bg-tint"}`}
            disabled={!isAdmin || o?.settings.mode !== "full_auto" || setMode.isPending}
            onClick={() => setMode.mutate("assisted")}
          >
            Assisted
          </button>
          {config.fullAutoAvailable && (
            <button
              type="button"
              aria-pressed={o?.settings.mode === "full_auto"}
              className={`rounded-lg px-3 py-1.5 font-medium ${o?.settings.mode === "full_auto" ? "bg-crit-soft text-crit" : "text-slate-600 hover:bg-tint"}`}
              disabled={o?.settings.mode === "full_auto"}
              onClick={() => setFullAutoOpen(true)}
            >
              Full auto
            </button>
          )}
        </div>
        <span className="text-slate-550">
          {o?.settings.mode === "full_auto"
            ? `Full auto, turned on by ${o.settings.fullAutoConsent?.email ?? "an admin"}.`
            : "A person sends every message on LinkedIn."}
        </span>
      </div>

      {overview.error ? (
        <ErrorNote error={overview.error} />
      ) : !s ? (
        <SkeletonCards count={5} />
      ) : (
        <div className="mb-6 grid gap-3 sm:grid-cols-3 lg:grid-cols-5" aria-label="Today">
          <StatCard label="Sent today" value={n(s.sentToday)} sub={`${count(s.dmToday, "message", "messages")} · ${count(s.requestsToday, "request", "requests")}`} />
          <StatCard
            label="Remaining today"
            value={n(s.remainingToday.dm + s.remainingToday.request)}
            sub={`${n(s.remainingToday.dm)} / ${n(s.caps.dailyDm)} messages · ${n(s.remainingToday.request)} / ${n(s.caps.dailyRequest)} requests`}
          />
          <StatCard label="Requests pending" value={n(s.requestsPending)} sub={`${n(s.requestsThisWeek)} / ${n(s.caps.weeklyRequest)} sent in 7 days`} />
          <StatCard label="Replied" value={n(s.replied)} sub={count(s.contacts, "contact", "contacts")} />
          <StatCard label="Failed" value={n(s.failed)} sub={`${n(s.queued)} queued · ${n(s.waiting)} waiting`} />
        </div>
      )}

      <Tabs tabs={tabs} value={tab} onChange={setTab} idPrefix="li-inbox" ariaLabel="LinkedIn Inbox sections" />
      <div id="li-inbox-panel" role="tabpanel" aria-labelledby={`li-inbox-tab-${tab}`}>
        {tab === "queue" && (o ? <QueueTab overview={o} isAdmin={isAdmin} /> : <Spinner />)}
        {tab === "contacts" && <ContactsTab config={config} importOpen={importOpen} onImportClose={() => setImportOpen(false)} />}
        {tab === "templates" && <TemplatesTab config={config} />}
        {tab === "log" && <LogTab />}
        {tab === "settings" && isAdmin && (o ? <SettingsTab config={config} settings={o.settings} /> : <Spinner />)}
      </div>

      {fullAutoOpen && <FullAutoModal warning={config.fullAutoWarning} onClose={() => setFullAutoOpen(false)} />}
    </div>
  );
}

/** Turning on Full auto: the red warning, an explicit checkbox, and who did it is logged by the API. */
function FullAutoModal({ warning, onClose }: { warning: string; onClose: () => void }) {
  const qc = useQueryClient();
  const [agreed, setAgreed] = useState(false);
  const on = useMutation({
    mutationFn: () => api(`${LINKEDIN_INBOX_API}/mode`, { method: "POST", json: { mode: "full_auto", confirm: agreed }, notify: "Full auto is on" }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ["automation", "linkedin-inbox"] });
      onClose();
    },
  });
  return (
    <Modal open onClose={onClose} title="Turn on Full auto?">
      <div role="alert" className="rounded-xl border border-crit-line bg-crit-soft px-4 py-3 text-sm font-semibold text-crit">
        {warning}
      </div>
      <ul className="mt-4 list-disc space-y-1 pl-5 text-sm text-slate-600">
        <li>A runner on your own computer opens a normal Chrome window. You sign in to LinkedIn there yourself (including two-step verification).</li>
        <li>No LinkedIn password or cookie is asked for, stored or sent to this server.</li>
        <li>The same daily caps, random gap and working hours apply. It stops at the first warning, CAPTCHA, identity check or restriction, and after repeated failures.</li>
        <li>Your email and the time are recorded as the person who turned it on.</li>
      </ul>
      <label className="mt-4 flex items-start gap-2 text-sm text-ink">
        <input type="checkbox" className="mt-0.5" checked={agreed} onChange={(e) => setAgreed(e.target.checked)} />
        I understand LinkedIn may restrict or ban this account, and I accept the risk.
      </label>
      {on.error && (
        <div className="mt-3">
          <ErrorNote error={on.error} />
        </div>
      )}
      <div className="mt-5 flex justify-end gap-2">
        <button type="button" className="btn-ghost" onClick={onClose}>
          Cancel
        </button>
        <button type="button" className="btn-danger" disabled={!agreed || on.isPending} onClick={() => on.mutate()}>
          Turn on Full auto
        </button>
      </div>
    </Modal>
  );
}

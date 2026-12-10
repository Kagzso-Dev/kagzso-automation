import { useState } from "react";
import { Navigate } from "react-router-dom";
import { useAuth } from "../../lib/auth";
import { useAutomationState } from "../../lib/automation";
import { useLinkedInAssistant, type AssistantConfig } from "../../lib/linkedinAssistant";
import { PageHeader } from "../PageHeader";
import { Spinner, Tabs } from "../ui";
import { ContactsTab } from "./ContactsTab";
import { DashboardTab } from "./DashboardTab";
import { FollowUpsTab } from "./FollowUpsTab";
import { LogTab } from "./LogTab";
import { SettingsTab } from "./SettingsTab";
import { TemplatesTab } from "./TemplatesTab";
import { TodayTab } from "./TodayTab";

// Automation → LinkedIn Outreach (/automation/linkedin-assistant). Admins only, and only while ENABLE_AUTOMATION and
// LINKEDIN_OUTREACH_ASSISTANT_ENABLED are on; anyone else (or either flag off) goes to the Dashboard. A manual
// assistant: it never sends anything and never contacts LinkedIn.

export const SENDS_NOTHING = "You send each message yourself on LinkedIn.";

export function LinkedInAssistantGate() {
  const { user } = useAuth();
  const flag = useAutomationState();
  const admin = user?.role === "ADMIN";
  const a = useLinkedInAssistant(!!flag.config && admin);
  if (flag.loading || a.loading) return <Spinner />;
  if (!flag.config || !admin || !a.config) return <Navigate to="/" replace />;
  return <AssistantPage config={a.config} />;
}

type Tab = "today" | "follow-ups" | "contacts" | "templates" | "dashboard" | "log" | "settings";
const TABS: { value: Tab; label: string }[] = [
  { value: "today", label: "Today" },
  { value: "follow-ups", label: "Follow-ups" },
  { value: "contacts", label: "Contacts" },
  { value: "templates", label: "Templates" },
  { value: "dashboard", label: "Dashboard" },
  { value: "log", label: "Log" },
  { value: "settings", label: "Settings" },
];

export function AssistantPage({ config }: { config: AssistantConfig }) {
  const [tab, setTab] = useState<Tab>("today");
  return (
    <div>
      <PageHeader title="LinkedIn Outreach" subtitle="Drafts and a daily to-do list for connection requests and follow-ups. Nothing here sends a message or connects to LinkedIn." />
      <p role="note" className="mb-4 rounded-lg border border-accent/30 bg-accent-soft px-3 py-2 text-sm font-medium text-ink">
        {SENDS_NOTHING} This page only prepares the text, opens the profile in a new tab and records what you did.
      </p>
      <Tabs tabs={TABS} value={tab} onChange={setTab} idPrefix="li-assistant" ariaLabel="LinkedIn Outreach" />
      <div id="li-assistant-panel" role="tabpanel" className="mt-4">
        {tab === "today" && <TodayTab config={config} />}
        {tab === "follow-ups" && <FollowUpsTab config={config} />}
        {tab === "contacts" && <ContactsTab config={config} />}
        {tab === "templates" && <TemplatesTab config={config} />}
        {tab === "dashboard" && <DashboardTab />}
        {tab === "log" && <LogTab />}
        {tab === "settings" && <SettingsTab config={config} />}
      </div>
    </div>
  );
}

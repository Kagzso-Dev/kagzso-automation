import { Navigate, useSearchParams } from "react-router-dom";
import { useAuth } from "../lib/auth";
import { canUseAutomation, useAutomationState } from "../lib/automation";
import { useLinkedInInboxTab } from "../lib/linkedinInboxTab";
import { AutomationPage } from "../components/automation/AutomationPage";
import { InboxView } from "../components/linkedinInbox/InboxView";
import { Spinner, Tabs } from "../components/ui";

// LinkedIn Automation (ENABLE_AUTOMATION): flag off / not admin or editor → Dashboard.
// With ENABLE_LINKEDIN_INBOX on, two tabs under the header: "Campaigns & Ads" (the default — the campaigns page as it
// always was) and "Inbox" (the LinkedIn Inbox). The tab lives in the address (?tab=inbox) so refresh and links work.
// Inbox off: no tabs, the campaigns page exactly as before.

type PageTab = "campaigns" | "inbox";
const PAGE_TABS: { value: PageTab; label: string }[] = [
  { value: "campaigns", label: "Campaigns & Ads" },
  { value: "inbox", label: "Inbox" },
];

export function LinkedInAutomationPage() {
  const { user } = useAuth();
  const flag = useAutomationState();
  const allowed = !!flag.config && canUseAutomation(user?.role);
  const inbox = useLinkedInInboxTab(allowed); // the Inbox switch + LINKEDIN_INBOX_TAB_VISIBLE (hidden = as if the Inbox were off)
  const [params, setParams] = useSearchParams();
  if (flag.loading) return <Spinner />;
  if (!flag.config || !allowed) return <Navigate to="/" replace />;

  // Wait for the Inbox switch (one small cached request) so the tab bar doesn't pop in above the campaigns.
  if (inbox.loading) return <Spinner />;
  // Inbox off (or not reachable): the campaigns page, no tab bar.
  if (!inbox.config) return inbox.hidden && params.has("tab") ? <Navigate to="/automation/linkedin" replace /> : <AutomationPage platform="linkedin" config={flag.config} />;

  const tab: PageTab = params.get("tab") === "inbox" ? "inbox" : "campaigns";
  const pageTabs = (
    <Tabs<PageTab>
      tabs={PAGE_TABS}
      value={tab}
      onChange={(t) => setParams(t === "inbox" ? { tab: "inbox" } : {}, { replace: true })}
      ariaLabel="LinkedIn Automation"
    />
  );
  return tab === "inbox" ? (
    <InboxView config={inbox.config} isAdmin={user?.role === "ADMIN"} pageTabs={pageTabs} />
  ) : (
    <AutomationPage platform="linkedin" config={flag.config} pageTabs={pageTabs} />
  );
}

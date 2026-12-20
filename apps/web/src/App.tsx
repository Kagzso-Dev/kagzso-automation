import { Navigate, Route, Routes, useParams } from "react-router-dom";
import { isAiCallLanguage } from "@dispatch/shared";
import { useAuth } from "./lib/auth";
import { useAiCallsConfig } from "./lib/aiCalls";
import { AiCallLanguageProvider } from "./lib/aiCallLanguage";
import { Spinner } from "./components/ui";
import { t, useUiLanguage } from "./i18n";
import { LanguageRelease } from "./i18n/release";
import { Layout } from "./components/Layout";
import { LoginPage } from "./pages/Login";
import { DashboardPage } from "./pages/Dashboard";
import { InsightsPage } from "./pages/Insights";
import { ContactsPage } from "./pages/Contacts";
import { WhatsAppContactsPage } from "./pages/WhatsAppContacts";
import { WhatsAppTemplatesPage } from "./pages/WhatsAppTemplates";
import { WhatsAppInboxPage } from "./pages/WhatsAppInbox";
import { ListsPage } from "./pages/Lists";
import { ListDetailPage } from "./pages/ListDetail";
import { TemplatesPage } from "./pages/Templates";
import { CallFlowsPage } from "./pages/CallFlows";
import { AiCallCustomersPage } from "./pages/AiCallCustomers";
import { CampaignsPage } from "./pages/Campaigns";
import { CampaignDetailPage } from "./pages/CampaignDetail";
import { SendQueuePage } from "./pages/SendQueue";
import { UploadHistoryPage } from "./pages/UploadHistory";
import { TriggersPage } from "./pages/Triggers";
import { SettingsPage } from "./pages/Settings";
import { DataQualityPage } from "./pages/DataQuality";
import { AiProvidersPage } from "./pages/AiProviders";
import { AiAgentsPage } from "./pages/AiAgents";
import { LinkedInAutomationPage } from "./pages/LinkedInAutomation";
import { InstagramAutomationPage } from "./pages/InstagramAutomation";
import { MetaAdsAutomationPage } from "./pages/MetaAdsAutomation";
import { GoogleAdsAutomationPage } from "./pages/GoogleAdsAutomation";
import { GoogleInsightsAutomationPage } from "./pages/GoogleInsightsAutomation";
import { LinkedInAssistantPage } from "./pages/LinkedInAssistant";
import { WhatsAppFollowUpsPage } from "./pages/WhatsAppFollowUps";
import { EmailFollowUpsPage } from "./pages/EmailFollowUps";
import { MetaInsightsAutomationPage } from "./pages/MetaInsightsAutomation";
import { canSeePath } from "./lib/navAccess";
import type { ReactNode } from "react";

/** A page this role doesn't get (lib/navAccess): a typed-in URL goes to the Dashboard instead. */
function RoleRoute({ path, children }: { path: string; children: ReactNode }) {
  const { user } = useAuth();
  return canSeePath(path, user?.role) ? <>{children}</> : <Navigate to="/" replace />;
}

/**
 * Another language's AI call page (/ta/call-flows, /hi/ai-call-customers, …): only while that
 * language's voice backend is set up and an admin hasn't switched it off (Settings → AI call
 * languages); anything else goes to the Dashboard. English keeps its own addresses.
 */
function LanguageRoute({ children }: { children: ReactNode }) {
  const { lang } = useParams();
  const config = useAiCallsConfig();
  if (config.isLoading) return <Spinner />;
  const on = isAiCallLanguage(lang) && lang !== "en" && (config.data?.languages ?? []).some((l) => l.code === lang && l.enabled);
  if (!on) return <Navigate to="/" replace />;
  // Keyed: switching from one language's page to another's starts the page fresh.
  return (
    <AiCallLanguageProvider key={lang} language={lang}>
      {children}
    </AiCallLanguageProvider>
  );
}

export function App() {
  useUiLanguage(); // a new display language redraws every page from here
  const { user, loading } = useAuth();

  if (loading) {
    return <div className="grid min-h-screen place-items-center text-sm text-slate-550">{t("common.loading")}</div>;
  }

  if (!user) {
    return (
      <Routes>
        <Route path="/login" element={<LoginPage />} />
        <Route path="*" element={<Navigate to="/login" replace />} />
      </Routes>
    );
  }

  return (
    <Layout>
      <LanguageRelease /> {/* only admins have the other languages until they are released */}
      <Routes>
        <Route path="/" element={<DashboardPage />} />
        <Route path="/data-quality" element={<RoleRoute path="/data-quality"><DataQualityPage /></RoleRoute>} />
        <Route path="/admin/ai-providers" element={<RoleRoute path="/admin/ai-providers"><AiProvidersPage /></RoleRoute>} />
        <Route path="/insights" element={<InsightsPage />} />
        <Route path="/contacts" element={<ContactsPage />} />
        <Route path="/whatsapp-contacts" element={<WhatsAppContactsPage />} />
        <Route path="/whatsapp-templates" element={<RoleRoute path="/whatsapp-templates"><WhatsAppTemplatesPage /></RoleRoute>} />
        <Route path="/whatsapp-inbox" element={<WhatsAppInboxPage />} />
        <Route path="/interested-leads" element={<Navigate to="/whatsapp-followups" replace />} /> {/* the old Interested leads page: now WhatsApp follow-ups */}
        <Route path="/whatsapp-followups" element={<WhatsAppFollowUpsPage />} /> {/* Call follow-ups (migrations 0053-0055): admins + editors */}
        <Route path="/whatsapp-followups/preview" element={<Navigate to="/whatsapp-followups" replace />} /> {/* the redesign's old preview address */}
        <Route path="/:lang/whatsapp-followups" element={<LanguageRoute><WhatsAppFollowUpsPage /></LanguageRoute>} />
        <Route path="/email-followups" element={<EmailFollowUpsPage />} /> {/* migration 0063: admins + editors */}
        <Route path="/:lang/email-followups" element={<LanguageRoute><EmailFollowUpsPage /></LanguageRoute>} />
        <Route path="/lists" element={<ListsPage />} />
        <Route path="/lists/:id" element={<ListDetailPage />} />
        <Route path="/templates" element={<RoleRoute path="/templates"><TemplatesPage /></RoleRoute>} />
        <Route path="/ai-call-customers" element={<AiCallCustomersPage />} />
        <Route path="/call-flows" element={<RoleRoute path="/call-flows"><CallFlowsPage /></RoleRoute>} />
        <Route path="/:lang/ai-call-customers" element={<LanguageRoute><AiCallCustomersPage /></LanguageRoute>} />
        <Route path="/:lang/call-flows" element={<LanguageRoute><RoleRoute path="/call-flows"><CallFlowsPage /></RoleRoute></LanguageRoute>} />
        <Route path="/ai-agents" element={<RoleRoute path="/ai-agents"><AiAgentsPage /></RoleRoute>} />
        <Route path="/:lang/ai-agents" element={<LanguageRoute><RoleRoute path="/ai-agents"><AiAgentsPage /></RoleRoute></LanguageRoute>} />
        <Route path="/campaigns" element={<CampaignsPage />} />
        <Route path="/campaigns/:id" element={<CampaignDetailPage />} />
        <Route path="/send-queue" element={<SendQueuePage />} />
        <Route path="/upload-history" element={<UploadHistoryPage />} /> {/* "Not available" unless ENABLE_IMPORT_FILTER_STEP */}
        <Route path="/triggers" element={<TriggersPage />} />
        <Route path="/automation/linkedin" element={<LinkedInAutomationPage />} /> {/* Dashboard unless ENABLE_AUTOMATION (admins, editors) */}
        <Route path="/automation/linkedin-inbox" element={<Navigate to="/automation/linkedin?tab=inbox" replace />} /> {/* old LinkedIn Inbox address → the Inbox tab */}
        <Route path="/automation/instagram" element={<InstagramAutomationPage />} />
        <Route path="/automation/meta-ads" element={<MetaAdsAutomationPage />} /> {/* Dashboard unless ENABLE_AUTOMATION + ENABLE_META_ADS_PAGE (admins) */}
        <Route path="/automation/google-ads" element={<GoogleAdsAutomationPage />} /> {/* Dashboard unless ENABLE_AUTOMATION + ENABLE_GOOGLE_ADS (admins) */}
        <Route path="/automation/google-ads/insights" element={<GoogleInsightsAutomationPage />} /> {/* read-only; Dashboard unless ENABLE_AUTOMATION + ENABLE_GOOGLE_ADS + ENABLE_GOOGLE_ADS_INSIGHTS (admins) */}
        <Route path="/automation/linkedin-assistant" element={<LinkedInAssistantPage />} />
        <Route path="/automation/meta-ads/insights" element={<MetaInsightsAutomationPage />} /> {/* read-only; Dashboard unless ENABLE_AUTOMATION + ENABLE_META_ADS_PAGE + ENABLE_META_INSIGHTS (admins) */}
        <Route path="/settings" element={<SettingsPage />} />
        <Route path="/login" element={<Navigate to="/" replace />} />
        <Route path="*" element={<Navigate to="/" replace />} />
      </Routes>
    </Layout>
  );
}

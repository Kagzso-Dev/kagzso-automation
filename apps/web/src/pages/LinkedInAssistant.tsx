import { LinkedInAssistantGate } from "../components/linkedinAssistant/AssistantPage";

// LinkedIn Outreach (ENABLE_AUTOMATION + LINKEDIN_OUTREACH_ASSISTANT_ENABLED): a manual assistant. Flag off / not an
// admin → Dashboard.
export function LinkedInAssistantPage() {
  return <LinkedInAssistantGate />;
}

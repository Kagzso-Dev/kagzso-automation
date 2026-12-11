import { InterestedLeadsPage } from "../components/interestedLeads/InterestedLeadsPage";
import { useAiCallLanguage } from "../lib/aiCallLanguage";

// WhatsApp follow-ups (Call follow-ups Phase A): /whatsapp-followups (English) and /<lang>/whatsapp-followups, one per
// Calls section. Admins and editors (editors view only). The old /interested-leads address redirects here.
export function WhatsAppFollowUpsPage() {
  const language = useAiCallLanguage();
  return <InterestedLeadsPage key={language} language={language} />;
}

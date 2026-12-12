import type { ReactNode } from "react";
import {
  LayoutDashboard,
  ShieldCheck,
  FileText,
  MessageSquareText,
  Inbox,
  Phone,
  Workflow,
  Bot,
  Send,
  History,
  Cpu,
  SlidersHorizontal,
  type LucideIcon,
} from "lucide-react";
import { CHANNEL_MARK } from "./automation/BrandIcons";

// Sidebar menu icons: a 22x22 coloured rounded square with a white 14px mark inside (same look as the
// LinkedIn / Instagram Automation marks). Looked up by the menu item's label in Layout; any label not listed
// here keeps its icon from components/icons.tsx.

const Badge = ({ color, children }: { color: string; children: ReactNode }) => (
  <span
    aria-hidden="true"
    style={{ background: color, width: 22, height: 22, borderRadius: 6, display: "inline-grid", placeItems: "center", flexShrink: 0 }}
  >
    {children}
  </span>
);

const L = (Icon: LucideIcon, color: string) => () => (
  <Badge color={color}>
    <Icon size={14} color="#fff" strokeWidth={2} />
  </Badge>
);

const Gmail = () => (
  <Badge color={CHANNEL_MARK.mail.color}>
    <svg width="14" height="14" viewBox="0 0 24 24" fill="#fff">
      <path d={CHANNEL_MARK.mail.path} />
    </svg>
  </Badge>
);

const WhatsApp = () => (
  <Badge color={CHANNEL_MARK.whatsapp.color}>
    <svg width="14" height="14" viewBox="0 0 24 24" fill="#fff">
      <path d={CHANNEL_MARK.whatsapp.path} />
    </svg>
  </Badge>
);

export const sidebarIcons: Record<string, () => JSX.Element> = {
  "Dashboard": L(LayoutDashboard, "#4F46E5"),
  "Data Quality": L(ShieldCheck, "#059669"),
  "Email Contacts": Gmail,
  "Email Templates": L(FileText, "#F97316"),
  "WhatsApp Contacts": WhatsApp,
  "WhatsApp Templates": L(MessageSquareText, "#128C7E"),
  "WhatsApp Inbox": L(Inbox, "#075E54"),
  "Voicecall Contact": L(Phone, "#0891B2"),
  "Voice Call Flows": L(Workflow, "#0284C7"),
  "AI Agents": L(Bot, "#7C3AED"),
  "Send Queue": L(Send, "#0EA5E9"),
  "Upload History": L(History, "#9333EA"),
  "AI Providers": L(Cpu, "#DB2777"),
  "Settings": L(SlidersHorizontal, "#475569"),
};

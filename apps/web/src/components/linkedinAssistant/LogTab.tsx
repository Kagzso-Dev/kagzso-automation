import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { api } from "../../lib/api";
import { LINKEDIN_ASSISTANT_API, STATUS_LABEL, type AssistantEvent, type ContactStatus } from "../../lib/linkedinAssistant";
import { EmptyState, ErrorNote, Spinner, Table } from "../ui";

// Log: every status change and every edit — who, when, which contact.

const ACTION: Record<string, string> = {
  sent: "Sent",
  accepted: "Accepted",
  replied: "Replied",
  whatsapp: "Moved to WhatsApp",
  not_interested: "Not interested",
  skip: "Skipped (today)",
  follow_up: "Follow-up sent",
  no_response: "No response",
  reopened: "Reopened",
  dnc_removed: "Taken off do-not-contact",
  contacts_added: "Contacts added",
  contact_edited: "Contact edited",
  template_created: "Template created",
  template_updated: "Template edited",
  template_deleted: "Template deleted",
  settings_saved: "Settings saved",
};
const status = (s: string | null) => (s ? STATUS_LABEL[s as ContactStatus] ?? s : "");

export function LogTab() {
  const [page, setPage] = useState(1);
  const pageSize = 50;
  const q = useQuery({
    queryKey: ["automation", "linkedin-assistant", "events", page],
    queryFn: () => api<{ total: number; items: AssistantEvent[] }>(`${LINKEDIN_ASSISTANT_API}/events?page=${page}&pageSize=${pageSize}`),
  });
  if (q.isLoading) return <Spinner />;
  if (q.error) return <ErrorNote error={q.error} />;
  const d = q.data!;
  if (!d.items.length) return <EmptyState title="Nothing logged yet">Every button you press, and every edit, is recorded here.</EmptyState>;
  return (
    <div className="space-y-3">
      <Table head={["When", "Who", "Contact", "What", "Status", "Detail"]}>
        {d.items.map((e) => (
          <tr key={e.id} className="border-b border-line/60">
            <td className="whitespace-nowrap px-4 py-2 text-slate-600">{new Date(e.createdAt).toLocaleString()}</td>
            <td className="px-4 py-2 text-slate-600">{e.userEmail ?? "—"}</td>
            <td className="px-4 py-2 text-ink">{e.contactName ?? "—"}</td>
            <td className="px-4 py-2">{ACTION[e.action] ?? e.action}</td>
            <td className="px-4 py-2 text-xs text-slate-550">{e.fromStatus && e.toStatus && e.fromStatus !== e.toStatus ? `${status(e.fromStatus)} → ${status(e.toStatus)}` : status(e.toStatus)}</td>
            <td className="px-4 py-2 text-xs text-slate-550">{e.detail ?? ""}</td>
          </tr>
        ))}
      </Table>
      <div className="flex items-center justify-between text-xs text-slate-550">
        <span>{d.total} entries</span>
        <span className="flex gap-2">
          <button type="button" className="btn-ghost" disabled={page <= 1} onClick={() => setPage((p) => p - 1)}>Previous</button>
          <button type="button" className="btn-ghost" disabled={page * pageSize >= d.total} onClick={() => setPage((p) => p + 1)}>Next</button>
        </span>
      </div>
    </div>
  );
}

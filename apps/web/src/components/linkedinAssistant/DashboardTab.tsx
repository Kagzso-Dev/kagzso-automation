import { useQuery } from "@tanstack/react-query";
import { api } from "../../lib/api";
import { LINKEDIN_ASSISTANT_API, type DashboardView } from "../../lib/linkedinAssistant";
import { EmptyState, ErrorNote, SkeletonCards, Table } from "../ui";
import { StatCard } from "./parts";
import { GoalBar } from "./TodayTab";

// Dashboard: totals (from what the admin recorded with the buttons) and acceptance / reply rates per template.

const pct = (v: number | null) => (v === null ? "—" : `${v}%`);

export function DashboardTab() {
  const q = useQuery({ queryKey: ["automation", "linkedin-assistant", "dashboard"], queryFn: () => api<DashboardView>(`${LINKEDIN_ASSISTANT_API}/dashboard`) });
  if (q.isLoading) return <SkeletonCards count={4} />;
  if (q.error) return <ErrorNote error={q.error} />;
  const d = q.data!;
  const t = d.totals;
  return (
    <div className="space-y-4">
      <GoalBar sent={d.today.sent} goal={d.today.goal} />
      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <StatCard label="Sent" value={t.sent} sub={`${t.waiting} not contacted yet`} />
        <StatCard label="Accepted" value={t.accepted} sub={`Acceptance ${pct(t.acceptanceRate)}`} />
        <StatCard label="Replied" value={t.replied} sub={`Reply rate ${pct(t.replyRate)}`} />
        <StatCard label="Moved to WhatsApp" value={t.whatsapp} sub={`${t.notInterested} not interested · ${t.doNotContact} do not contact`} />
      </div>
      {!d.byTemplate.length ? (
        <EmptyState title="No results yet">Rates per template appear once you mark people “Sent”.</EmptyState>
      ) : (
        <Table head={["Template", "Sent", "Accepted", "Replied", "WhatsApp", "Acceptance", "Reply rate"]}>
          {d.byTemplate.map((r) => (
            <tr key={r.templateId ?? "none"} className="border-b border-line/60">
              <td className="px-4 py-2 font-medium text-ink">{r.name}</td>
              <td className="px-4 py-2 tabular-nums">{r.sent}</td>
              <td className="px-4 py-2 tabular-nums">{r.accepted}</td>
              <td className="px-4 py-2 tabular-nums">{r.replied}</td>
              <td className="px-4 py-2 tabular-nums">{r.whatsapp}</td>
              <td className="px-4 py-2 tabular-nums">{pct(r.acceptanceRate)}</td>
              <td className="px-4 py-2 tabular-nums">{pct(r.replyRate)}</td>
            </tr>
          ))}
        </Table>
      )}
      <p className="text-xs text-slate-550">Counts come only from the buttons you press here; nothing is read from LinkedIn.</p>
    </div>
  );
}

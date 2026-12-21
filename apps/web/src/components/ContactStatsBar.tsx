import { useEffect, type ReactNode } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { formatClockIn, formatDateKey, formatNextRun, timezoneLabel, type ContactStats, type ContactStatsChannel } from "@dispatch/shared";
import { api } from "../lib/api";
import { contactStatsQuery, refreshContactStats } from "../lib/contactStats";
import { countdown, useNow } from "./SendScheduleCard";
import { Skeleton } from "./ui";

function StatCard({ label, value, sub }: { label: string; value: ReactNode; sub?: ReactNode }) {
  return (
    <div className="rounded-xl border border-line/70 bg-surface p-4 shadow-card">
      <div className="text-[11px] font-semibold uppercase tracking-[0.06em] text-slate-550">{label}</div>
      <div className="mt-1 text-2xl font-semibold tabular-nums text-ink">{value}</div>
      {sub ? <div className="mt-0.5 text-xs text-slate-550">{sub}</div> : null}
    </div>
  );
}

const DASH = "—";

/** Only a well-formed answer is shown; anything else falls back to "—" (never crashes the page). */
function isContactStats(v: unknown): v is ContactStats {
  const s = v as Partial<ContactStats> | null;
  return !!s && typeof s.total === "number" && typeof s.sentToday === "number" && typeof s.nextRun?.state === "string";
}

/** The Next run card's value and line under it. */
function nextRunText(s: ContactStats, now: Date): { value: ReactNode; sub: ReactNode } {
  const n = s.nextRun;
  switch (n.state) {
    case "off":
      return { value: DASH, sub: "Scheduled sending is off" };
    case "none":
      return { value: DASH, sub: "Save a schedule first" };
    case "paused":
      return { value: <span className="text-slate-550">Paused</span>, sub: "Resume to run on schedule" };
    case "running":
    case "open_now":
      // Same words as the schedule card's summary ("Running now (window open until 9:00 AM)").
      return {
        value: <span className="text-accent-ink">Running now</span>,
        sub: n.endsAt ? `window open until ${formatClockIn(new Date(n.endsAt), s.timezone)}` : undefined,
      };
    case "scheduled": {
      const at = new Date(n.at ?? 0);
      return { value: countdown(at.getTime() - now.getTime()), sub: formatNextRun(at, s.timezone, now) };
    }
    case "completed":
      return {
        value: <span className="text-slate-550">Completed</span>,
        sub: n.endDate ? `End date ${formatDateKey(n.endDate)} has passed` : "The end date has passed",
      };
    default:
      return { value: DASH, sub: "This schedule never runs: check its days" };
  }
}

/**
 * Refreshes this channel's stats whenever the page's list is invalidated: after an add, edit, delete, bulk action,
 * import or call, wherever in the app that happens. A search or filter change only fetches another list page
 * (nothing is invalidated), so it never refreshes the stats.
 */
function useFollowList(channel: ContactStatsChannel, listKey: string) {
  const qc = useQueryClient();
  useEffect(() => {
    let pending = false;
    return qc.getQueryCache().subscribe((event) => {
      if (event.type !== "updated" || event.action.type !== "invalidate") return;
      if (event.query.queryKey[0] !== listKey || pending) return;
      pending = true; // several cached list pages invalidate together: one refresh is enough
      queueMicrotask(() => {
        pending = false;
        refreshContactStats(qc, channel);
      });
    });
  }, [qc, channel, listKey]);
}

/**
 * Four cards above a Contacts page's table: total contacts, pending for the schedule's template, sent today, next run.
 * Every number comes from GET /api/contacts/stats?channel=… and counts this channel's contacts only. The list's search
 * and status filter are not part of this query, so they never change it. `listKey` = the first part of the page's list
 * query key ("contacts", "whatsapp-contacts", "ai-call-customers").
 */
export function ContactStatsBar({ channel, listKey }: { channel: ContactStatsChannel; listKey: string }) {
  useFollowList(channel, listKey);
  const q = useQuery({
    queryKey: contactStatsQuery(channel),
    queryFn: () => api<ContactStats>(`/api/contacts/stats?channel=${encodeURIComponent(channel)}`),
    // Picks up sends (manual, scheduled, other tabs): faster while a run is going.
    refetchInterval: (query) => (query.state.data?.nextRun?.state === "running" ? 15_000 : 30_000),
    retry: 1,
  });
  const now = useNow(1000);

  if (q.isLoading) {
    return (
      <div className={`mb-4 grid grid-cols-2 gap-3 ${channel === "email" ? "lg:grid-cols-5" : "lg:grid-cols-4"}`} role="status" aria-label="Loading contact stats">
        {Array.from({ length: channel === "email" ? 5 : 4 }).map((_, i) => (
          <div key={i} className="rounded-xl border border-line/70 bg-surface p-4 shadow-card">
            <Skeleton className="h-3 w-24" />
            <Skeleton className="mt-3 h-7 w-16" />
          </div>
        ))}
      </div>
    );
  }

  const s = isContactStats(q.data) ? q.data : null;
  if (!s) {
    // Error fallback: the cards stay, each showing "—".
    return (
      <div className={`mb-4 grid grid-cols-2 gap-3 ${channel === "email" ? "lg:grid-cols-5" : "lg:grid-cols-4"}`} title="Could not load the stats">
        <StatCard label="Total contacts" value={DASH} sub="Could not load" />
        <StatCard label="Pending for this template" value={DASH} />
        <StatCard label="Sent today" value={DASH} />
        {channel === "email" && <StatCard label="Remaining today" value={DASH} />}
        <StatCard label="Next run" value={DASH} />
      </div>
    );
  }

  const next = nextRunText(s, now);
  const scheduleOff = s.nextRun.state === "off";
  // Email with a daily limit: "Sent today 12 / 50" (this schedule's sends) + a bar, and "Remaining today".
  const daily = channel === "email" ? (s.daily ?? null) : null;
  const limited = daily?.limit != null ? daily : null;
  return (
    <div
      className={`mb-4 grid grid-cols-2 gap-3 ${channel === "email" ? "lg:grid-cols-5" : "lg:grid-cols-4"}`}
      data-testid="contact-stats"
      data-channel={channel}
    >
      <StatCard
        label="Total contacts"
        value={s.total.toLocaleString()}
        sub={s.archived ? `${s.archived.toLocaleString()} in ${channel === "email" || channel === "whatsapp" ? "Restore" : "Call completed"}` : undefined}
      />
      <StatCard
        label="Pending for this template"
        value={s.pending == null ? DASH : s.pending.toLocaleString()}
        sub={scheduleOff ? "Scheduled sending is off" : s.pending == null ? "Save a schedule first" : "not sent this template yet"}
      />
      {limited ? (
        <StatCard
          label="Sent today"
          value={
            <span>
              {limited.sentToday.toLocaleString()} <span className="text-base font-medium text-slate-550">/ {limited.limit!.toLocaleString()}</span>
            </span>
          }
          sub={
            <>
              <span
                className="mb-1 mt-1 block h-1.5 w-full overflow-hidden rounded-full bg-surface-muted"
                role="progressbar"
                aria-label="Sent today by the schedule"
                aria-valuemin={0}
                aria-valuemax={limited.limit!}
                aria-valuenow={Math.min(limited.sentToday, limited.limit!)}
              >
                <span
                  className={`block h-full rounded-full ${limited.sentToday >= limited.limit! ? "bg-ok" : "bg-accent"}`}
                  style={{ width: `${Math.min(100, Math.round((limited.sentToday / Math.max(1, limited.limit!)) * 100))}%` }}
                />
              </span>
              by the schedule{limited.warmingUp ? " (warming up)" : ""} · {s.sentToday.toLocaleString()} in all · {timezoneLabel(s.timezone)} day
            </>
          }
        />
      ) : (
        <StatCard
          label="Sent today"
          value={s.sentToday.toLocaleString()}
          sub={`${(s.scheduledSentToday ?? 0).toLocaleString()} by the schedule · ${timezoneLabel(s.timezone)} day`}
        />
      )}
      {channel === "email" && (
        <StatCard
          label="Remaining today"
          value={limited ? limited.remaining!.toLocaleString() : DASH}
          sub={
            scheduleOff
              ? "Scheduled sending is off"
              : limited
                ? limited.remaining === 0
                  ? "Daily limit reached: continues tomorrow"
                  : `of the daily limit (${limited.limit!.toLocaleString()})`
                : daily
                  ? "No daily limit set"
                  : "Save a schedule first"
          }
        />
      )}
      <StatCard label="Next run" value={next.value} sub={next.sub} />
    </div>
  );
}

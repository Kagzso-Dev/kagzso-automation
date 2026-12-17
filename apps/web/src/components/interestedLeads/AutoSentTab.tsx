// WhatsApp follow-ups → Auto-sent (Phase D, 0061; admins and editors). Every lead Full auto picked: what it decided
// (Sent, Test mode: not sent, Held for review with the rule, Waiting, Failed, Interrupted), the message's result, and a
// person's feedback on a sent one: Good, Wrong lead (the existing flag + opt-out list) or Add to opt-out. The counters
// and warnings above (paused, false-positive share, opt-outs in 24 h). Numbers are masked unless the reader is an admin
// (list and CSV). GET /auto, GET /auto.csv, POST /auto/:id/feedback.

import { useState } from "react";
import { keepPreviousData, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api, apiResponse } from "../../lib/api";
import {
  AUTO_FEEDBACK_LABEL,
  AUTO_STATE_LABEL,
  INTERESTED_LEADS_API,
  INTERESTED_LEADS_KEY,
  RESULT_LABEL,
  type AutoFeedback,
  type AutoRow,
  type AutoState,
  type AutoSummary,
  type SendResult,
} from "../../lib/interestedLeads";
import { useConfirm } from "../confirm";
import { useToast } from "../toast";
import { Badge, EmptyState, ErrorNote, Spinner, Table, type BadgeTone } from "../ui";
import { ListSearch, NoSearchResults, useListSearch } from "../ListSearch";

const TONE: Record<AutoState, BadgeTone> = { waiting: "accent", claimed: "accent", sent: "ok", review: "warn", test_skipped: "neutral", failed: "crit", interrupted: "crit" };
const when = (d: string | null | undefined) => (d ? new Date(d).toLocaleString() : "—");
const PAGE_SIZE = 25;

async function downloadCsv(state: string, onError: (err: unknown) => void) {
  try {
    const res = await apiResponse(`${INTERESTED_LEADS_API}/auto.csv${state ? `?state=${state}` : ""}`);
    if (!res.ok) throw new Error(`Export failed (${res.status})`);
    const url = URL.createObjectURL(await res.blob());
    const a = document.createElement("a");
    a.href = url;
    a.download = `auto-sent-${new Date().toISOString().slice(0, 10)}.csv`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
  } catch (err) {
    onError(err);
  }
}

export function AutoSentTab({ canFlag }: { canFlag: boolean }) {
  const qc = useQueryClient();
  const toast = useToast();
  const confirm = useConfirm();
  const [state, setState] = useState<"" | AutoState>("");
  const [page, setPage] = useState(1);
  // The search box: the lead's name, business or phone, over every row (the API searches); a new search → page 1.
  const search = useListSearch(() => setPage(1));
  const term = search.term;
  const q = useQuery({
    queryKey: [...INTERESTED_LEADS_KEY, "auto", state, page, term],
    queryFn: () =>
      api<{ total: number; items: AutoRow[]; summary: AutoSummary }>(
        `${INTERESTED_LEADS_API}/auto?page=${page}&pageSize=${PAGE_SIZE}${state ? `&state=${state}` : ""}${term ? `&search=${encodeURIComponent(term)}` : ""}`,
      ),
    placeholderData: keepPreviousData,
  });
  const feedback = useMutation({
    mutationFn: (b: { id: string; feedback: AutoFeedback }) =>
      api<AutoRow>(`${INTERESTED_LEADS_API}/auto/${b.id}/feedback`, { method: "POST", json: { feedback: b.feedback }, notify: `Marked: ${AUTO_FEEDBACK_LABEL[b.feedback]}` }),
    onSettled: () => void qc.invalidateQueries({ queryKey: INTERESTED_LEADS_KEY }),
  });
  const give = async (r: AutoRow, f: AutoFeedback) => {
    if (f !== "good") {
      const ok = await confirm({
        title: f === "wrong_lead" ? "Mark as a wrong lead?" : "Add this number to the opt-out list?",
        body:
          f === "wrong_lead"
            ? "Counts as a false positive of Full auto, and the number goes on the opt-out list (no more follow-ups)."
            : "The number gets no more WhatsApp follow-ups from this feature, in every language. It counts toward Full auto's opt-out pause.",
        confirmText: f === "wrong_lead" ? "Wrong lead" : "Add to opt-out",
        tone: "danger",
      });
      if (!ok) return;
    }
    feedback.mutate({ id: r.id, feedback: f });
  };
  const d = q.data;
  const sum = d?.summary;
  return (
    <div className="space-y-3" data-testid="il-auto">
      <p className="text-sm text-slate-600">
        Every lead Full auto picked, and what it did. Check the sent ones: mark each <strong>Good</strong>, <strong>Wrong lead</strong> or <strong>Add to opt-out</strong> — this is how Full
        auto's mistakes are measured.
      </p>
      {sum ? (
        <div className="space-y-2" data-testid="il-auto-summary">
          {sum.warnings.map((w) => (
            <p key={w} role="alert" className="rounded-lg border border-crit-line bg-crit-soft/40 px-3 py-2 text-sm text-ink">
              {w}
            </p>
          ))}
          <p className="text-sm text-ink">
            Today: <strong>{sum.today.sent}</strong> sent (cap {sum.autoDailyCap}) · {sum.today.testSkipped} not sent (test mode) · {sum.today.review} held for review · {sum.today.failed} failed · {sum.waiting}{" "}
            waiting{sum.interrupted ? ` · ${sum.interrupted} interrupted` : ""}. Test mode: <strong>{sum.testMode ? "on" : "off"}</strong>.
          </p>
          <p className="text-xs text-slate-600">
            Wrong lead: {sum.falsePositive.sent ? `${sum.falsePositive.pct.toFixed(1)}% (${sum.falsePositive.wrongLead} of ${sum.falsePositive.sent} sent)` : "nothing sent yet"} · Opt-outs in 24 h:{" "}
            {sum.optOut24h.sent ? `${sum.optOut24h.pct.toFixed(1)}% (${sum.optOut24h.optedOut} of ${sum.optOut24h.sent})` : "nothing sent"}
          </p>
        </div>
      ) : null}
      <div className="flex flex-wrap items-end gap-3">
        <div>
          <label className="label" htmlFor="il-auto-state">
            Outcome
          </label>
          <select
            id="il-auto-state"
            className="input max-w-xs"
            value={state}
            onChange={(e) => {
              setState(e.target.value as "" | AutoState);
              setPage(1);
            }}
          >
            <option value="">Any</option>
            {(Object.keys(AUTO_STATE_LABEL) as AutoState[]).map((s) => (
              <option key={s} value={s}>
                {AUTO_STATE_LABEL[s]}
              </option>
            ))}
          </select>
        </div>
        <button type="button" className="btn-ghost" onClick={() => void downloadCsv(state, (err) => toast.fromError(err, "Export failed"))}>
          Export CSV
        </button>
        <ListSearch value={search.text} onChange={search.setText} label="Search auto-sent leads" placeholder="Search name, business or phone" />
      </div>
      {feedback.error ? <ErrorNote error={feedback.error} /> : null}
      {q.isLoading ? (
        <Spinner />
      ) : q.error ? (
        <ErrorNote error={q.error} />
      ) : !d?.items.length && term ? (
        <NoSearchResults card term={term} onClear={() => search.setText("")}>
          {state ? " with this outcome." : "."}
        </NoSearchResults>
      ) : !d?.items.length ? (
        <EmptyState title="Full auto has not picked a lead yet">Leads Full auto sends, holds or skips in test mode show up here.</EmptyState>
      ) : (
        <>
          <Table head={["When", "Contact", "Industry / template", "Confidence", "Outcome", "Result", "Feedback"]}>
            {d.items.map((r) => (
              <tr key={r.id} className="border-b border-line/60 align-top" data-testid="il-auto-row">
                <td className="whitespace-nowrap px-4 py-2 text-xs text-slate-600">{when(r.claimedAt)}</td>
                <td className="px-4 py-2">
                  <div className="font-medium text-ink">{r.customerName ?? "—"}</div>
                  <div className="text-xs text-slate-600">{r.phone ?? "—"}</div>
                </td>
                <td className="px-4 py-2 text-xs">
                  {r.industry ?? "—"}
                  <div className="text-slate-600">
                    {r.template ?? ""}
                    {r.listing ? ` · ${r.listing}` : ""}
                  </div>
                </td>
                <td className="whitespace-nowrap px-4 py-2 text-xs tabular-nums">
                  {r.confidence != null ? r.confidence.toFixed(2) : "—"} / {r.threshold.toFixed(2)}
                </td>
                <td className="px-4 py-2 text-xs">
                  <Badge tone={TONE[r.state]}>{AUTO_STATE_LABEL[r.state]}</Badge>
                  {r.reason ? <div className="mt-1 max-w-xs text-slate-600">{r.reason}</div> : null}
                  {r.state === "waiting" && r.waitUntil ? <div className="text-slate-550">until {when(r.waitUntil)}</div> : null}
                </td>
                <td className="px-4 py-2 text-xs">{r.result ? (RESULT_LABEL[r.result as SendResult] ?? r.result) : "—"}</td>
                <td className="whitespace-nowrap px-4 py-2 text-xs">
                  {r.feedback ? (
                    <span>
                      {AUTO_FEEDBACK_LABEL[r.feedback]}
                      {r.feedbackByEmail ? <span className="text-slate-550"> · {r.feedbackByEmail}</span> : null}
                    </span>
                  ) : r.state === "sent" && canFlag ? (
                    <span className="flex gap-1">
                      {(["good", "wrong_lead", "opted_out"] as AutoFeedback[]).map((f) => (
                        <button key={f} type="button" className="btn-ghost px-2 py-1 text-xs" disabled={feedback.isPending} onClick={() => void give(r, f)}>
                          {f === "opted_out" ? "Add to opt-out" : AUTO_FEEDBACK_LABEL[f]}
                        </button>
                      ))}
                    </span>
                  ) : (
                    "—"
                  )}
                </td>
              </tr>
            ))}
          </Table>
          {d.total > PAGE_SIZE ? (
            <div className="flex items-center justify-end gap-2 text-sm">
              <button type="button" className="btn-ghost" disabled={page <= 1} onClick={() => setPage((p) => p - 1)}>
                Previous
              </button>
              <span className="tabular-nums text-slate-600">
                Page {page} of {Math.ceil(d.total / PAGE_SIZE)}
              </span>
              <button type="button" className="btn-ghost" disabled={page * PAGE_SIZE >= d.total} onClick={() => setPage((p) => p + 1)}>
                Next
              </button>
            </div>
          ) : null}
        </>
      )}
    </div>
  );
}

// WhatsApp follow-ups, with a call stage picked (migration 0067): the Voicecall customers who have that stage now, and "Add to
// follow-ups" (admins) for those whose call was not read. The AI reads the call (one request each, said before adding), then a
// person can send. Added ones are never sent automatically. Who can't be added is listed with the reason.

import { UserPlus } from "lucide-react";
import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { AiCallStage } from "@dispatch/shared";
import { t } from "../../i18n";
import { formatCount } from "../../i18n/format";
import { api } from "../../lib/api";
import { INTERESTED_LEADS_API, INTERESTED_LEADS_KEY } from "../../lib/interestedLeads";
import { useConfirm } from "../confirm";
import { useToast } from "../toast";
import { ErrorNote, Spinner } from "../ui";
import { ALL, fmtWhen, stageName, type StageFilter } from "./leads";
import { Pagination } from "./LeadsTab";

const ADD_MAX = 200; // the API's limit

type NotAddable = "nobody_spoke" | "hung_up" | "wrong_person" | "calling" | "no_call" | "no_result" | "in_followups" | "deleted" | "do_not_contact";
export interface StageCustomer {
  id: string;
  customerName: string | null;
  phone: string;
  businessName: string | null;
  language: string;
  stage: AiCallStage;
  /** The stage the last finished call ended in. */
  callStage: AiCallStage | null;
  callDate: string | null;
  /** Why it can't be added; null = it can. */
  why: NotAddable | null;
}
interface AddResult {
  added: number;
  refused: number;
  aiRequests: number;
}

const TH = "px-2.5 py-2 text-left text-xs font-semibold text-slate-550";

export function StageCustomers({ stage, language, search, canAdd }: { stage: StageFilter; language: string; search: string; canAdd: boolean }) {
  const qc = useQueryClient();
  const toast = useToast();
  const confirm = useConfirm();
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(10);
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const q = useQuery({
    queryKey: [...INTERESTED_LEADS_KEY, "stage-customers", stage, language, search, page, pageSize],
    queryFn: () =>
      api<{ total: number; items: StageCustomer[] }>(
        `${INTERESTED_LEADS_API}/stage-customers?stage=${stage}${language === ALL ? "" : `&language=${encodeURIComponent(language)}`}&page=${page}&pageSize=${pageSize}${search ? `&search=${encodeURIComponent(search)}` : ""}`,
      ),
    placeholderData: (before) => before,
  });
  const post = (ids: string[], dryRun: boolean) => api<AddResult>(`${INTERESTED_LEADS_API}/stage-customers/add`, { method: "POST", json: { ids, ...(dryRun ? { dryRun } : {}) }, notify: false });
  // First the API's count (nothing is written, the AI is not asked), then the question, then the adding.
  const add = useMutation({
    mutationFn: async (ids: string[]) => {
      const plan = await post(ids, true);
      if (!plan.added) {
        toast.error(t("stages.customers.cantAdd"));
        return null;
      }
      const yes = await confirm({
        title: t("stages.customers.askTitle", { count: plan.added }),
        body: [t("stages.customers.askBody", { count: plan.aiRequests }), plan.refused ? t("stages.customers.askRefused", { value: formatCount(plan.refused) }) : ""].filter(Boolean).join(" "),
        confirmText: t("stages.customers.add"),
      });
      return yes ? post(ids, false) : null;
    },
    onSuccess: (r) => {
      if (!r) return;
      setPicked(new Set());
      if (r.added) toast.success(t("stages.customers.added", { count: r.added }));
      else toast.error(t("stages.customers.cantAdd"));
      void qc.invalidateQueries({ queryKey: INTERESTED_LEADS_KEY });
    },
    onError: (err) => toast.fromError(err),
  });

  const items = q.data?.items ?? [];
  const addable = canAdd ? items.filter((c) => !c.why) : [];
  const pick = (ids: string[], on: boolean) =>
    setPicked((s) => {
      const next = new Set(s);
      for (const id of ids) {
        if (!on) next.delete(id);
        else if (next.size < ADD_MAX) next.add(id);
      }
      return next;
    });
  const total = q.data?.total ?? 0;
  return (
    <section className="mt-6 rounded-lg border border-line bg-surface p-4 shadow-card" aria-label={t("stages.customers.title", { stage: stageName(stage) })} data-testid="fu-stage-customers">
      <div className="mb-3 flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 max-w-2xl">
          <h2 className="text-sm font-semibold text-ink">{t("stages.customers.title", { stage: stageName(stage) })}</h2>
          <p className="mt-0.5 text-xs text-slate-550">{t("stages.customers.body", { stage: stageName(stage) })}</p>
        </div>
        {canAdd ? (
          <button type="button" className="fu-btn fu-btn-primary" disabled={!picked.size || add.isPending} onClick={() => add.mutate([...picked])}>
            <UserPlus size={15} aria-hidden="true" /> {t("stages.customers.addSelected", { value: formatCount(picked.size) })}
          </button>
        ) : null}
      </div>
      {q.isLoading ? (
        <Spinner />
      ) : q.error ? (
        <ErrorNote error={q.error} />
      ) : !items.length ? (
        <p className="text-[13px] text-slate-550">{t("stages.customers.empty")}</p>
      ) : (
        <>
          <div className="scroll-thin overflow-x-auto">
            <table className="w-full min-w-[640px] text-[13px]">
              <thead>
                <tr className="border-b border-line">
                  {canAdd ? (
                    <th className={TH}>
                      <input
                        type="checkbox"
                        className="block h-4 w-4"
                        aria-label={t("stages.customers.selectPage")}
                        disabled={!addable.length}
                        checked={!!addable.length && addable.every((c) => picked.has(c.id))}
                        onChange={(e) => pick(addable.map((c) => c.id), e.target.checked)}
                      />
                    </th>
                  ) : null}
                  <th className={TH}>{t("leads.column.contact")}</th>
                  <th className={TH}>{t("leads.column.business")}</th>
                  <th className={TH}>{t("stages.customers.lastCall")}</th>
                  <th className={TH}>{t("leads.column.status")}</th>
                  {canAdd ? <th className={TH} aria-label={t("leads.column.actions")} /> : null}
                </tr>
              </thead>
              <tbody>
                {items.map((c) => (
                  <tr key={c.id} className="border-b border-line-subtle last:border-0" data-testid="fu-stage-customer">
                    {canAdd ? (
                      <td className="px-2.5 py-2">
                        <input
                          type="checkbox"
                          className="block h-4 w-4"
                          aria-label={t("stages.customers.select", { name: c.customerName ?? c.phone })}
                          disabled={!!c.why}
                          checked={picked.has(c.id)}
                          onChange={(e) => pick([c.id], e.target.checked)}
                        />
                      </td>
                    ) : null}
                    <td className="px-2.5 py-2">
                      <span className="block font-semibold text-ink">{c.customerName ?? t("common.noName")}</span>
                      <span className="text-xs tabular-nums text-slate-550">{c.phone}</span>
                    </td>
                    <td className="px-2.5 py-2 text-ink">{c.businessName ?? "—"}</td>
                    <td className="px-2.5 py-2 text-xs">
                      <span className="block text-ink">{c.callDate ? fmtWhen(c.callDate) : "—"}</span>
                      {c.callStage ? <span className="text-slate-550">{stageName(c.callStage)}</span> : null}
                    </td>
                    <td className={`px-2.5 py-2 text-xs ${c.why ? "text-slate-550" : "text-ok"}`}>{c.why ? t(`stages.reason.${c.why}`) : t("stages.customers.canAdd")}</td>
                    {canAdd ? (
                      <td className="px-2.5 py-2 text-right">
                        {c.why ? null : (
                          <button type="button" className="fu-btn fu-btn-sm" disabled={add.isPending} onClick={() => add.mutate([c.id])}>
                            {t("stages.customers.add")}
                          </button>
                        )}
                      </td>
                    ) : null}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {total > 10 ? (
            <Pagination
              page={page}
              pages={Math.max(1, Math.ceil(total / pageSize))}
              pageSize={pageSize}
              total={total}
              onPage={setPage}
              onPageSize={(n) => {
                setPageSize(n);
                setPage(1);
              }}
            />
          ) : null}
        </>
      )}
    </section>
  );
}

// The "This customer already received a message" popup before a person sends (one customer, a selection, an approval in
// the Send Queue), and the "Already received" badge. A warning only: the API still refuses the SAME template, and the
// popup says so for those customers.

import { History } from "lucide-react";
import { useState } from "react";
import { useMutation } from "@tanstack/react-query";
import { labels, t } from "../../i18n";
import { formatCount } from "../../i18n/format";
import { askEarlier, type EarlierAnswer, type EarlierMessage, type EarlierQuestion, type Received } from "../../lib/earlierMessages";
import { Modal } from "../ui";
import { fmtDay, fmtWhen } from "./leads";
import { PILL, TONE } from "./parts";

const CHANNEL = labels("earlier.channel", ["whatsapp", "email"]);
const STATUS = labels("earlier.status", ["queued", "sent", "delivered", "read", "opened", "clicked", "failed"]);

export function ReceivedBadge({ received }: { received: Received | null | undefined }) {
  if (!received) return null;
  return (
    <span className={`${PILL} ${TONE.grey}`} title={t("earlier.last", { channel: CHANNEL[received.channel], when: fmtWhen(received.at) })} data-testid="fu-received">
      <History size={12} aria-hidden="true" /> {t("earlier.badge")} · {fmtDay(received.at)}
    </span>
  );
}

/** It went out automatically although there was an earlier message. */
export const earlierNoteText = (at: string | null | undefined) => (at ? t("earlier.note", { when: fmtWhen(at) }) : null);

/* ================================================================== the popup */

const LATEST = 3; // per customer in a selection

function Messages({ list, all }: { list: EarlierMessage[]; all: boolean }) {
  const shown = all ? list : list.slice(0, LATEST);
  return (
    <ul className="mt-1 space-y-1 text-xs text-slate-600">
      {shown.map((m, n) => (
        <li key={n} data-testid="fu-earlier-message">
          <span className="font-medium text-ink">{CHANNEL[m.channel]}</span>
          {` · ${m.kind === "inbox_reply" ? t("earlier.inboxReply") : (m.template ?? t("earlier.deletedTemplate"))} · ${fmtWhen(m.at)} · ${t(m.by === "auto" ? "earlier.auto" : "earlier.person")} · `}
          <span className={m.status === "failed" ? "font-medium text-crit" : ""}>{STATUS[m.status]}</span>
        </li>
      ))}
      {list.length > shown.length ? <li>{t("earlier.more", { count: list.length - shown.length })}</li> : null}
    </ul>
  );
}
const Blocked = () => <p className="text-xs font-medium text-crit">{t("earlier.blocked")}</p>;

function SingleModal({ answer, onSend, onClose }: { answer: EarlierAnswer; onSend: () => void; onClose: () => void }) {
  return (
    <Modal open onClose={onClose} title={t("earlier.title")}>
      <div className="space-y-4 text-sm" data-testid="fu-earlier-modal">
        {answer.blocked ? (
          <div className="rounded-md border border-crit/40 bg-crit-soft px-3 py-2">
            <Blocked />
          </div>
        ) : null}
        <div className="scroll-thin max-h-72 overflow-y-auto">
          <Messages list={answer.messages} all />
        </div>
        <div className="flex justify-end gap-2">
          <button type="button" className="btn-ghost" onClick={onClose}>
            {t("common.cancel")}
          </button>
          {answer.blocked ? null : (
            <button type="button" className="btn-primary" onClick={onSend}>
              {t("earlier.sendAnyway")}
            </button>
          )}
        </div>
      </div>
    </Modal>
  );
}

function SelectionModal({ answers, total, nameOf, onSkip, onAll, onClose }: { answers: EarlierAnswer[]; total: number; nameOf: (id: string) => string; onSkip: () => void; onAll: () => void; onClose: () => void }) {
  const blocked = answers.filter((a) => a.blocked).length;
  return (
    <Modal open onClose={onClose} title={t("earlier.bulkTitle", { count: answers.length, value: formatCount(answers.length), total: formatCount(total) })}>
      <div className="space-y-4 text-sm" data-testid="fu-earlier-modal">
        <ul className="scroll-thin max-h-80 divide-y divide-line-subtle overflow-y-auto">
          {answers.map((a) => (
            <li key={a.id} className="py-2 first:pt-0" data-testid="fu-earlier-customer">
              <p className="font-medium text-ink">{nameOf(a.id)}</p>
              {a.blocked ? <Blocked /> : null}
              <Messages list={a.messages} all={false} />
            </li>
          ))}
        </ul>
        {blocked ? <p className="text-xs text-crit">{t("earlier.bulkBlocked", { count: blocked, value: formatCount(blocked) })}</p> : null}
        <div className="flex flex-wrap justify-end gap-2">
          <button type="button" className="btn-ghost" onClick={onClose}>
            {t("common.cancel")}
          </button>
          <button type="button" className="btn-ghost" onClick={onAll}>
            {t("earlier.sendAll")}
          </button>
          <button type="button" className="btn-primary" disabled={answers.length >= total} onClick={onSkip}>
            {t("earlier.skip")}
          </button>
        </div>
      </div>
    </Modal>
  );
}

interface Found {
  answers: EarlierAnswer[];
  ids: string[];
  nameOf?: (id: string) => string;
  /** `warned`: a person saw the popup and chose to send. */
  send: (ids: string[], warned: boolean) => void;
}

/**
 * Ask before sending. `ask` looks the customers up: with no earlier message `send` runs at once, else once a person
 * chose, with the ids to send. When the look-up fails nothing is sent and `error` says why. Show `popup` instead of the
 * send dialog while it is there. `nameOf` = a selection (one popup for all of them).
 */
export function useEarlierMessages() {
  const [found, setFound] = useState<Found | null>(null);
  const check = useMutation({ mutationFn: (o: { question: EarlierQuestion }) => askEarlier(o.question) });
  const ask = (question: EarlierQuestion, o: Omit<Found, "answers">) =>
    check.mutate(
      { question },
      {
        onSuccess: (items) => {
          // Only failed messages before: the customer received nothing, so there is nothing to warn about.
          const answers = items.filter((a) => a.received || a.blocked);
          if (answers.length) setFound({ ...o, answers });
          else o.send(o.ids, false);
        },
      },
    );
  const close = () => setFound(null);
  const go = (ids: string[]) => {
    close();
    found!.send(ids, true);
  };
  const popup = !found ? null : found.nameOf ? (
    <SelectionModal
      answers={found.answers}
      total={found.ids.length}
      nameOf={found.nameOf}
      onSkip={() => go(found.ids.filter((id) => !found.answers.some((a) => a.id === id)))}
      onAll={() => go(found.ids)}
      onClose={close}
    />
  ) : (
    <SingleModal answer={found.answers[0]!} onSend={() => go(found.ids)} onClose={close} />
  );
  return { ask, popup, checking: check.isPending, error: check.error };
}

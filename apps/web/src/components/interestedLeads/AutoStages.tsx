// Settings → Interested leads → Full auto (migration 0067; admins only):
//   StageBoxes    one box per call stage that can get automatic WhatsApp (Interested only by default). ON asks first: who
//                 will receive it, that few customers were asked about WhatsApp, and the test mode. The stages that are not a
//                 call result are shown disabled; Do not call has no box
//   RandomDelay   an optional random wait before each automatic message
//   TestMode      test mode and its allowlist. It also holds what a person sends, so it is shown without Full auto too
// PUT /auto/settings.

import { useEffect, useState, type ReactNode } from "react";
import { t } from "../../i18n";
import type { Settings } from "../../lib/interestedLeads";
import { useConfirm } from "../confirm";
import { ARCHIVED, fmtWhen, stageName, type StageFilter } from "../followups/leads";

interface Props {
  s: Settings;
  pending: boolean;
  save: (b: Record<string, unknown>) => void;
}

const LOCKED: StageFilter[] = ["NOT_CALLED", "QUEUED", "CALLING", "APPROVED", "REJECTED", ARCHIVED];
const HINT: Record<string, "interested" | "followUp" | "nobody"> = { INTERESTED: "interested", FOLLOW_UP_NEEDED: "followUp", NO_ANSWER: "nobody", FAILED: "nobody" };
/** What the question says about how many messages to expect. */
const EXPECT: Record<string, "interested" | "none"> = { INTERESTED: "interested", NO_ANSWER: "none", FAILED: "none" };

export function StageBoxes({ s, pending, save }: Props) {
  const confirm = useConfirm();
  if (!s.autoStages) return null;
  const on = s.autoStages.filter((b) => b.on).map((b) => b.stage);
  const toggle = async (stage: Settings["autoStages"] extends (infer B)[] | undefined ? (B extends { stage: infer S } ? S : never) : never, tick: boolean) => {
    if (!tick) return save({ stages: on.filter((x) => x !== stage) });
    const name = stageName(stage);
    const ok = await confirm({
      title: t("stages.auto.askTitle", { stage: name }),
      body: (
        <span className="block space-y-2">
          <span className="block">{t("stages.auto.who", { stage: name })}</span>
          <span className="block">{t(`stages.auto.${EXPECT[stage] ?? "few"}`)}</span>
          {s.testMode ? <span className="block">{t("stages.auto.testOn")}</span> : <strong className="block text-crit">{t("stages.auto.testOff")}</strong>}
        </span>
      ),
      confirmText: t("stages.auto.turnOn"),
      tone: s.testMode ? undefined : "danger",
    });
    if (ok) save({ stages: [...on, stage], confirmStages: true });
  };
  return (
    <Group title={t("stages.auto.title")} hint={t("stages.auto.hint")} testid="il-stage-boxes">
      <ul className="grid gap-x-6 gap-y-2 sm:grid-cols-2">
        {s.autoStages.map((b) => (
          <Box key={b.stage} name={stageName(b.stage)} checked={b.on} disabled={pending} onChange={(tick) => void toggle(b.stage, tick)}>
            {HINT[b.stage] ? <span className="block">{t(`stages.auto.${HINT[b.stage]!}`)}</span> : null}
            {b.on && b.since ? <span className="block">{t("stages.auto.since", { when: fmtWhen(b.since) })}</span> : null}
          </Box>
        ))}
        {LOCKED.map((stage) => (
          <Box key={stage} name={stageName(stage)} checked={false} disabled>
            {t("stages.auto.notResult")}
          </Box>
        ))}
      </ul>
      <p className="text-xs text-slate-600">{t("stages.auto.doNotCall")}</p>
    </Group>
  );
}

function Box({ name, checked, disabled, onChange, children }: { name: string; checked: boolean; disabled: boolean; onChange?: (on: boolean) => void; children: ReactNode }) {
  return (
    <li className="flex items-start gap-2 text-sm">
      <input type="checkbox" className="mt-0.5" aria-label={name} checked={checked} disabled={disabled} onChange={(e) => onChange?.(e.target.checked)} />
      <span className="min-w-0">
        <span className={`block font-medium ${onChange ? "text-ink" : "text-slate-500"}`}>{name}</span>
        <span className="block text-xs text-slate-550">{children}</span>
      </span>
    </li>
  );
}

const DELAY_MAX = 900; // the API's hard limit

export function RandomDelay({ s, pending, save }: Props) {
  const [min, setMin] = useState(String(s.randomDelayMinSec ?? 30));
  const [max, setMax] = useState(String(s.randomDelayMaxSec ?? 180));
  useEffect(() => setMin(String(s.randomDelayMinSec ?? 30)), [s.randomDelayMinSec]);
  useEffect(() => setMax(String(s.randomDelayMaxSec ?? 180)), [s.randomDelayMaxSec]);
  if (s.randomDelayEnabled === undefined) return null;
  const [from, to] = [min, max].map((x) => (x.trim() === "" ? NaN : Number(x))) as [number, number];
  const wrong = ![from, to].every((n) => Number.isInteger(n) && n >= 0 && n <= DELAY_MAX) || from > to;
  const field = (id: string, label: string, value: string, set: (v: string) => void) => (
    <div>
      <label className="label" htmlFor={id}>
        {label}
      </label>
      <input id={id} type="number" className="input w-32" min={0} max={DELAY_MAX} step={1} value={value} onChange={(e) => set(e.target.value)} />
    </div>
  );
  return (
    <Group title={t("stages.delay.title")} hint={t("stages.delay.hint", { max: DELAY_MAX })} testid="il-random-delay">
      <label className="inline-flex items-center gap-2 text-sm text-ink">
        <input type="checkbox" checked={s.randomDelayEnabled} disabled={pending} onChange={(e) => save({ randomDelayEnabled: e.target.checked })} />
        {t("stages.delay.on")}
      </label>
      <div className="flex flex-wrap items-end gap-3">
        {field("il-delay-min", t("stages.delay.min"), min, setMin)}
        {field("il-delay-max", t("stages.delay.max"), max, setMax)}
        <button type="button" className="btn-ghost" disabled={wrong || pending} onClick={() => save({ randomDelayMinSec: from, randomDelayMaxSec: to })}>
          {t("stages.delay.save")}
        </button>
      </div>
      {wrong ? (
        <p role="alert" className="text-xs text-crit">
          {t("stages.delay.wrong", { max: DELAY_MAX })}
        </p>
      ) : null}
    </Group>
  );
}

export function TestMode({ s, pending, save }: Props) {
  const confirm = useConfirm();
  const [allowlist, setAllowlist] = useState((s.testAllowlist ?? []).join("\n"));
  useEffect(() => setAllowlist((s.testAllowlist ?? []).join("\n")), [s.testAllowlist]);
  return (
    <div className="space-y-3">
      <label className="inline-flex items-center gap-2 text-sm text-ink">
        <input
          type="checkbox"
          checked={s.testMode ?? true}
          disabled={pending}
          onChange={async (e) => {
            if (e.target.checked) return save({ testMode: true });
            const ok = await confirm({
              title: "Turn test mode off?",
              body: "Full auto will then send to EVERY qualified lead of the industries switched on, not only the allowlist, and people can send to any number again. Do this only after the test numbers looked right on the Auto-sent tab.",
              confirmText: "Turn test mode off",
              tone: "danger",
            });
            if (ok) save({ testMode: false, confirmTestModeOff: true });
          }}
          data-testid="il-test-mode"
        />
        Test mode: only send to the allowlist
      </label>
      {s.testMode ? (
        <p className="text-xs font-medium text-warn" data-testid="il-test-note">
          {t("stages.testNote")}
        </p>
      ) : null}
      <div>
        <label className="label" htmlFor="il-allowlist">
          Test allowlist (one WhatsApp number per line, with the country code; at most 20)
        </label>
        <textarea id="il-allowlist" className="input min-h-[6rem] font-mono text-xs" value={allowlist} onChange={(e) => setAllowlist(e.target.value)} />
        <button type="button" className="btn-ghost mt-1" disabled={pending} onClick={() => save({ testAllowlist: allowlist.split(/[\n,]+/).map((x) => x.trim()).filter(Boolean) })}>
          Save allowlist
        </button>
      </div>
    </div>
  );
}

const Group = ({ title, hint, testid, children }: { title: string; hint: string; testid: string; children: ReactNode }) => (
  <div role="group" aria-label={title} className="space-y-2 border-t border-line pt-3" data-testid={testid}>
    <h4 className="text-sm font-semibold text-ink">{title}</h4>
    <p className="text-xs text-slate-600">{hint}</p>
    {children}
  </div>
);

// Automatic sending that does not go out, said in the reader's language:
//   HoldNote       a banner: what holds the whole channel now, and what to do about it (the API: interestedLeads/holds.ts)
//   NotSentLine    "Not sent because: …" with the setting or action that fixes it, for one call or lead (GET /why)
// Both show nothing on an older API.

import { Info, TriangleAlert } from "lucide-react";
import { t } from "../../i18n";
import { useWhyNotSent, type Hold, type HoldCode, type WhyNot } from "../../lib/interestedLeads";
import { autoSkipText, holdText, stageName, willSendText } from "./leads";

type Channel = "whatsapp" | "email";
type Fix = Parameters<typeof fixText>[0];

const HOLD_FIX: Record<HoldCode, Fix> = {
  quality_yellow: "resume_green",
  quality_red: "resume_green",
  opt_out_rate: "resume",
  failures: "resume",
  template_lost: "resume",
  paused: "resume",
  quality_unreadable: "meta",
  templates_unchecked: "meta",
  gap: "wait",
  hours: "hours",
  cap: "cap",
  no_industry: "any_industry",
  email_failures: "email_on",
};
function fixText(fix: keyof (typeof import("../../i18n/locales/en.json"))["followups"]["why"]["fix"], stage = "", industry = ""): string {
  return t(`followups.why.fix.${fix}`, { stage, industry });
}
const withDetail = (text: string, detail: string | null) => (detail ? `${text} (${detail})` : text);

/** What holds the channel, in one line: "Auto sending is held: Meta quality rating is YELLOW". */
export const holdLine = (h: Hold) => withDetail(holdText(h.code), h.detail);
/** A fault somebody should look at; the gap, the hours and the limit are how it always works. */
const isFault = (h: Hold) => h.resume || h.code === "quality_unreadable" || h.code === "templates_unchecked";

/** The banner. The normal gap between two messages is no reason for one. */
export function HoldNote({ hold: h, className = "mb-5", testId = "auto-hold" }: { hold?: Hold | null; className?: string; testId?: string }) {
  if (!h || h.code === "gap") return null;
  const fault = isFault(h);
  const tone = h.resume ? "border-crit-line bg-crit-soft" : fault ? "border-warn-bright/40 bg-warn-soft" : "border-line bg-surface-muted";
  const Icon = fault ? TriangleAlert : Info;
  return (
    <div role={fault ? "alert" : "note"} className={`flex items-start gap-3 rounded-lg border px-4 py-2.5 text-[13px] leading-relaxed text-ink ${tone} ${className}`} data-testid={testId}>
      <Icon size={16} className="mt-0.5 shrink-0" aria-hidden="true" />
      <p className="min-w-0 flex-1 break-words">
        <strong className="font-semibold">{holdLine(h)}.</strong> {fixText(HOLD_FIX[h.code])}.
      </p>
    </div>
  );
}

const SHARED: Record<string, () => string> = {
  no_result: () => t("stages.reason.no_result"),
  nobody_spoke: () => t("stages.reason.nobody_spoke"),
  hung_up: () => t("stages.reason.hung_up"),
  wrong_person: () => t("stages.reason.wrong_person"),
  do_not_contact: () => t("stages.reason.do_not_contact"),
  server_off: () => t("followups.auto.serverOff"),
};
function reasonOf(channel: Channel, w: WhyNot): string {
  if (w.code === "held" && w.hold) return holdText(w.hold);
  if (w.code === "auto_off" || w.code === "industry_off" || w.code === "stage_off" || w.code === "test_mode") return autoSkipText(channel, { code: w.code, industry: w.industry, stage: w.stage ?? undefined });
  const shared = SHARED[w.code];
  return shared ? shared() : t(`followups.why.reason.${w.code}` as "followups.why.reason.no_consent", { stage: stageName(w.stage ?? ""), defaultValue: w.text });
}
/** The reason, its figures, when it can go, and what fixes it. */
export function whyText(channel: Channel, w: WhyNot): { reason: string; fix: string } {
  const reason = withDetail(reasonOf(channel, w), w.detail);
  const fix = w.fix === "industry" && !w.industry ? "any_industry" : w.fix;
  return {
    reason: t(w.fix === "wait" ? "followups.why.yet" : "followups.why.line", { reason }),
    fix: [w.at ? willSendText(w.at) : null, fixText(fix, stageName(w.stage ?? ""), w.industry ?? "")].filter(Boolean).join(". "),
  };
}

const known = (w: WhyNot | null | undefined): w is WhyNot => typeof w?.code === "string";

/** One line per channel that did not send. Nothing while it loads, when it was sent, or when it can't be read. */
export function NotSentLine({ callLogId, leadId, channels, className = "" }: { callLogId?: string; leadId?: string; channels: Channel[]; className?: string }) {
  const why = useWhyNotSent({ callLogId, leadId }).data;
  const shown = channels.flatMap((c) => (known(why?.[c]) ? [{ c, ...whyText(c, why![c]!) }] : []));
  if (!shown.length) return null;
  return (
    <div className={`space-y-1 text-xs leading-relaxed text-slate-600 ${className}`} data-testid="not-sent-because">
      {shown.map(({ c, reason, fix }) => (
        <p key={c} className="break-words">
          {channels.length > 1 ? <span className="font-medium text-ink">{c === "email" ? t("followups.why.email") : "WhatsApp"}: </span> : null}
          <span className="font-medium text-ink">{reason}.</span> {fix}.
        </p>
      ))}
    </div>
  );
}

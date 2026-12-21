// WhatsApp follow-ups: the small pieces shared by the table, the cards and the drawer.

import { Ban, CalendarClock, Check, CheckCheck, Clock, Copy, Headphones, Loader2, MoreHorizontal, Reply, Tag, TriangleAlert, UserRound, X, type LucideIcon } from "lucide-react";
import { useEffect, useId, useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode, type RefObject } from "react";
import { createPortal } from "react-dom";
import { t } from "../../i18n";
import { languageName } from "../../i18n/format";
import { RESULT_LABEL, SUPPRESSION_LABEL, type Lead, type LeadStatus } from "../../lib/interestedLeads";
import { ConsentState } from "../interestedLeads/LeadDialogs";
import { Tooltip } from "../Tooltip";
import { useToast } from "../toast";
import { earlierNoteText, ReceivedBadge } from "./EarlierMessages";
import { autoSkipText, fmtWhen, followUpStatus, initials, isTagged, language, metaError, needsIndustry, reasonText, who, willSendText } from "./leads";

/* ================================================================== layers: Escape, Tab, focus */

const layers: symbol[] = [];
const FOCUSABLE = 'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex="0"]';

/**
 * An open menu, popover, drawer or modal. Escape closes only the top one, Tab stays inside it, and focus goes back to
 * where it was when it closes.
 */
function useLayer(box: RefObject<HTMLElement>, onClose: () => void) {
  const close = useRef(onClose);
  close.current = onClose;
  useEffect(() => {
    const me = Symbol();
    layers.push(me);
    const before = document.activeElement as HTMLElement | null;
    (box.current?.querySelector<HTMLElement>("[data-autofocus]") ?? box.current?.querySelector<HTMLElement>(FOCUSABLE) ?? box.current)?.focus({ preventScroll: true });
    const onKey = (e: KeyboardEvent) => {
      if (layers[layers.length - 1] !== me || !box.current) return;
      if (document.querySelector('[role="alertdialog"]')) return; // a confirm on top has its own keys
      if (e.key === "Escape") {
        e.preventDefault();
        close.current();
      }
      if (e.key !== "Tab") return;
      const items = [...box.current.querySelectorAll<HTMLElement>(FOCUSABLE)];
      const first = items[0];
      const last = items[items.length - 1];
      const at = document.activeElement;
      if (!first || !last) e.preventDefault();
      else if (!box.current.contains(at) || (e.shiftKey && at === first)) {
        e.preventDefault();
        (e.shiftKey ? last : first).focus();
      } else if (!e.shiftKey && at === last) {
        e.preventDefault();
        first.focus();
      }
    };
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("keydown", onKey);
      layers.splice(layers.indexOf(me), 1);
      if (before?.isConnected) before.focus({ preventScroll: true });
    };
  }, [box]);
}

/** Everything the page opens is drawn at the end of <body>, inside .fu so it keeps the page's colours and fonts. */
const inBody = (node: ReactNode) => createPortal(<div className="fu">{node}</div>, document.body);

/** A box pinned to the control that opened it. Closes on a click outside, when the control scrolls away, and on resize. */
function Floating({
  anchor,
  onClose,
  children,
  className,
  role,
  label,
}: {
  anchor: RefObject<HTMLElement>;
  onClose: () => void;
  children: ReactNode;
  className: string;
  role: "menu" | "dialog";
  label: string;
}) {
  const box = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<CSSProperties>({ left: 0, top: 0, visibility: "hidden" });
  useLayoutEffect(() => {
    const a = anchor.current?.getBoundingClientRect();
    const b = box.current?.getBoundingClientRect();
    if (!a || !b) return;
    const below = a.bottom + 4;
    const top = below + b.height > window.innerHeight - 8 ? Math.max(8, a.top - b.height - 4) : below;
    const left = role === "menu" ? a.right - b.width : a.left;
    setPos({ top, left: Math.max(8, Math.min(left, window.innerWidth - b.width - 8)) });
  }, [anchor, role]);
  useLayer(box, onClose);
  const close = useRef(onClose);
  close.current = onClose;
  useEffect(() => {
    const onDown = (e: MouseEvent) => {
      if (!box.current?.contains(e.target as Node) && !anchor.current?.contains(e.target as Node)) close.current();
    };
    // Only a scroll that moves the control: a late event from a scroll that ended before the click must not close it.
    const top = anchor.current?.getBoundingClientRect().top ?? 0;
    const onScroll = () => {
      if (Math.abs((anchor.current?.getBoundingClientRect().top ?? 0) - top) > 4) close.current();
    };
    const onResize = () => close.current();
    document.addEventListener("mousedown", onDown);
    window.addEventListener("scroll", onScroll, true);
    window.addEventListener("resize", onResize);
    return () => {
      document.removeEventListener("mousedown", onDown);
      window.removeEventListener("scroll", onScroll, true);
      window.removeEventListener("resize", onResize);
    };
  }, [anchor]);
  return inBody(
    <div ref={box} role={role} aria-label={label} tabIndex={-1} style={pos} className={`fixed z-[65] rounded-lg border border-line bg-surface shadow-pop ${className}`}>
      {children}
    </div>,
  );
}

/** Drawer (right side) and modal (centre): backdrop, focus kept inside, page behind does not scroll. */
export function Overlay({ label, onClose, side = false, className, children }: { label: string; onClose: () => void; side?: boolean; className: string; children: ReactNode }) {
  const box = useRef<HTMLDivElement>(null);
  useLayer(box, onClose);
  useEffect(() => {
    // On <html>, not <body>: <html> already clips sideways, so a clipped <body> would unstick the sidebar.
    const { style, clientWidth } = document.documentElement;
    const before = [style.overflow, style.paddingRight] as const;
    const scrollbar = window.innerWidth - clientWidth;
    style.overflow = "hidden";
    if (scrollbar > 0) style.paddingRight = `${scrollbar}px`;
    return () => {
      [style.overflow, style.paddingRight] = before;
    };
  }, []);
  return inBody(
    <div className={`fixed inset-0 flex ${side ? "z-50 justify-end" : "z-[60] items-center justify-center p-4"}`}>
      <div className="absolute inset-0 animate-overlay-in bg-black/40" aria-hidden="true" onClick={onClose} />
      <div ref={box} role="dialog" aria-modal="true" aria-label={label} tabIndex={-1} className={`relative bg-surface shadow-pop ${side ? "fu-drawer" : "animate-dialog-in"} ${className}`}>
        {children}
      </div>
    </div>,
  );
}

export interface MenuItem {
  label: string;
  icon: ReactNode;
  onSelect: () => void;
  danger?: boolean;
}

export function RowMenu({ label, items }: { label: string; items: MenuItem[] }) {
  const [open, setOpen] = useState(false);
  const button = useRef<HTMLButtonElement>(null);
  if (!items.length) return null;
  return (
    <>
      <button ref={button} type="button" className="fu-icon-btn" aria-label={label} aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen((o) => !o)}>
        <MoreHorizontal size={18} aria-hidden="true" />
      </button>
      {open ? (
        <Floating anchor={button} onClose={() => setOpen(false)} role="menu" label={label} className="min-w-[200px] py-1">
          <div
            onKeyDown={(e) => {
              const all = [...e.currentTarget.querySelectorAll<HTMLElement>('[role="menuitem"]')];
              const at = all.indexOf(document.activeElement as HTMLElement);
              const next = e.key === "ArrowDown" ? (at + 1) % all.length : e.key === "ArrowUp" ? (at - 1 + all.length) % all.length : e.key === "Home" ? 0 : e.key === "End" ? all.length - 1 : -1;
              if (next < 0) return;
              e.preventDefault();
              all[next]?.focus();
            }}
          >
            {items.map((i) => (
              <button
                key={i.label}
                type="button"
                role="menuitem"
                className={`flex h-9 w-full items-center gap-2.5 px-3 text-left text-[13px] hover:bg-surface-muted ${i.danger ? "text-crit" : "text-ink"}`}
                onClick={() => {
                  setOpen(false);
                  i.onSelect();
                }}
              >
                {i.icon}
                {i.label}
              </button>
            ))}
          </div>
        </Floating>
      ) : null}
    </>
  );
}

/* ================================================================== lead bits */

export function Avatar({ lead, size = 36 }: { lead: Lead; size?: number }) {
  const text = initials(lead.customerName ?? "");
  return (
    <span aria-hidden="true" className="grid shrink-0 place-items-center rounded-full bg-accent-soft text-xs font-semibold text-accent-ink" style={{ width: size, height: size }}>
      {text || <UserRound size={size * 0.45} />}
    </span>
  );
}

export function PhoneLine({ lead }: { lead: Lead }) {
  const toast = useToast();
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const t = window.setTimeout(() => setCopied(false), 1500);
    return () => window.clearTimeout(t);
  }, [copied]);
  return (
    <span className="flex items-center gap-0.5">
      <span className="whitespace-nowrap text-xs tabular-nums text-slate-550">{lead.phone}</span>
      <button
        type="button"
        className="fu-icon-btn !h-6 !w-6"
        aria-label={copied ? t("leads.copied") : t("leads.copyNumberOf", { name: who(lead) })}
        title={t("leads.copyNumber")}
        onClick={() =>
          void (navigator.clipboard?.writeText(lead.phone.replace(/\s/g, "")) ?? Promise.reject()).then(
            () => setCopied(true),
            () => toast.error(t("leads.copyFailed"), [t("leads.copyByHand")]),
          )
        }
      >
        {copied ? <Check size={13} className="text-ok" aria-hidden="true" /> : <Copy size={13} aria-hidden="true" />}
      </button>
    </span>
  );
}

export function LangChip({ code }: { code: string }) {
  const l = language(code);
  const name = languageName(code, l.name);
  return (
    <span className="inline-flex h-6 items-center gap-1.5 rounded-full border border-line px-2 text-xs font-semibold text-slate-600" title={name}>
      <span aria-hidden="true" className="h-2 w-2 rounded-full" style={{ background: l.color }} />
      <span aria-hidden="true">{code.toUpperCase()}</span>
      <span className="sr-only">{name}</span>
    </span>
  );
}

function ConfidenceBar({ value }: { value: number | null }) {
  if (value == null) return <p className="text-xs text-slate-550">{t("lead.confidenceUnknown")}</p>;
  const pct = Math.round(value * 100);
  const tone = value >= 0.8 ? ["bg-ok-bright", "text-ok"] : value >= 0.6 ? ["bg-warn-bright", "text-warn"] : ["bg-crit-bright", "text-crit"];
  return (
    <div>
      <div className="mb-1.5 flex justify-between text-xs">
        <span className="text-slate-550">{t("lead.confidence")}</span>
        <span className={`font-semibold tabular-nums ${tone[1]}`}>
          {value.toFixed(2)} ({pct}%)
        </span>
      </div>
      <div className="h-2 overflow-hidden rounded-full bg-surface-muted" role="meter" aria-label={t("lead.confidence")} aria-valuemin={0} aria-valuemax={100} aria-valuenow={pct}>
        <div className={`h-full rounded-full ${tone[0]}`} style={{ width: `${pct}%` }} />
      </div>
    </div>
  );
}

function Interest({ lead, clamp = false }: { lead: Lead; clamp?: boolean }) {
  return (
    <>
      <p className="font-medium text-ink" data-testid={clamp ? "il-interest" : undefined}>
        {lead.field ?? "—"} · {lead.topic ?? "-"}
      </p>
      {lead.snippet ? (
        clamp ? (
          <p lang={lead.language} className="line-clamp-2 text-slate-600">
            “{lead.snippet}”
          </p>
        ) : (
          <blockquote lang={lead.language} className="border-l-2 border-accent pl-3 text-slate-600">
            “{lead.snippet}”
          </blockquote>
        )
      ) : null}
      {lead.matchedBy === "stated_conflict" ? (
        <p className="text-warn" data-testid={clamp ? "il-industry-conflict" : undefined}>
          {t("lead.conflict", { stated: lead.statedBusiness ?? "—", record: lead.businessName ?? "—" })}
        </p>
      ) : null}
    </>
  );
}

/** The customer's words, where they agreed to WhatsApp, and how sure the AI is. Used in the popover and the drawer. */
export function InterestDetail({ lead, canUndo }: { lead: Lead; canUndo: boolean }) {
  return (
    <div className="space-y-4 text-[13px] leading-relaxed">
      <div className="space-y-2">
        <Interest lead={lead} />
      </div>
      <div>
        <div className="mb-1 text-xs text-slate-550">{t("consent.title")}</div>
        <ConsentState lead={lead} canUndo={canUndo} open />
      </div>
      <ConfidenceBar value={lead.confidence} />
    </div>
  );
}

/** The consent in a few words, for the list; InterestDetail has the lines. */
function ConsentFlag({ lead: l }: { lead: Lead }) {
  const [tone, text] = l.stopRequested
    ? ["text-crit", t("consent.stop")]
    : l.consent.lines.length
      ? ["text-ok", t("consent.agreed")]
      : l.whatsappConsent !== false
        ? ["text-crit", t("consent.noEvidence")]
        : l.whatsappDeclined === true
          ? ["text-crit", t("consent.declined")]
          : ["text-warn", t("consent.none")];
  const Icon = tone === "text-ok" ? Check : TriangleAlert;
  return (
    <span className={`inline-flex items-center gap-1 ${tone}`}>
      <Icon size={12} className="shrink-0" aria-hidden="true" /> {text}
    </span>
  );
}

export function InterestCell({ lead, canUndo }: { lead: Lead; canUndo: boolean }) {
  const [open, setOpen] = useState(false);
  const button = useRef<HTMLButtonElement>(null);
  return (
    <div className="text-[13px] leading-snug">
      <Interest lead={lead} clamp />
      <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-0.5 text-xs">
        <ConsentFlag lead={lead} />
        <button
          ref={button}
          type="button"
          className="font-medium text-accent-ink hover:underline"
          aria-haspopup="dialog"
          aria-expanded={open}
          aria-label={t("lead.expandInterest", { name: who(lead) })}
          onClick={() => setOpen((o) => !o)}
        >
          {t("lead.expand")}
        </button>
      </div>
      {open ? (
        <Floating anchor={button} onClose={() => setOpen(false)} role="dialog" label={t("lead.interestOf", { name: who(lead) })} className="scroll-thin max-h-[min(480px,calc(100vh-16px))] w-[min(360px,calc(100vw-16px))] overflow-y-auto p-4">
          <InterestDetail lead={lead} canUndo={canUndo} />
        </Floating>
      ) : null}
    </div>
  );
}

/* ================================================================== status */

export const PILL = "fu-pill inline-flex h-6 items-center gap-1 whitespace-nowrap rounded-full px-2 text-xs font-medium [&>svg]:shrink-0";
export const TONE = {
  ok: "bg-ok-soft text-ok",
  crit: "bg-crit-soft text-crit",
  warn: "bg-warn-soft text-warn",
  accent: "bg-accent-soft text-accent-ink",
  grey: "bg-surface-muted text-slate-600",
};
const STATUS_LOOK: Record<LeadStatus, { tone: string; icon: LucideIcon }> = {
  analysing: { tone: TONE.grey, icon: Loader2 },
  new: { tone: TONE.accent, icon: Clock },
  needs_review: { tone: TONE.warn, icon: TriangleAlert },
  scheduled: { tone: TONE.accent, icon: CalendarClock },
  sending: { tone: TONE.accent, icon: Loader2 },
  sent: { tone: TONE.ok, icon: Check },
  failed: { tone: TONE.crit, icon: TriangleAlert },
  not_interested: { tone: TONE.grey, icon: Ban },
  dismissed: { tone: TONE.grey, icon: X },
};

function ResultPill({ lead }: { lead: Lead }) {
  const r = lead.status === "sent" ? lead.result : null;
  if (!r || r === "sent" || r === "failed") return null;
  if (r === "read")
    return (
      <span className={PILL} style={{ background: "var(--fu-read-soft)", color: "var(--fu-read)" }}>
        <CheckCheck size={14} aria-hidden="true" /> {RESULT_LABEL.read}
      </span>
    );
  const Icon = r === "delivered" ? CheckCheck : r === "replied" ? Reply : r === "opted_out" ? Ban : Clock;
  return (
    <span className={`${PILL} ${r === "replied" ? TONE.ok : r === "opted_out" ? TONE.crit : TONE.grey}`}>
      <Icon size={13} aria-hidden="true" /> {RESULT_LABEL[r]}
    </span>
  );
}

export function StatusPills({ lead }: { lead: Lead }) {
  const { tone, icon: Icon } = needsIndustry(lead) ? { tone: TONE.warn, icon: Headphones } : (STATUS_LOOK[lead.status] ?? STATUS_LOOK.analysing);
  const failed = lead.status === "failed";
  const error = failed ? metaError(lead.reason) : null;
  return (
    <div className="flex flex-wrap items-center gap-1">
      {failed && lead.reason ? (
        <Tooltip
          describe
          label={
            error?.text ? (
              <>
                <strong className="block">{t("metaError.title", { code: error.code })}</strong>
                {error.text}
              </>
            ) : (
              lead.reason
            )
          }
        >
          <span tabIndex={0} className={`${PILL} ${tone}`}>
            <Icon size={12} aria-hidden="true" /> {error ? t("status.failedCode", { code: error.code }) : t("status.failed")}
          </span>
        </Tooltip>
      ) : (
        <span className={`${PILL} ${tone}`}>
          <Icon size={12} className={lead.status === "sending" ? "animate-spin" : ""} aria-hidden="true" /> {followUpStatus(lead)}
        </span>
      )}
      <ResultPill lead={lead} />
      {isTagged(lead) ? (
        <span className={`${PILL} border border-line text-slate-600`} data-testid="il-contact-state" title={lead.contact.result === "created" ? t("lead.addedToContacts") : t("lead.taggedInContacts")}>
          <Tag size={11} aria-hidden="true" /> {t("status.tagged")}
          <span className="sr-only">{lead.contact.result === "created" ? t("lead.addedToContactsSr") : t("lead.taggedInContactsSr")}</span>
        </span>
      ) : null}
      {lead.wrongLead ? (
        <span className={`${PILL} ${TONE.crit}`} title={t("lead.flaggedBy", { name: lead.wrongLead.byEmail ?? t("common.someone"), when: fmtWhen(lead.wrongLead.at) })}>
          {t("status.wrongLead")}
        </span>
      ) : null}
      {lead.suppressed && lead.suppressed !== "wrong_lead" ? (
        <span className={`${PILL} ${TONE.crit}`} title={t("lead.onOptOutList")}>
          <Ban size={12} aria-hidden="true" /> {SUPPRESSION_LABEL[lead.suppressed]}
        </span>
      ) : null}
      <ReceivedBadge received={lead.received} />
    </div>
  );
}

/** Why the lead is where it is, under its status. A known Meta error is already in the Failed label's tooltip. */
export function StatusNotes({ lead, full = false }: { lead: Lead; full?: boolean }) {
  const error = metaError(lead.reason);
  const reason = error?.text ? (full || lead.status !== "failed" ? t("metaError.full", { code: error.code, text: error.text }) : null) : lead.reason && reasonText(lead.reason);
  const contact = lead.contact.result === "skipped" ? t("lead.notAdded", { note: lead.contact.note ?? "" }) : null;
  const look = full ? "" : "line-clamp-2";
  const scheduled = lead.status === "scheduled" && lead.scheduledAt ? t("followups.scheduledFor", { when: fmtWhen(lead.scheduledAt), name: lead.scheduledByEmail ?? t("common.anAdmin") }) : null;
  const skip = lead.autoSkip ? autoSkipText("whatsapp", lead.autoSkip) : null;
  const earlier = earlierNoteText(lead.earlierNote);
  const added = lead.addedByEmail ? t("stages.addedBy", { name: lead.addedByEmail }) : null;
  if (!reason && !contact && !scheduled && !skip && !earlier && !lead.willSendAt && !added) return null;
  return (
    <div className="mt-1 space-y-0.5 text-xs leading-snug text-slate-550">
      {scheduled ? <p>{scheduled}</p> : null}
      {lead.willSendAt ? <p data-testid="fu-will-send">{willSendText(lead.willSendAt)}</p> : null}
      {reason ? (
        <p className={look} title={full ? undefined : reason}>
          {reason}
        </p>
      ) : null}
      {skip ? <p data-testid="fu-auto-skip">{skip}</p> : null}
      {earlier ? <p data-testid="fu-earlier-note">{earlier}</p> : null}
      {added ? (
        <p className={full ? "" : "truncate"} title={full ? undefined : added} data-testid="fu-added-by">
          {added}
        </p>
      ) : null}
      {contact ? (
        <p className={look} title={full ? undefined : contact} data-testid="il-contact-state">
          {contact}
        </p>
      ) : null}
    </div>
  );
}

/* ================================================================== empty states */

/** Two chat bubbles with a face; the badge says which kind of empty it is. */
function Illustration({ kind }: { kind: "leads" | "search" | "done" }) {
  const id = useId();
  return (
    <svg width="168" height="120" viewBox="0 0 168 120" fill="none" aria-hidden="true" className="mx-auto">
      <defs>
        <clipPath id={id}>
          <rect width="168" height="120" rx="12" />
        </clipPath>
      </defs>
      <g clipPath={`url(#${id})`}>
        <ellipse cx="84" cy="110" rx="62" ry="6" className="fill-surface-muted" />
        <path d="M96 22h42a12 12 0 0 1 12 12v22a12 12 0 0 1-12 12h-4v11l-13-11H96a12 12 0 0 1-12-12V34a12 12 0 0 1 12-12Z" className="fill-surface-muted stroke-line-strong" strokeWidth="2" />
        <path d="M30 36h62a14 14 0 0 1 14 14v32a14 14 0 0 1-14 14H52l-16 12V96h-6a14 14 0 0 1-14-14V50a14 14 0 0 1 14-14Z" className="fill-accent-soft stroke-accent" strokeWidth="2" />
        <g className="stroke-accent-ink" strokeWidth="3" strokeLinecap="round">
          <path d="M48 59v4M74 59v4M51 74c5 6 15 6 20 0" />
        </g>
        {kind === "search" ? (
          <g strokeWidth="4" strokeLinecap="round" className="stroke-warn-bright">
            <circle cx="120" cy="80" r="13" className="fill-surface" />
            <path d="m130 90 10 10" />
          </g>
        ) : (
          <>
            <circle cx="122" cy="82" r="15" className="fill-ok-bright" />
            {kind === "done" ? (
              <path d="m115 82 5 5 9-10" stroke="#fff" strokeWidth="3.5" strokeLinecap="round" strokeLinejoin="round" />
            ) : (
              <path d="M122 75v14M115 82h14" stroke="#fff" strokeWidth="3.5" strokeLinecap="round" />
            )}
          </>
        )}
      </g>
    </svg>
  );
}

export function Empty({ kind, title, children, action }: { kind: "leads" | "search" | "done"; title: string; children: ReactNode; action?: ReactNode }) {
  return (
    <div className="rounded-lg border border-line bg-surface px-6 py-12 text-center shadow-card">
      <Illustration kind={kind} />
      <h2 className="mt-4 text-base font-semibold text-ink">{title}</h2>
      <p className="mx-auto mt-1 max-w-sm text-sm leading-relaxed text-slate-550">{children}</p>
      {action ? <div className="mt-4">{action}</div> : null}
    </div>
  );
}

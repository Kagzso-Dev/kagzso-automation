// WhatsApp Follow-ups REDESIGN (preview): the small pieces shared by the table, the cards, the drawer and the modal.

import { Ban, Calendar, Check, CheckCheck, Clock, Copy, Loader2, MessageSquareText, MoreHorizontal, Pause, Play, Tag, TriangleAlert, X } from "lucide-react";
import { useEffect, useId, useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode, type RefObject } from "react";
import { createPortal } from "react-dom";
import { Tooltip } from "../Tooltip";
import { useToast } from "../toast";
import { fillTemplate, fmtLength, fmtWhen, initials, language, META_ERROR, type Lang, type Lead, type Template, type Vars } from "./mock";

/** What a person can do with a lead. The page owns the state; here it only changes mock data. */
export interface LeadActions {
  open: (l: Lead) => void;
  preview: (l: Lead) => void;
  send: (l: Lead) => void;
  sms: (l: Lead) => void;
  approve: (l: Lead) => void;
  optOut: (l: Lead) => void;
  remove: (l: Lead) => void;
  restore: (l: Lead) => void;
  update: (id: string, patch: Partial<Lead>) => void;
}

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
  disabled?: boolean;
}

export function RowMenu({ label, items }: { label: string; items: MenuItem[] }) {
  const [open, setOpen] = useState(false);
  const button = useRef<HTMLButtonElement>(null);
  return (
    <>
      <button ref={button} type="button" className="fu-icon-btn" aria-label={label} aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen((o) => !o)}>
        <MoreHorizontal size={18} aria-hidden="true" />
      </button>
      {open ? (
        <Floating anchor={button} onClose={() => setOpen(false)} role="menu" label={label} className="min-w-[200px] py-1">
          <div
            onKeyDown={(e) => {
              const all = [...e.currentTarget.querySelectorAll<HTMLElement>('[role="menuitem"]:not([disabled])')];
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
                disabled={i.disabled}
                className={`flex h-9 w-full items-center gap-2.5 px-3 text-left text-[13px] hover:bg-surface-muted disabled:cursor-not-allowed disabled:opacity-45 ${i.danger ? "text-crit" : "text-ink"}`}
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
  return (
    <span aria-hidden="true" className="grid shrink-0 place-items-center rounded-full bg-accent-soft text-xs font-semibold text-accent-ink" style={{ width: size, height: size }}>
      {initials(lead.name)}
    </span>
  );
}

export function PhoneLine({ phone, name }: { phone: string; name: string }) {
  const toast = useToast();
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const t = window.setTimeout(() => setCopied(false), 1500);
    return () => window.clearTimeout(t);
  }, [copied]);
  return (
    <span className="flex items-center gap-0.5">
      <span className="whitespace-nowrap text-xs tabular-nums text-slate-550">{phone}</span>
      <button
        type="button"
        className="fu-icon-btn !h-6 !w-6"
        aria-label={copied ? "Copied" : `Copy ${name}'s number`}
        title="Copy number"
        onClick={() =>
          void (navigator.clipboard?.writeText(phone.replace(/\s/g, "")) ?? Promise.reject()).then(
            () => setCopied(true),
            () => toast.error("Couldn't copy the number", ["Select it and copy it by hand."]),
          )
        }
      >
        {copied ? <Check size={13} className="text-ok" aria-hidden="true" /> : <Copy size={13} aria-hidden="true" />}
      </button>
    </span>
  );
}

export function Chip({ children }: { children: ReactNode }) {
  return <span className="inline-flex h-6 items-center rounded-full bg-surface-muted px-2.5 text-xs font-medium text-slate-600">{children}</span>;
}

export function LangChip({ code }: { code: Lang }) {
  const l = language(code);
  return (
    <span className="inline-flex h-6 items-center gap-1.5 rounded-full border border-line px-2 text-xs font-semibold text-slate-600" title={l.name}>
      <span aria-hidden="true" className="h-2 w-2 rounded-full" style={{ background: l.color }} />
      <span aria-hidden="true">{code.toUpperCase()}</span>
      <span className="sr-only">{l.name}</span>
    </span>
  );
}

/** Play / stop, with a line that fills while it plays. The mock has no audio file. */
export function RecordingButton({ lead }: { lead: Lead }) {
  const [playing, setPlaying] = useState(false);
  return (
    <span className="inline-flex items-center gap-1.5 text-xs tabular-nums text-slate-550">
      <button
        type="button"
        className="grid h-6 w-6 shrink-0 place-items-center rounded-full bg-accent-soft text-accent-ink hover:bg-accent/25"
        aria-pressed={playing}
        aria-label={`${playing ? "Stop" : "Play"} the recording of ${lead.name}'s call`}
        title={playing ? "Stop recording" : "Play recording (no audio in this preview)"}
        onClick={() => setPlaying((p) => !p)}
      >
        {playing ? <Pause size={11} fill="currentColor" aria-hidden="true" /> : <Play size={11} fill="currentColor" className="ml-px" aria-hidden="true" />}
      </button>
      {playing ? (
        <span className="h-1 w-10 overflow-hidden rounded-full bg-surface-muted">
          <span className="fu-recording block h-full rounded-full bg-accent" style={{ animationDuration: `${lead.callSeconds}s` }} onAnimationEnd={() => setPlaying(false)} />
        </span>
      ) : (
        fmtLength(lead.callSeconds)
      )}
    </span>
  );
}

export function ConfidenceBar({ value }: { value: number }) {
  const pct = Math.round(value * 100);
  const tone = value >= 0.8 ? ["bg-ok-bright", "text-ok"] : value >= 0.6 ? ["bg-warn-bright", "text-warn"] : ["bg-crit-bright", "text-crit"];
  return (
    <div>
      <div className="mb-1.5 flex justify-between text-xs">
        <span className="text-slate-550">Confidence</span>
        <span className={`font-semibold tabular-nums ${tone[1]}`}>
          {value.toFixed(2)} ({pct}%)
        </span>
      </div>
      <div className="h-2 overflow-hidden rounded-full bg-surface-muted" role="meter" aria-label="Confidence" aria-valuemin={0} aria-valuemax={100} aria-valuenow={pct}>
        <div className={`h-full rounded-full ${tone[0]}`} style={{ width: `${pct}%` }} />
      </div>
    </div>
  );
}

/** The customer's words, where they agreed to WhatsApp, and how sure the AI is. Used in the popover and the drawer. */
export function InterestDetail({ lead }: { lead: Lead }) {
  return (
    <div className="space-y-4 text-[13px] leading-relaxed">
      <p className="font-medium text-ink">{lead.summary}</p>
      <blockquote lang={lead.language} className="border-l-2 border-accent pl-3 text-slate-600">
        “{lead.quote}”
      </blockquote>
      <div>
        <div className="mb-1 text-xs text-slate-550">WhatsApp consent</div>
        {lead.consent ? (
          <p className="flex gap-2 text-ink">
            <Check size={16} className="mt-0.5 shrink-0 text-ok" aria-hidden="true" />
            <span>
              <span lang={lead.language}>“{lead.consent}”</span>
              <span className="block text-xs text-slate-550">Said on the call, {fmtWhen(lead.callAt)}</span>
            </span>
          </p>
        ) : (
          <p className="flex gap-2 text-crit">
            <X size={16} className="mt-0.5 shrink-0" aria-hidden="true" />
            No consent found on this call
          </p>
        )}
      </div>
      <ConfidenceBar value={lead.confidence} />
    </div>
  );
}

export function InterestCell({ lead }: { lead: Lead }) {
  const [open, setOpen] = useState(false);
  const button = useRef<HTMLButtonElement>(null);
  return (
    <div className="text-[13px] leading-snug">
      <p className="line-clamp-2 text-ink">{lead.summary}</p>
      <button
        ref={button}
        type="button"
        className="mt-0.5 text-xs font-medium text-accent-ink hover:underline"
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-label={`Expand ${lead.name}'s interest`}
        onClick={() => setOpen((o) => !o)}
      >
        Expand
      </button>
      {open ? (
        <Floating anchor={button} onClose={() => setOpen(false)} role="dialog" label={`${lead.name}'s interest`} className="w-[min(340px,calc(100vw-16px))] p-4">
          <InterestDetail lead={lead} />
        </Floating>
      ) : null}
    </div>
  );
}

/* ================================================================== status */

const PILL = "inline-flex h-6 items-center gap-1 whitespace-nowrap rounded-full px-2 text-xs font-medium";
const TONE = {
  ok: "bg-ok-soft text-ok",
  crit: "bg-crit-soft text-crit",
  warn: "bg-warn-soft text-warn",
  accent: "bg-accent-soft text-accent-ink",
  grey: "bg-surface-muted text-slate-600",
};

export function StatusPills({ lead }: { lead: Lead }) {
  const { status, delivery } = lead;
  const error = status === "failed" && lead.errorCode ? META_ERROR[lead.errorCode] : null;
  return (
    <div className="flex flex-wrap items-center gap-1">
      {status === "pending" ? (
        <span className={`${PILL} ${TONE.grey}`}>
          <Clock size={12} aria-hidden="true" /> Pending
        </span>
      ) : status === "sending" ? (
        <span className={`${PILL} ${TONE.accent}`}>
          <Loader2 size={12} className="animate-spin" aria-hidden="true" /> Sending
        </span>
      ) : status === "scheduled" ? (
        <span className={`${PILL} ${TONE.accent}`} title={lead.scheduledFor ? new Date(lead.scheduledFor).toLocaleString("en-IN") : undefined}>
          <Calendar size={12} aria-hidden="true" /> Scheduled{lead.scheduledFor ? `, ${new Date(lead.scheduledFor).toLocaleDateString("en-IN", { day: "numeric", month: "short" })}` : ""}
        </span>
      ) : status === "needs_review" ? (
        <Tooltip label={lead.reviewReason ?? "Needs review"} describe>
          <span tabIndex={0} className={`${PILL} ${TONE.warn}`}>
            <TriangleAlert size={12} aria-hidden="true" /> Needs review
          </span>
        </Tooltip>
      ) : status === "opted_out" ? (
        <span className={`${PILL} ${TONE.crit}`}>
          <Ban size={12} aria-hidden="true" /> Opted out
        </span>
      ) : error ? (
        <Tooltip
          describe
          label={
            <>
              <strong className="block">{error.short}</strong>
              {error.detail}
            </>
          }
        >
          <span tabIndex={0} className={`${PILL} ${TONE.crit}`}>
            <TriangleAlert size={12} aria-hidden="true" /> Failed · {lead.errorCode}
          </span>
        </Tooltip>
      ) : (
        <span className={`${PILL} ${TONE.ok}`}>
          {lead.channel === "sms" ? <MessageSquareText size={12} aria-hidden="true" /> : <Check size={12} aria-hidden="true" />}
          {lead.channel === "sms" ? "Sent by SMS" : "Sent manually"}
        </span>
      )}
      {status === "sent" && delivery === "read" ? (
        <span className={PILL} style={{ background: "var(--fu-read-soft)", color: "var(--fu-read)" }}>
          <CheckCheck size={14} aria-hidden="true" /> Read
        </span>
      ) : status === "sent" && delivery === "delivered" ? (
        <span className={`${PILL} ${TONE.grey}`}>
          <CheckCheck size={14} aria-hidden="true" /> Delivered
        </span>
      ) : null}
      {lead.tagged ? (
        <span className={`${PILL} border border-line text-slate-600`} title="Tagged in WhatsApp Contacts">
          <Tag size={11} aria-hidden="true" /> Tagged<span className="sr-only"> in WhatsApp Contacts</span>
        </span>
      ) : null}
    </div>
  );
}

/* ================================================================== WhatsApp bubble */

export function ChatBubble({ template, vars, status = "sent", time }: { template: Template; vars: Vars; status?: "sent" | "delivered" | "read"; time?: string }) {
  return (
    <div className="ml-auto w-fit max-w-[88%]" lang={template.language}>
      <div className="rounded-lg rounded-tr-none bg-[var(--bubble)] px-2.5 pb-1.5 pt-2 text-[13.5px] leading-[1.5] text-[color:var(--bubble-ink)] shadow-sm">
        <p className="whitespace-pre-wrap break-words">{fillTemplate(template.body, vars)}</p>
        <div lang="en" className="mt-0.5 flex items-center justify-end gap-1 text-[11px] text-[color:var(--bubble-meta)]">
          {time ?? new Date().toLocaleTimeString("en-IN", { hour: "numeric", minute: "2-digit" })}
          {status === "sent" ? <Check size={14} aria-hidden="true" /> : <CheckCheck size={14} className={status === "read" ? "text-[#34a0dc]" : ""} aria-hidden="true" />}
        </div>
      </div>
      {template.buttons.map((b) => (
        <div key={b} className="mt-1 rounded-lg bg-[var(--bubble)] px-3 py-2 text-center text-[13px] font-medium text-[color:var(--bubble-link)] shadow-sm">
          {b}
        </div>
      ))}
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

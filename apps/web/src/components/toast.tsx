import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { ApiError, setMutationNotifier, type MutationNotice } from "../lib/api";
import { labels, t } from "../i18n";
import { Icon, type IconName } from "./icons";

type ToastTone = "error" | "success" | "info";

export interface ToastInput {
  /** Headline for the toast. */
  title: string;
  /** Optional supporting lines — e.g. one per failing form field. */
  lines?: string[];
  tone?: ToastTone;
  /** Milliseconds on screen before it auto-dismisses. `0` keeps it until closed. */
  duration?: number;
}

interface Toast extends Required<Omit<ToastInput, "lines">> {
  id: number;
  lines: string[];
}

interface ToastApi {
  show: (t: ToastInput) => void;
  success: (title: string, lines?: string[]) => void;
  error: (title: string, lines?: string[]) => void;
  /** Turn an unknown thrown value (usually an `ApiError`) into a readable toast. */
  fromError: (err: unknown, fallbackTitle?: string) => void;
}

const ToastContext = createContext<ToastApi | null>(null);

let seq = 0;

export function ToastProvider({ children }: { children: ReactNode }) {
  const [toasts, setToasts] = useState<Toast[]>([]);
  const timers = useRef<Map<number, number>>(new Map());

  const dismiss = useCallback((id: number) => {
    setToasts((list) => list.filter((t) => t.id !== id));
    const handle = timers.current.get(id);
    if (handle) {
      window.clearTimeout(handle);
      timers.current.delete(id);
    }
  }, []);

  const show = useCallback(
    (input: ToastInput) => {
      const tone = input.tone ?? "info";
      const duration =
        input.duration ?? (tone === "error" ? 8000 : 4000);
      const toast: Toast = {
        id: ++seq,
        title: input.title,
        lines: input.lines ?? [],
        tone,
        duration,
      };
      setToasts((list) => [...list, toast]);
      if (duration > 0) {
        const handle = window.setTimeout(() => dismiss(toast.id), duration);
        timers.current.set(toast.id, handle);
      }
    },
    [dismiss],
  );

  const api: ToastApi = {
    show,
    success: (title, lines) => show({ title, lines, tone: "success" }),
    error: (title, lines) => show({ title, lines, tone: "error" }),
    fromError: (err, fallbackTitle = t("common.somethingWrong")) =>
      show({ ...describeError(err, fallbackTitle), tone: "error" }),
  };

  useEffect(() => {
    const map = timers.current;
    return () => {
      map.forEach((h) => window.clearTimeout(h));
      map.clear();
    };
  }, []);

  // Any successful save / create / delete / send from `api()` raises a toast,
  // so every "Save" and confirm-dialog action lands the same mail notification
  // without each page wiring it up.
  useEffect(() => {
    setMutationNotifier((n) => show({ title: noticeTitle(n), tone: "success" }));
    return () => setMutationNotifier(null);
  }, [show]);

  return (
    <ToastContext.Provider value={api}>
      {children}
      <div className="pointer-events-none fixed inset-x-0 top-3 z-[70] flex flex-col items-center gap-2 px-3 sm:inset-x-auto sm:right-4 sm:items-end">
        {toasts.map((t) => (
          <ToastCard key={t.id} toast={t} onClose={() => dismiss(t.id)} />
        ))}
      </div>
    </ToastContext.Provider>
  );
}

export function useToast(): ToastApi {
  const ctx = useContext(ToastContext);
  if (!ctx) throw new Error("useToast must be used within a <ToastProvider>");
  return ctx;
}

const toneStyles: Record<ToastTone, { wrap: string; badge: string; icon: IconName }> = {
  error: { wrap: "border-crit-line bg-crit-soft text-crit", badge: "bg-crit-soft text-crit", icon: "info" },
  success: { wrap: "border-ok-bright/30 bg-ok-soft text-ok", badge: "bg-ok-bright/20 text-ok", icon: "mail" },
  info: { wrap: "border-line-strong bg-surface text-ink", badge: "bg-surface-muted text-ink", icon: "info" },
};

function ToastCard({ toast, onClose }: { toast: Toast; onClose: () => void }) {
  const s = toneStyles[toast.tone];
  return (
    <div
      role="status"
      className={`animate-toast-in pointer-events-auto relative w-full max-w-sm overflow-hidden rounded-xl border px-4 py-3 shadow-pop ${s.wrap}`}
    >
      <div className="flex items-start gap-3">
        <span
          className={`mt-0.5 grid h-7 w-7 shrink-0 place-items-center rounded-full ${s.badge} ${
            toast.tone === "success" ? "animate-mail-pop" : ""
          }`}
        >
          <Icon name={s.icon} size={16} />
        </span>
        <div className="min-w-0 flex-1">
          <p className="text-sm font-semibold">{toast.title}</p>
          {toast.lines.length > 0 ? (
            <ul className="mt-1 space-y-0.5 text-xs text-ink/80">
              {toast.lines.map((line, i) => (
                <li key={i}>{line}</li>
              ))}
            </ul>
          ) : null}
        </div>
        <button
          type="button"
          aria-label={t("common.dismiss")}
          onClick={onClose}
          className="-m-1 shrink-0 rounded-md p-1 opacity-60 hover:bg-black/5 hover:opacity-100"
        >
          <Icon name="close" size={15} />
        </button>
      </div>
      {toast.duration > 0 && (
        <span
          aria-hidden
          className="absolute inset-x-0 bottom-0 h-0.5 origin-left bg-current opacity-30"
          style={{ animation: `toast-progress ${toast.duration}ms linear forwards` }}
        />
      )}
    </div>
  );
}

/** Route + method from a successful `api()` mutation → a human headline. */
const THING = labels("toast.thing", ["whatsappTemplate", "contact", "whatsapp", "campaign", "list", "template", "trigger", "apiKey", "domain", "settings", "job"]);
const NOTICE_NOUNS: Array<[RegExp, keyof typeof THING]> = [
  [/^\/api\/whatsapp\/templates/, "whatsappTemplate"],
  [/^\/api\/whatsapp\/contacts/, "contact"],
  [/^\/api\/whatsapp/, "whatsapp"],
  [/^\/api\/campaigns/, "campaign"],
  [/^\/api\/lists/, "list"],
  [/^\/api\/templates/, "template"],
  [/^\/api\/contacts/, "contact"],
  [/^\/api\/triggers/, "trigger"],
  [/^\/api\/api-keys/, "apiKey"],
  [/^\/api\/settings\/allowed-domains/, "domain"],
  [/^\/api\/settings/, "settings"],
  [/^\/api\/jobs/, "job"],
];

export function noticeTitle({ method, path, message }: MutationNotice): string {
  if (message) return message;
  const noun = NOTICE_NOUNS.find(([re]) => re.test(path))?.[1];
  const thing = noun && THING[noun];

  if (/\/send-test(\/|$)/.test(path)) return t("toast.testEmailSent");
  if (/\/campaigns\/[^/]+\/send-now(\/|$)/.test(path)) return t("toast.campaignSent");
  if (/\/contacts\/send(\/|$)/.test(path)) return t("toast.bulkSendStarted");
  if (/\/send(\/|$)/.test(path)) return t("toast.messageSent");
  if (/\/import(\/|$)/.test(path)) return t("toast.importStarted");
  if (/\/retry(\/|$)/.test(path)) return t("toast.retryQueued");
  if (/\/cancel(\/|$)/.test(path)) return t("toast.sendCancelled");
  if (/\/pause(\/|$)/.test(path)) return t("toast.campaignPaused");
  if (/\/schedule(\/|$)/.test(path)) return t("toast.campaignScheduled");
  if (/\/members(\/|$)/.test(path)) return t("toast.listUpdated");

  if (method === "DELETE") return thing ? t("toast.thingDeleted", { thing }) : t("toast.deleted");
  if (method === "POST") return thing ? t("toast.thingCreated", { thing }) : t("toast.saved");
  return thing ? t("toast.thingSaved", { thing }) : t("toast.saved");
}

/** Turn a field name from a Zod path ("sendAt") into a human label ("Send date"). */
const FIELD_LABELS: Record<string, string> = labels("toast.field", [
  "name",
  "templateId",
  "listId",
  "scheduleType",
  "sendAt",
  "cronExpression",
  "subject",
  "bodyText",
  "email",
  "eventKey",
  "domain",
]);

function labelFor(field: string): string {
  return FIELD_LABELS[field] ?? field.replace(/([A-Z])/g, " $1").replace(/^./, (c) => c.toUpperCase());
}

/**
 * Pull a title + per-field lines out of whatever a failed `api()` call threw.
 * The API returns Zod failures as `{ error: "Validation failed", details: <flatten()> }`.
 */
export function describeError(
  err: unknown,
  fallbackTitle = t("common.somethingWrong"),
): { title: string; lines: string[] } {
  if (err instanceof ApiError) {
    const details = err.details as
      | { fieldErrors?: Record<string, string[]>; formErrors?: string[] }
      | undefined;
    const lines: string[] = [];
    if (details?.fieldErrors) {
      for (const [field, msgs] of Object.entries(details.fieldErrors)) {
        for (const m of msgs ?? []) lines.push(t("toast.fieldError", { field: labelFor(field), message: m }));
      }
    }
    if (details?.formErrors) lines.push(...details.formErrors);

    if (lines.length > 0) {
      return { title: t("toast.fixFields"), lines };
    }
    return { title: err.message || fallbackTitle, lines: [] };
  }
  if (err instanceof Error) return { title: err.message || fallbackTitle, lines: [] };
  return { title: fallbackTitle, lines: [] };
}

/**
 * A 12-hour time control: hour (1–12), minute (00–59) and an AM | PM toggle. A native <input type="time"> follows
 * the browser's locale (24-hour on many machines), so it can't be forced to AM/PM. The value in and out is still
 * 24-hour "HH:mm", exactly what the API and the database store.
 */

/** "13:05" → { hour: 1, minute: 5, pm: true }; "00:30" → 12:30 AM. */
export function from24(value: string): { hour: number; minute: number; pm: boolean } {
  const [h = 0, m = 0] = value.split(":").map((n) => Number(n));
  const hh = Number.isFinite(h) ? Math.min(23, Math.max(0, h)) : 0;
  return { hour: hh % 12 === 0 ? 12 : hh % 12, minute: Number.isFinite(m) ? Math.min(59, Math.max(0, m)) : 0, pm: hh >= 12 };
}

/** { hour: 12, minute: 0, pm: false } → "00:00"; 12 PM → "12:00"; 1 PM → "13:00". */
export function to24(hour: number, minute: number, pm: boolean): string {
  const h = (hour % 12) + (pm ? 12 : 0);
  return `${String(h).padStart(2, "0")}:${String(minute).padStart(2, "0")}`;
}

const HOURS = Array.from({ length: 12 }, (_, i) => i + 1);
const MINUTES = Array.from({ length: 60 }, (_, i) => i);

export function TimePicker12({
  id,
  value,
  onChange,
  label,
  suffix,
  invalid,
}: {
  id: string;
  value: string;
  onChange: (hhmm: string) => void;
  /** For screen readers: "Start time", "End time". */
  label: string;
  /** Shown after the control, e.g. "(next day)". */
  suffix?: string | null;
  invalid?: boolean;
}) {
  const t = from24(value);
  const toggle = (pm: boolean) =>
    `rounded-md px-2.5 py-1 text-xs font-semibold transition ${
      t.pm === pm ? "bg-accent text-white shadow-sm" : "text-slate-550 hover:text-ink"
    }`;
  return (
    <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label={label} data-value={value}>
      <select
        id={id}
        aria-label={`${label}: hour`}
        aria-invalid={invalid || undefined}
        className="input w-[4.5rem] px-2"
        value={t.hour}
        onChange={(e) => onChange(to24(Number(e.target.value), t.minute, t.pm))}
      >
        {HOURS.map((h) => (
          <option key={h} value={h}>
            {h}
          </option>
        ))}
      </select>
      <span className="text-slate-550" aria-hidden>
        :
      </span>
      <select
        aria-label={`${label}: minute`}
        aria-invalid={invalid || undefined}
        className="input w-[4.5rem] px-2"
        value={t.minute}
        onChange={(e) => onChange(to24(t.hour, Number(e.target.value), t.pm))}
      >
        {MINUTES.map((m) => (
          <option key={m} value={m}>
            {String(m).padStart(2, "0")}
          </option>
        ))}
      </select>
      <div className="inline-flex rounded-lg border border-line bg-surface p-0.5" role="radiogroup" aria-label={`${label}: AM or PM`}>
        <button type="button" role="radio" aria-checked={!t.pm} className={toggle(false)} onClick={() => onChange(to24(t.hour, t.minute, false))}>
          AM
        </button>
        <button type="button" role="radio" aria-checked={t.pm} className={toggle(true)} onClick={() => onChange(to24(t.hour, t.minute, true))}>
          PM
        </button>
      </div>
      {suffix ? <span className="text-xs font-medium text-slate-550">{suffix}</span> : null}
    </div>
  );
}

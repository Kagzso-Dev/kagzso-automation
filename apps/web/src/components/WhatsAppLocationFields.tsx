import { useId } from "react";
import { templateLocationInput, type TemplateLocation } from "@dispatch/shared";

/**
 * Latitude / longitude / place name / address for a WhatsApp LOCATION header
 * template. Used for a template's default location (WhatsApp Templates page) and
 * for one send's own location (Send message dialog). The boxes hold text; the
 * shared rules (templateLocationInput) check and convert them, here and on the API.
 */
export interface LocationDraft {
  latitude: string;
  longitude: string;
  name: string;
  address: string;
}

export const EMPTY_LOCATION: LocationDraft = { latitude: "", longitude: "", name: "", address: "" };

export function locationDraft(loc: TemplateLocation | null | undefined): LocationDraft {
  return loc ? { latitude: String(loc.latitude), longitude: String(loc.longitude), name: loc.name, address: loc.address } : EMPTY_LOCATION;
}

/** The checked location, or the problems to show (one per field, in form order). */
export function checkLocation(d: LocationDraft): { ok: true; location: TemplateLocation } | { ok: false; problems: string[] } {
  const r = templateLocationInput.safeParse(d);
  return r.success ? { ok: true, location: r.data } : { ok: false, problems: [...new Set(r.error.issues.map((i) => i.message))] };
}

/** "Kagzso Office · 13.0827, 80.2707" */
export function locationSummary(loc: TemplateLocation): string {
  return `${loc.name} · ${loc.latitude}, ${loc.longitude}`;
}

export function LocationFields({
  value,
  onChange,
  disabled,
}: {
  value: LocationDraft;
  onChange: (next: LocationDraft) => void;
  disabled?: boolean;
}) {
  const id = useId();
  const set = (k: keyof LocationDraft) => (e: React.ChangeEvent<HTMLInputElement>) => onChange({ ...value, [k]: e.target.value });
  return (
    <div className="space-y-2">
      <div className="grid gap-2 sm:grid-cols-2">
        <div>
          <label className="label" htmlFor={`${id}-latitude`}>Latitude</label>
          <input id={`${id}-latitude`} className="input" inputMode="decimal" placeholder="13.0827" value={value.latitude} onChange={set("latitude")} disabled={disabled} />
        </div>
        <div>
          <label className="label" htmlFor={`${id}-longitude`}>Longitude</label>
          <input id={`${id}-longitude`} className="input" inputMode="decimal" placeholder="80.2707" value={value.longitude} onChange={set("longitude")} disabled={disabled} />
        </div>
      </div>
      <div>
        <label className="label" htmlFor={`${id}-name`}>Place name</label>
        <input id={`${id}-name`} className="input" maxLength={200} placeholder="Kagzso Office" value={value.name} onChange={set("name")} disabled={disabled} />
      </div>
      <div>
        <label className="label" htmlFor={`${id}-address`}>Address</label>
        <input id={`${id}-address`} className="input" maxLength={500} placeholder="1 Anna Salai, Chennai 600002" value={value.address} onChange={set("address")} disabled={disabled} />
      </div>
      <p className="text-xs text-slate-550">Latitude −90 to 90, longitude −180 to 180 (decimal degrees, e.g. from Google Maps → right-click a place).</p>
    </div>
  );
}

/** The map-pin header shown in a template preview. */
export function LocationPinPreview({ label }: { label?: string }) {
  return (
    <div className="mb-2 grid h-24 place-items-center rounded bg-[#dbe8d4] text-xs text-slate-600" aria-label="Location header">
      <div className="flex flex-col items-center gap-1">
        <svg width="26" height="26" viewBox="0 0 24 24" aria-hidden="true">
          <path fill="#e5483f" d="M12 2a7 7 0 0 0-7 7c0 5.25 7 13 7 13s7-7.75 7-13a7 7 0 0 0-7-7Zm0 9.5A2.5 2.5 0 1 1 12 6.5a2.5 2.5 0 0 1 0 5Z" />
        </svg>
        <span className="max-w-[12rem] truncate">{label ?? "Location"}</span>
      </div>
    </div>
  );
}

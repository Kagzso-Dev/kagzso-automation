// WhatsApp Contacts: the tags Interested leads writes ("Interested: <field>", migration 0054) — a badge per tag and a
// tag filter. Both render NOTHING when there are no tags (or the feature's tables are missing), so the page is then
// exactly as before.

import { Badge } from "../ui";
import { useContactTagLabels, type ContactTag } from "../../lib/interestedLeads";

const day = (iso: string | null) => (iso ? new Date(iso).toLocaleDateString() : "—");

export function ContactTagBadges({ tags }: { tags?: ContactTag[] | null }) {
  if (!tags?.length) return null;
  return (
    <div className="mt-1 flex flex-wrap gap-1">
      {tags.map((t) => (
        <span key={t.label} title={`From the call on ${day(t.callDate)} (${t.callLanguage ?? "—"}), call ${t.sourceCallId ?? "—"}`}>
          <Badge tone="accent">{t.label}</Badge>
        </span>
      ))}
    </div>
  );
}

export function ContactTagFilter({ value, onChange, className }: { value: string; onChange: (tag: string) => void; className?: string }) {
  const labels = useContactTagLabels();
  const items = labels.data?.items ?? [];
  if (!items.length && !value) return null;
  return (
    <select className={className} aria-label="Tag filter" value={value} onChange={(e) => onChange(e.target.value)}>
      <option value="">All tags</option>
      {items.map((t) => (
        <option key={t.label} value={t.label}>
          {t.label} ({t.count.toLocaleString()})
        </option>
      ))}
    </select>
  );
}

import { useId } from "react";
import { useQuery } from "@tanstack/react-query";
import { cleanIndustry, INDUSTRY_MAX, type IndustrySource } from "@dispatch/shared";
import { t } from "../i18n";
import { api } from "../lib/api";

/** The industries already set up (the ones the follow-ups dropdown offers). None when they can't be read: type any. */
function useIndustryNames(): string[] {
  const q = useQuery({
    queryKey: ["industry-names"],
    queryFn: () => api<{ items?: { name: string }[] }>("/api/call-followups/industry-options?language=en", { notify: false }).then((r) => r?.items ?? []),
    staleTime: 300_000,
    retry: false,
    refetchOnWindowFocus: false,
  });
  return [...new Set((q.data ?? []).flatMap((i) => cleanIndustry(i.name) ?? []))];
}

/**
 * The one Industry field of every contact dialog: a dropdown of the existing industries that also takes any other text.
 * Fill it with displayIndustry(contact) and send industryEdit(contact, value); the business name is never sent.
 */
export function IndustryField({
  value,
  onChange,
  saved,
  optional = false,
}: {
  value: string;
  onChange: (value: string) => void;
  /** The contact being edited. */
  saved?: IndustrySource | null;
  /** Show "(optional)" after the label, as the dialog's other fields do. */
  optional?: boolean;
}) {
  const id = useId();
  const names = useIndustryNames();
  // Emptied, but the list will still show the saved business name.
  const fallback = value.trim() ? null : cleanIndustry(saved?.businessName);
  return (
    <div className="min-w-0">
      <label className="label" htmlFor={id}>
        {t("contacts.industry")}
        {optional ? <span className="text-slate-550"> {t("contacts.optional")}</span> : null}
      </label>
      <input
        id={id}
        className="input"
        list={names.length ? `${id}-names` : undefined}
        value={value}
        maxLength={INDUSTRY_MAX}
        autoComplete="off"
        onChange={(e) => onChange(e.target.value)}
      />
      {names.length > 0 && (
        <datalist id={`${id}-names`}>
          {names.map((name) => (
            <option key={name} value={name} />
          ))}
        </datalist>
      )}
      {fallback && <p className="mt-1 break-words text-xs text-slate-550">{t("contacts.industryFallback", { name: fallback })}</p>}
    </div>
  );
}

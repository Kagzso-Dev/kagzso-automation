// The ONE search box for every list page (contacts, Send Queue, follow-ups, templates, AI agents, knowledge items,
// Upload History). It sits at the right end of the list's filter row (Status, …), or at the top right of a list that
// has no filters, and stacks full width on phones.
//
// Typing waits 300 ms before searching; × (or Escape) clears at once. The rules (case, Tamil, +91 and spaces in phone
// numbers) are @dispatch/shared listSearch.ts: paged lists send the term to the API, which searches every row; lists
// that already hold every row filter with matchesListSearch.

import { useEffect, useRef, useState, type ReactNode } from "react";
import { Search, SearchX, X } from "lucide-react";
import { cleanListSearch, LIST_SEARCH_DELAY_MS, LIST_SEARCH_MAX } from "@dispatch/shared";
import { t } from "../i18n";

/** The input's look: the app's 40px field with room for the icon and the × button. */
const INPUT = "input h-10 w-full rounded-[10px] py-0";

export function ListSearch({
  value,
  onChange,
  label = t("search.label"),
  placeholder = t("search.placeholder"),
  className = "sm:ml-auto sm:w-80",
  inputClassName = INPUT,
}: {
  /** What is typed (not yet debounced). */
  value: string;
  onChange: (value: string) => void;
  /** Read by screen readers, e.g. "Search contacts". */
  label?: string;
  placeholder?: string;
  /** Its width and place in the row from 640px up (replaces the default: pushed to the right end, 320px wide). */
  className?: string;
  /** The input's own look, for pages with their own field style (WhatsApp follow-ups). */
  inputClassName?: string;
}) {
  return (
    <div role="search" className={`relative w-full min-w-0 ${className}`}>
      <Search size={16} aria-hidden="true" className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-slate-500" />
      <input
        type="search"
        className={`${inputClassName} !pl-9 !pr-9 [&::-webkit-search-cancel-button]:hidden`}
        aria-label={label}
        placeholder={placeholder}
        maxLength={LIST_SEARCH_MAX}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Escape" && value) {
            e.preventDefault();
            onChange("");
          }
        }}
      />
      {value ? (
        <button
          type="button"
          aria-label={t("common.clearSearch")}
          title={t("common.clearSearch")}
          className="absolute right-1.5 top-1/2 grid h-7 w-7 -translate-y-1/2 place-items-center rounded-md text-slate-500 hover:bg-surface-muted hover:text-ink"
          onClick={() => onChange("")}
        >
          <X size={14} aria-hidden="true" />
        </button>
      ) : null}
    </div>
  );
}

/**
 * The search to run for what is typed: cleaned (listSearch.ts), 300 ms after the last key; at once when cleared.
 * `onSearch` runs when the term changes, in the same update (e.g. back to page 1), so no request goes out for the
 * old page with the new search.
 */
export function useSearchTerm(text: string, onSearch?: (term: string) => void): string {
  const [term, setTerm] = useState(() => cleanListSearch(text));
  const callback = useRef(onSearch);
  useEffect(() => {
    callback.current = onSearch;
  });
  useEffect(() => {
    const next = cleanListSearch(text);
    if (next === term) return;
    const t = window.setTimeout(
      () => {
        setTerm(next);
        callback.current?.(next);
      },
      next ? LIST_SEARCH_DELAY_MS : 0,
    );
    return () => window.clearTimeout(t);
  }, [text, term]);
  return term;
}

/** The box's state: `text` as typed, `term` to search with (see useSearchTerm). */
export function useListSearch(onSearch?: (term: string) => void) {
  const [text, setText] = useState("");
  const term = useSearchTerm(text, onSearch);
  return { text, setText, term };
}

/** "No results" inside a list whose search (with its filters) found nothing, with a way back. */
export function NoSearchResults({
  term,
  onClear,
  children,
  clearLabel = t("common.clearSearch"),
  card = false,
}: {
  term: string;
  onClear: () => void;
  /** Said after "Nothing matches “…”", e.g. " with this status.". */
  children?: ReactNode;
  clearLabel?: string;
  /** Draw it in its own card, where the table would be (pages without a card around the list). */
  card?: boolean;
}) {
  return (
    <div
      className={`flex flex-col items-center px-6 py-10 text-center ${card ? "rounded-xl border border-line/70 bg-surface shadow-card" : ""}`}
      role="status"
    >
      <span className="icon-chip h-12 w-12">
        <SearchX size={22} aria-hidden="true" />
      </span>
      <h3 className="mt-4 text-base font-semibold text-ink">{t("common.noResults")}</h3>
      <p className="mt-1.5 max-w-sm text-sm leading-relaxed text-slate-550">
        {term ? t("search.nothingMatches", { term }) : t("search.nothingMatchesFilters")}
        {children ?? "."}
      </p>
      <button type="button" className="btn-ghost mt-4 h-10" onClick={onClear}>
        {clearLabel}
      </button>
    </div>
  );
}

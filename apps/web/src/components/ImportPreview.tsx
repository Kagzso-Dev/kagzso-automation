import { useMemo, useState, type ReactNode } from "react";
import { useQuery } from "@tanstack/react-query";
import { IMPORT_FIELDS, industryColumn, pickIndustryColumn, readImportRows, type AiCallContactGender, type ImportColumnField, type ImportColumns, type ImportGenders, type ImportKind, type ImportRow, type SkippedRow } from "@dispatch/shared";
import { t } from "../i18n";
import { api } from "../lib/api";
import { fullNumber } from "../lib/numberFormat";
import { GenderGuessNote, ImportGenderCell, useGenderGuesses } from "./Gender";
import { OverLimitNote } from "./ImportSummary";
import { ErrorNote, Modal, Spinner } from "./ui";

// The preview every contact import shows before it saves anything: the columns (found from the headings, changeable by
// hand), each row's name and number / email / link, and the rows that will be skipped with the reason. The rows are read
// with the same shared rules as the importers (@dispatch/shared contactImportRows.ts): what is shown is what is saved.

interface PreviewData {
  filename: string;
  headers: string[];
  rows: Record<string, string>[];
  columns: ImportColumns;
  totalRows: number;
  maxRows: number;
  countryCode: string | null;
}

const LABEL: Record<Exclude<ImportColumnField, "industry">, string> = {
  name: "Name",
  last_name: "Last name (joined to Name)",
  phone: "Phone",
  email: "Email",
  business_name: "Business name",
  gender: "Gender",
  profile_url: "LinkedIn URL",
};
const labelOf = (f: ImportColumnField) => (f === "industry" ? t("contacts.industry") : LABEL[f]);
const SHOWN_ROWS = 300;
const n = (v: number) => fullNumber.format(v);
const plural = (v: number, one: string) => `${n(v)} ${one}${v === 1 ? "" : "s"}`;

type SavedNotes = Record<string, { skip?: string; saved?: true }>;

/** What the saved lists say about the file's contacts (archived, refused domain, …). A failure only hides these notes. */
export function useSavedRowNotes(kind: string, keys: string[], enabled: boolean, language?: string): SavedNotes {
  const q = useQuery({
    queryKey: ["import-preview-check", kind, language ?? "", keys],
    queryFn: () =>
      api<{ rows?: SavedNotes }>(`/api/import-preview/${kind}/check`, {
        method: "POST",
        json: { keys, ...(language ? { language } : {}) },
        notify: false,
      }).then((r) => r?.rows ?? {}),
    enabled: enabled && keys.length > 0,
    staleTime: 60_000,
    gcTime: 0,
    retry: false,
    refetchOnWindowFocus: false,
  });
  return q.data ?? {};
}

const CHECKED: readonly ImportKind[] = ["whatsapp", "email", "linkedin_assistant"];

export interface ImportPreviewProps {
  kind: ImportKind;
  /** Set = open. */
  file: File | null;
  title: string;
  onClose: () => void;
  /** Import with these columns and the genders changed by hand. The caller sends the same file with them (importForm). */
  onConfirm: (file: File, columns: ImportColumns, genders: ImportGenders) => void;
  pending?: boolean;
  error?: unknown;
  /** Start with these columns (coming back from a later step). */
  initialColumns?: ImportColumns | null;
  initialGenders?: ImportGenders | null;
  /** "Import" by default; "Next: filter" when another step follows. */
  confirmLabel?: string;
  /** More fields above the buttons (e.g. a template). */
  children?: ReactNode;
}

/** The file, the chosen columns and the genders changed by hand (by contact: number, email or link) as the importers read them. */
export function importForm(file: File, columns: ImportColumns | null | undefined, genders?: ImportGenders | null): FormData {
  const fd = new FormData();
  fd.append("file", file);
  if (columns) fd.append("columns", JSON.stringify(columns));
  if (genders && Object.keys(genders).length) fd.append("genders", JSON.stringify(genders));
  return fd;
}

export function ImportPreview(props: ImportPreviewProps) {
  return (
    <Modal open={!!props.file} onClose={props.onClose} title={props.title} wide>
      {props.file ? <PreviewBody key={`${props.file.name}-${props.file.lastModified}-${props.file.size}`} {...props} file={props.file} /> : null}
    </Modal>
  );
}

const cellOf = (row: Record<string, string> | undefined, header: string | null) => (header && row?.[header]?.trim()) || "—";

function PreviewBody({ kind, file, onClose, onConfirm, pending, error, initialColumns, initialGenders, confirmLabel = "Import", children }: ImportPreviewProps & { file: File }) {
  const [id] = useState(() => `${Date.now()}-${Math.random()}`);
  const preview = useQuery({
    queryKey: ["import-preview", kind, id],
    queryFn: () => api<PreviewData>(`/api/import-preview/${kind}`, { method: "POST", body: importForm(file, null), notify: false }),
    staleTime: Infinity,
    gcTime: 0,
    retry: false,
    refetchOnWindowFocus: false,
  });
  const p = preview.data;
  const [picked, setPicked] = useState<ImportColumns | null>(initialColumns ?? null);
  const columns = picked ?? p?.columns ?? null;
  const rows = useMemo(() => (p && columns ? readImportRows(kind, p.rows, columns, p.countryCode) : []), [kind, p, columns]);
  const keys = useMemo(() => [...new Set(rows.flatMap((r) => (r.key ? [r.key] : [])))], [rows]);
  const saved = useSavedRowNotes(kind, keys, CHECKED.includes(kind));
  const [onlySkipped, setOnlySkipped] = useState(false);
  const hasGender = IMPORT_FIELDS[kind].fields.includes("gender");
  const [genders, setGenders] = useState<Record<string, AiCallContactGender>>(initialGenders ?? {});
  // Guessed for the rows shown; the others are guessed after the import, in the background.
  const toGuess = useMemo(
    () => (hasGender ? rows.filter((r) => !r.skip && r.name && r.gender === "unspecified").slice(0, SHOWN_ROWS).map((r) => r.name) : []),
    [hasGender, rows],
  );
  const guesses = useGenderGuesses(toGuess);

  if (preview.isLoading) {
    return (
      <div className="py-6 text-center text-sm text-slate-550">
        <Spinner />
        <p className="mt-2">Reading the file…</p>
      </div>
    );
  }
  if (preview.error || !p || !columns) {
    return (
      <div>
        <ErrorNote error={preview.error ?? new Error("The file could not be read.")} />
        <div className="mt-4 flex justify-end">
          <button type="button" className="btn-ghost" onClick={onClose}>
            Cancel
          </button>
        </div>
      </div>
    );
  }

  const { key, fields: all } = IMPORT_FIELDS[kind];
  // One Industry picker covers both the industry and the business name column.
  const fields = all.filter((f) => f !== "business_name" || !all.includes("industry"));
  const reason = (r: ImportRow) => r.skip ?? (r.key ? (saved[r.key]?.skip ?? null) : null);
  const skipped = rows.filter((r) => reason(r));
  const taken = rows.length - skipped.length;
  const named = rows.filter((r) => !reason(r) && r.name).length;
  const noName = !columns.name && !columns.last_name;
  const list = onlySkipped && skipped.length > 0 ? skipped : rows;
  const keyText = (r: ImportRow) => {
    if (key === "profile_url") return r.profileUrl ?? cellOf(p.rows[r.row - 1], columns.profile_url);
    if (key === "email") return r.email ?? "—";
    return r.phone ? `+${r.phone}` : cellOf(p.rows[r.row - 1], columns.phone);
  };
  const note = (r: ImportRow) => [r.key && saved[r.key]?.saved ? "Already saved" : null, r.note].filter(Boolean).join(". ");

  return (
    <div>
      <p className="mb-3 text-sm text-slate-550">
        <b className="text-ink">{p.filename}</b>: {plural(p.totalRows, "row")}. Nothing is saved yet.
      </p>
      {p.totalRows > p.rows.length && (
        <div className="mb-3">
          <OverLimitNote totalRows={p.totalRows} maxRows={p.maxRows} skippedOverLimit={p.totalRows - p.rows.length} />
        </div>
      )}
      <div className="mb-3 grid gap-3 sm:grid-cols-3">
        {fields.map((f) => (
          <div key={f}>
            <label className="label" htmlFor={`import-col-${f}`}>
              {labelOf(f)}
              {f === key && <span className="text-crit"> *</span>}
            </label>
            <select
              id={`import-col-${f}`}
              className="input"
              value={(f === "industry" ? industryColumn(columns) : columns[f]) ?? ""}
              disabled={pending}
              onChange={(e) => {
                const header = e.target.value || null;
                setPicked(f === "industry" ? pickIndustryColumn(columns, header) : { ...columns, [f]: header });
              }}
            >
              <option value="">— not in the file —</option>
              {p.headers.map((h) => (
                <option key={h} value={h}>
                  {h}
                </option>
              ))}
            </select>
          </div>
        ))}
      </div>
      {noName && (
        <p role="note" className="mb-3 rounded-lg bg-warn-soft px-3 py-2 text-sm text-warn">
          No name column was found. Pick it under “Name”, or import without names (names already saved are kept).
        </p>
      )}
      {!columns[key] && <p className="mb-3 text-sm text-warn">Pick the {labelOf(key)} column to continue.</p>}
      <div className="mb-2 flex flex-wrap items-center gap-x-4 gap-y-1 text-xs" data-testid="import-preview-counts">
        <span className="text-ok">{plural(taken, "row")} to import</span>
        <span className="text-slate-550">{n(named)} with a name</span>
        {skipped.length > 0 && <span className="text-crit">{n(skipped.length)} skipped</span>}
        {skipped.length > 0 && (
          <label className="flex items-center gap-1.5 text-slate-550">
            <input type="checkbox" checked={onlySkipped} onChange={(e) => setOnlySkipped(e.target.checked)} />
            Show only skipped rows
          </label>
        )}
      </div>
      <div className="mb-3 max-h-72 overflow-auto rounded-lg border border-line">
        <table className="table-soft w-full min-w-[36rem] text-xs">
          <thead className="sticky top-0 z-10 bg-surface-sunken">
            <tr className="border-b border-line text-left text-slate-550">
              <th className="px-2 py-2">Row</th>
              <th className="px-2 py-2">Name</th>
              <th className="px-2 py-2">{labelOf(key)}</th>
              {kind === "email" && <th className="px-2 py-2">Phone</th>}
              {hasGender && <th className="px-2 py-2">Gender</th>}
              <th className="px-2 py-2">Result</th>
            </tr>
          </thead>
          <tbody>
            {list.slice(0, SHOWN_ROWS).map((r) => {
              const why = reason(r);
              return (
                <tr key={r.row} className={`border-b border-line-subtle last:border-0 ${why ? "bg-crit-soft" : ""}`}>
                  <td className="px-2 py-1.5 text-slate-550">{r.row}</td>
                  <td className="px-2 py-1.5">{r.name || "—"}</td>
                  <td className={`px-2 py-1.5 font-mono ${key === "phone" && r.phone ? "whitespace-nowrap" : "break-all"}`}>{keyText(r)}</td>
                  {kind === "email" && <td className="whitespace-nowrap px-2 py-1.5 font-mono">{r.phone ? `+${r.phone}` : "—"}</td>}
                  {hasGender && (
                    <td className="px-2 py-1.5">
                      {why || !r.key ? (
                        "—"
                      ) : (
                        <ImportGenderCell
                          name={r.name}
                          given={r.gender}
                          picked={genders[r.key]}
                          guesses={guesses}
                          disabled={pending}
                          onPick={(g) => setGenders((all) => ({ ...all, [r.key!]: g }))}
                        />
                      )}
                    </td>
                  )}
                  <td className={`px-2 py-1.5 ${why ? "text-crit" : "text-slate-550"}`}>{why ? `Skipped: ${why}` : note(r) || "Will be imported"}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      {list.length > SHOWN_ROWS && <p className="mb-3 text-xs text-slate-550">Showing the first {SHOWN_ROWS} rows; all rows are counted above.</p>}
      {hasGender && <GenderGuessNote guesses={guesses} />}
      {children}
      {error ? <ErrorNote error={error} /> : null}
      <div className="mt-4 flex justify-end gap-2">
        <button type="button" className="btn-ghost" onClick={onClose}>
          Cancel
        </button>
        <button type="button" className="btn-primary" disabled={!columns[key] || taken === 0 || pending} onClick={() => onConfirm(file, columns, genders)}>
          {pending ? "Working…" : `${confirmLabel} ${plural(taken, "row")}`}
        </button>
      </div>
    </div>
  );
}

/** The rows an import left out, with the reason (under its summary). */
export function SkippedRowsList({ rows, total }: { rows: SkippedRow[] | undefined; total?: number }) {
  if (!rows?.length) return null;
  const count = Math.max(total ?? 0, rows.length);
  return (
    <details className="mt-3 text-sm">
      <summary className="cursor-pointer text-accent-ink">Skipped rows and why ({n(count)})</summary>
      <ul className="mt-2 max-h-48 space-y-1 overflow-auto text-xs text-slate-550">
        {rows.map((r) => (
          <li key={`${r.row}-${r.reason}`}>
            Row {n(r.row)}
            {r.name ? ` (${r.name})` : ""}: {r.reason}
          </li>
        ))}
      </ul>
      {count > rows.length && <p className="mt-1 text-xs text-slate-550">Showing the first {n(rows.length)}.</p>}
    </details>
  );
}

/** "Last name" beside the Name column (the AI call imports): joined after the name. */
export function LastNameColumn({ headers, value, onChange }: { headers: string[]; value: string | null; onChange: (v: string | null) => void }) {
  return (
    <div className="-order-1">
      <label className="label" htmlFor="import-last-name">
        {LABEL.last_name}
      </label>
      <select id="import-last-name" className="input" value={value ?? ""} onChange={(e) => onChange(e.target.value || null)}>
        <option value="">— not mapped —</option>
        {headers.map((h) => (
          <option key={h} value={h}>
            {h}
          </option>
        ))}
      </select>
    </div>
  );
}

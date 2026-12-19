import { useEffect, useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { AI_CALL_CONTACT_GENDERS, AI_CALL_CONTACT_GENDER_LABELS, GENDER_GUESS_BATCH, cleanName, normalizeContactGender, titleFor, type AiCallContactGender } from "@dispatch/shared";
import { api } from "../lib/api";
import { useToast } from "./toast";

// A contact's gender (Sir / Mam), the same everywhere: the select with where the value came from, in the contact lists
// (saved at once, marked as set by hand) and in the import previews (sent with the import).

/** The gender fields every contact list returns (absent on an older API). */
export interface GenderValue {
  gender?: string | null;
  /** manual = set by a person or the file; llm = guessed by AI; no_name = nothing to guess from; null = not checked yet */
  genderSource?: string | null;
  genderConfidence?: number | null;
}

const percent = (v: number) => `${Math.round(v * 100)}%`;

/** Where the shown gender came from, in a few words. */
export function genderNote(v: GenderValue, hasName: boolean): string {
  const g = normalizeContactGender(v.gender);
  if (v.genderSource === "manual") return "Set by hand";
  if (v.genderSource === "llm") return g === "unspecified" ? "AI: not sure" : `AI guess${v.genderConfidence != null ? ` ${percent(v.genderConfidence)}` : ""}`;
  if (g !== "unspecified") return "";
  return hasName && v.genderSource !== "no_name" ? "Not checked yet" : "";
}

export function GenderSelect({ value, label, disabled, onChange }: { value: string | null | undefined; label: string; disabled?: boolean; onChange: (g: AiCallContactGender) => void }) {
  return (
    <select
      className="rounded-md border border-line bg-surface px-1.5 py-1 text-xs"
      aria-label={label}
      value={normalizeContactGender(value)}
      disabled={disabled}
      onChange={(e) => onChange(e.target.value as AiCallContactGender)}
    >
      {AI_CALL_CONTACT_GENDERS.map((g) => (
        <option key={g} value={g}>
          {AI_CALL_CONTACT_GENDER_LABELS[g]}
          {titleFor(g) ? ` (${titleFor(g)})` : ""}
        </option>
      ))}
    </select>
  );
}

/** The Gender cell of a contact list. A change is saved at once and is "Set by hand" from then on. */
export function GenderCell({ list, contact, name, queryKey }: { list: string; contact: GenderValue & { id: string }; name: string; queryKey: readonly unknown[] }) {
  const qc = useQueryClient();
  const toast = useToast();
  const save = useMutation({
    mutationFn: (gender: AiCallContactGender) => api<GenderValue>(`/api/gender/${list}/${contact.id}`, { method: "PATCH", json: { gender }, notify: false }),
    onSuccess: () => qc.invalidateQueries({ queryKey }),
    onError: (err) => toast.fromError(err, "Couldn't save the gender"),
  });
  const shown: GenderValue = save.isPending ? { gender: save.variables, genderSource: "manual" } : contact;
  return (
    <div className="whitespace-nowrap">
      <GenderSelect value={shown.gender} label={`Gender of ${name || "this contact"}`} disabled={save.isPending} onChange={(g) => save.mutate(g)} />
      <div className="mt-0.5 text-[11px] text-slate-550">{genderNote(shown, !!name)}</div>
    </div>
  );
}

type Guess = { gender: AiCallContactGender; confidence: number };
/** One entry per name, however it is written. */
const nameId = (name: string) => cleanName(name).toLowerCase();

/**
 * The AI's guesses for the names on screen, 50 at a time (import previews). Nothing is saved on a contact. A failure only
 * leaves the rows without a guess: `failed`, and the import goes on.
 */
export function useGenderGuesses(names: string[]) {
  const [known, setKnown] = useState<Record<string, Guess | null>>({});
  const [failed, setFailed] = useState(false);
  const todo = [...new Map(names.map((n) => [nameId(n), n] as const)).entries()].filter(([id]) => id && !(id in known)).slice(0, GENDER_GUESS_BATCH);
  const key = todo.map(([id]) => id).join("\n");
  useEffect(() => {
    if (!key || failed) return;
    let live = true;
    api<{ available?: boolean; results?: (Guess | null)[] }>("/api/gender/guess", { method: "POST", json: { names: todo.map(([, n]) => n) }, notify: false })
      .then((r) => {
        if (!live) return;
        if (!r?.available || !Array.isArray(r.results)) setFailed(true);
        setKnown((k) => ({ ...k, ...Object.fromEntries(todo.map(([id], i) => [id, r?.results?.[i] ?? null])) }));
      })
      .catch(() => live && setFailed(true));
    return () => {
      live = false;
    };
  }, [key, failed]); // eslint-disable-line react-hooks/exhaustive-deps
  return { of: (name: string): Guess | null | undefined => known[nameId(name)], failed, busy: !!key && !failed };
}
export type GenderGuesses = ReturnType<typeof useGenderGuesses>;

/** A row of an import preview: picked here, else the file's, else the AI's guess. */
export function ImportGenderCell({ name, given, picked, guesses, disabled, onPick }: { name: string; given: string | null | undefined; picked: AiCallContactGender | undefined; guesses: GenderGuesses; disabled?: boolean; onPick: (g: AiCallContactGender) => void }) {
  const file = normalizeContactGender(given);
  const guess = name && file === "unspecified" && picked === undefined ? guesses.of(name) : undefined;
  const value = picked ?? (file !== "unspecified" ? file : (guess?.gender ?? "unspecified"));
  const note =
    picked !== undefined
      ? "Set by hand"
      : file !== "unspecified"
        ? "From the file"
        : !name
          ? ""
          : guess
            ? genderNote({ gender: guess.gender, genderSource: "llm", genderConfidence: guess.confidence }, true)
            : guess === undefined && !guesses.failed
              ? "Checking…"
              : "No guess yet";
  return (
    <div className="whitespace-nowrap">
      <GenderSelect value={value} label={`Gender of ${name || "this row"}`} disabled={disabled} onChange={onPick} />
      <div className="mt-0.5 text-[11px] text-slate-550">{note}</div>
    </div>
  );
}

/** Under the preview when the AI can't answer: the import is not held up. */
export function GenderGuessNote({ guesses }: { guesses: GenderGuesses }) {
  return guesses.failed ? (
    <p className="mb-3 text-xs text-slate-550">
      The gender can&apos;t be guessed from the names right now. You can import anyway: contacts without a gender are greeted without Sir or Mam, and they are
      checked again later.
    </p>
  ) : null;
}

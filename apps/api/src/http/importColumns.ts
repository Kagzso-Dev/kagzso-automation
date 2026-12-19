// The columns picked in the import preview, sent beside the file as a JSON text field ("columns").

import { ImportColumnError, importColumnsInput, importGendersInput, type ImportColumns, type ImportGenders } from "@dispatch/shared";
import { badRequest } from "./errors.js";

/** The picked columns; null when the request has none (the importer then detects them). */
export function pickedColumns(body: unknown): Partial<ImportColumns> | null {
  const raw = (body as { columns?: unknown } | undefined)?.columns;
  if (typeof raw !== "string" || !raw.trim()) return null;
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch {
    throw badRequest("The column selection could not be read. Choose the file again.");
  }
  const r = importColumnsInput.safeParse(json);
  if (!r.success) throw badRequest("The column selection is not valid. Choose the file again.");
  return r.data;
}

/** The genders picked by hand in the preview ("genders", JSON: contact key → gender); null when there are none. */
export function pickedGenders(body: unknown): ImportGenders | null {
  const raw = (body as { genders?: unknown } | undefined)?.genders;
  if (typeof raw !== "string" || !raw.trim()) return null;
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch {
    throw badRequest("The genders could not be read. Choose the file again.");
  }
  const r = importGendersInput.safeParse(json);
  if (!r.success) throw badRequest("The genders are not valid. Choose the file again.");
  return r.data;
}

/** A picked column the file doesn't have → 400; anything else is rethrown. */
export function columnProblem(err: unknown): never {
  if (err instanceof ImportColumnError) throw badRequest(err.message);
  throw err;
}

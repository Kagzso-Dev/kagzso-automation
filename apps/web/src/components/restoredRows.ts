// After a restore (a contact from Restore, a lead from Deleted, an opt-out lifted): say so, show the list it went back
// to, and mark its row. The API puts restored rows first (apps/api/src/domain/contactRestore.ts). Every page with a
// Restore uses this hook, so they all behave the same.

import { useCallback, useEffect, useRef, useState } from "react";
import { useQueryClient, type QueryKey } from "@tanstack/react-query";
import { t } from "../i18n";
import { useToast } from "./toast";

/** How long the restored rows stay marked once they are on the screen (index.css, [data-restored]). */
const MARKED_MS = 4000;
const NONE: ReadonlySet<string> = new Set();

/** `queryKey`: the start of the page's list queries. */
export function useRestoredRows(queryKey: QueryKey) {
  const qc = useQueryClient();
  const toast = useToast();
  const [ids, setIds] = useState(NONE);
  const timer = useRef<number>();
  useEffect(() => () => window.clearTimeout(timer.current), []);

  /** `showList` goes to the first page of the list the rows are in now. `message` replaces "Contact restored". */
  async function show(restored: string[], showList: () => void, message = t("restore.done", { count: restored.length })) {
    toast.success(message);
    qc.removeQueries({ queryKey, type: "inactive" }); // pages read before the restore have the old order
    showList();
    await qc.invalidateQueries({ queryKey }); // the rows are marked in their new place, not where they were
    window.clearTimeout(timer.current);
    timer.current = undefined;
    setIds(new Set(restored));
  }

  // The first marked row to appear scrolls into view and starts the clock (a slow list is still marked when it arrives).
  const onRow = useCallback((row: HTMLElement | null) => {
    if (!row || timer.current !== undefined) return;
    row.scrollIntoView?.({ block: "center" });
    timer.current = window.setTimeout(() => {
      timer.current = undefined;
      setIds(NONE);
    }, MARKED_MS);
  }, []);

  /** Spread on each row: `<tr {...restored.row(c.id)}>`. */
  const row = (id: string) => (ids.has(id) ? { "data-restored": true, ref: onRow } : {});
  const failed = (err: unknown) => toast.fromError(err, t("restore.failed"));
  return { show, row, failed };
}

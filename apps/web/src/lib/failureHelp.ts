import { useQuery } from "@tanstack/react-query";
import { api } from "./api";

/** Shared by the boxes and the Settings switch, so flipping the switch updates every open page. */
export const FAILURE_HELP_QUERY = ["failure-help-config"];

/**
 * "Why it failed" boxes are shown (GET /api/settings/config → failureHelp: FAILURE_HELP_ENABLED on and the
 * Settings switch on). False while loading, on any error and on an older API, so a page never changes until the
 * API says so.
 */
export function useFailureHelpEnabled(): boolean {
  const q = useQuery({
    queryKey: FAILURE_HELP_QUERY,
    queryFn: () => api<{ failureHelp?: boolean; failureHelpSwitch?: boolean; failureHelpOn?: boolean }>("/api/settings/config"),
    staleTime: 5 * 60_000,
    retry: false,
  });
  return q.data?.failureHelp === true;
}

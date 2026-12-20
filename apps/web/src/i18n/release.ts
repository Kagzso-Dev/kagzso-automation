// Who gets the language switcher. Until the display languages are released (DISPLAY_LANGUAGES_RELEASED on the API,
// default false) only admins do; everyone else sees English, whatever this browser had saved before.
//
// Any error, or an API without the endpoint, counts as NOT released.

import { useQuery } from "@tanstack/react-query";
import { useLayoutEffect } from "react";
import { api } from "../lib/api";
import { useAuth } from "../lib/auth";
import { knownAccess, rememberAccess, showLanguage, startLanguage, uiLanguage } from "./index";

export const DISPLAY_LANGUAGES_API = "/api/display-languages";

function useAccess() {
  const { user } = useAuth();
  const q = useQuery({
    queryKey: ["display-languages"],
    queryFn: () => api<{ released: boolean }>(DISPLAY_LANGUAGES_API).catch(() => ({ released: false })),
    enabled: !!user,
    retry: false,
    staleTime: 5 * 60_000,
  });
  const answer = q.data && q.data.released === true;
  // Until the answer is here: what this browser was told last time, so a released language doesn't flash to English.
  const allowed = !!user && (user.role === "ADMIN" || (answer ?? knownAccess() === "released"));
  return { signedIn: !!user, answer, allowed };
}

/** May this user choose a display language? */
export const useLanguageAccess = (): boolean => useAccess().allowed;

/** For App, once: keeps the language shown in step with who is signed in. Draws nothing, and the pages don't redraw with it. */
export function LanguageRelease(): null {
  const { signedIn, answer, allowed } = useAccess();
  useLayoutEffect(() => {
    if (!signedIn) return;
    if (answer !== undefined) rememberAccess(answer ? "released" : allowed ? "admin" : null);
    const want = allowed ? startLanguage() : "en";
    // Allowed: only from English to their own language (never away from one they just picked).
    if (want !== uiLanguage() && (!allowed || uiLanguage() === "en")) void showLanguage(want).catch(() => undefined);
  }, [signedIn, allowed, answer]);
  return null;
}

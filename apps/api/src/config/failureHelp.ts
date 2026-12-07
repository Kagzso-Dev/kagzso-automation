// "Why it failed and what to do" — its own switch. Display only: it adds a help box to failed calls, WhatsApp
// messages and emails in the web app (catalogue: packages/shared/src/failureHelp.ts). It never changes a send, a
// call, a status or an outcome.
//
// Reads only its own variable, at call time, and NEVER throws.
//
//   FAILURE_HELP_ENABLED=true        the web shows a "Why it failed" box on failed items
//   unset, empty or anything else    off (default): every page is exactly as before

const ON_VALUES = ["true", "1", "yes", "on"];

/** True only when FAILURE_HELP_ENABLED says on. */
export function isFailureHelpEnabled(): boolean {
  return ON_VALUES.includes((process.env.FAILURE_HELP_ENABLED ?? "").trim().toLowerCase());
}

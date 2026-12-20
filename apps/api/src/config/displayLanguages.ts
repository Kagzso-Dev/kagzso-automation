// The app's display languages (Tamil, Hindi, Telugu, Kannada, Malayalam menus and pages): released to everyone or not.
// UI only: no data, endpoint, call or message changes.
//
// Reads only its own variable, at call time, and NEVER throws.
//
//   DISPLAY_LANGUAGES_RELEASED=true   everyone gets the language switcher, and starts in their browser's language
//   unset, empty or anything else     not released (default): only admins see the switcher; everyone else sees English

const ON_VALUES = ["true", "1", "yes", "on"];

export function areDisplayLanguagesReleased(): boolean {
  return ON_VALUES.includes((process.env.DISPLAY_LANGUAGES_RELEASED ?? "").trim().toLowerCase());
}

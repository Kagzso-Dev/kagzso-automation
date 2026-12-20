import "i18next";
import type en from "./locales/en.json";

// t() only takes keys that are in en.json, so a typing mistake fails the typecheck instead of reaching the screen.
declare module "i18next" {
  interface CustomTypeOptions {
    defaultNS: "translation";
    resources: { translation: typeof en };
    interpolationPrefix: "{";
    interpolationSuffix: "}";
  }
}

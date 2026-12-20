// The app's display language, at the bottom of the sidebar. Each language is named in its own script.

import { Globe } from "lucide-react";
import { useState } from "react";
import { t, useUiLanguage } from "./index";
import { ownName } from "./languages";
import { useLanguageAccess } from "./release";

/** Nothing for users who may not choose yet (release.ts). `compact`: only the globe, for the collapsed sidebar (clicking it opens the list). */
export function LanguageSwitcher({ compact = false }: { compact?: boolean }) {
  const { language, languages, choose } = useUiLanguage();
  const [failed, setFailed] = useState(false);
  const allowed = useLanguageAccess();
  if (!allowed) return null;
  return (
    <div className={compact ? "" : "mt-3"}>
      <div className={compact ? "ui-language-globe" : "relative"}>
        <Globe size={compact ? 16 : 14} aria-hidden="true" className={compact ? "" : "pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-slate-550"} />
        <select
          aria-label={t("language.label")}
          title={t("language.label")}
          className={compact ? "absolute inset-0 cursor-pointer opacity-0" : "ui-language-select"}
          value={language}
          onChange={(e) => {
            setFailed(false);
            choose(e.target.value).catch(() => setFailed(true));
          }}
        >
          {languages.map((code) => (
            <option key={code} value={code} lang={code}>
              {ownName(code)}
            </option>
          ))}
        </select>
      </div>
      {failed ? (
        <p role="alert" className="mt-1.5 text-xs text-crit">
          {t("language.failed")}
        </p>
      ) : null}
    </div>
  );
}

"use client";

import { useEffect } from "react";
import { Languages } from "lucide-react";
import { LanguageContext, setLocale, useLocale, useLocalePreference, useT } from "@/lib/i18n";

export function LanguageButton() {
  const zh = useLocale() === "zh-CN";
  const label = zh ? "Switch to English" : "切换到中文";
  return <button type="button" className="language-button action-icon w-auto grid-flow-col gap-1 px-2"
    aria-label={label} title={label} lang={zh ? "en" : "zh-CN"} onClick={() => setLocale(zh ? "en" : "zh-CN")}>
    <Languages aria-hidden /><span className="text-xs font-medium">{zh ? "English" : "中文"}</span>
  </button>;
}

export function LanguageProvider({ children }: { children: React.ReactNode }) {
  const locale = useLocalePreference();
  useEffect(() => { document.documentElement.lang = locale; }, [locale]);
  return <LanguageContext value={locale}><SkipLink />{children}</LanguageContext>;
}

function SkipLink() {
  const t = useT();
  return <a href="#argus-main" className="sr-only focus:not-sr-only focus:fixed focus:left-4 focus:top-4 focus:z-[100] focus:rounded-lg focus:border focus:bg-background focus:px-3 focus:py-2">
    {t("Skip to content")}
  </a>;
}

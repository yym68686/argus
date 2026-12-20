"use client";

import { useT } from "@/lib/i18n";
import { useSyncExternalStore } from "react";
import { AnimatedThemeToggler } from "@/components/magicui/animated-theme-toggler";

function subscribe(onChange: () => void) {
  const observer = new MutationObserver(onChange);
  observer.observe(document.documentElement, { attributes: true, attributeFilter: ["class"] });
  return () => observer.disconnect();
}

export function useDarkTheme() {
  return useSyncExternalStore(subscribe, () => document.documentElement.classList.contains("dark"), () => true);
}

export function ThemeButton() {
  const t = useT();
  const dark = useDarkTheme();
  return <AnimatedThemeToggler className="action-icon" aria-label={t("Toggle color theme")}
    title={dark ? t("Use light theme") : t("Use dark theme")}
    theme={dark ? "dark" : "light"} duration={330}
    onThemeChange={(theme) => {
      try { localStorage.setItem("argus-theme", theme); } catch {}
    }} />;
}

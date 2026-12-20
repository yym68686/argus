"use client";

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
  const dark = useDarkTheme();
  return <AnimatedThemeToggler className="action-icon" aria-label="Toggle color theme"
    title={dark ? "Use light theme" : "Use dark theme"}
    theme={dark ? "dark" : "light"} duration={330}
    onThemeChange={(theme) => {
      try { localStorage.setItem("argus-theme", theme); } catch {}
    }} />;
}

"use client";

import { Moon, Sun } from "lucide-react";

import { Button } from "@/components/argus-ui/controls";

export function ThemeButton() {
  return (
    <Button
      variant="ghost"
      className="w-10 px-0!"
      aria-label="Toggle color theme"
      onClick={() => {
        const dark = document.documentElement.classList.toggle("dark");
        try { localStorage.setItem("argus-theme", dark ? "dark" : "light"); } catch {}
      }}
    >
      <Sun className="hidden dark:block" aria-hidden="true" />
      <Moon className="dark:hidden" aria-hidden="true" />
    </Button>
  );
}

"use client";

import { useT } from "@/lib/i18n";
import { LanguageButton } from "@/components/argus-ui/language";
import { ThemeButton } from "@/components/argus-ui/theme-button";
import Link from "next/link";
import { ArrowLeft } from "lucide-react";
import { GridPattern } from "@/components/magicui/grid-pattern";
import { Brand } from "@/components/argus-ui/brand";

export default function NotFound() {
  const t = useT();
  return (
    <main id="argus-main" tabIndex={-1} className="relative isolate grid min-h-dvh justify-items-center content-center gap-5 overflow-hidden px-6 text-center">
      <GridPattern width={40} height={40} className="-z-10 stroke-muted-foreground/15 mask-radial-from-20% mask-radial-to-65%" />
      <div className="absolute top-5 right-5 flex gap-2"><LanguageButton /><ThemeButton /></div>
      <Brand />
      <p className="mt-4 font-mono text-6xl font-semibold tracking-tighter text-highlight">404</p>
      <h1 className="text-3xl font-semibold tracking-tight">{t("Page not found")}</h1>
      <Link className="inline-flex items-center gap-2 rounded-lg bg-primary px-4 py-2.5 font-semibold text-primary-foreground hover:brightness-105" href="/dashboard" prefetch={false}><ArrowLeft className="size-4" />{t("Back to dashboard")}</Link>
    </main>
  );
}

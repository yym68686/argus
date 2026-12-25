"use client";

import Link from "next/link";
import { LanguageButton } from "@/components/argus-ui/language";
import { useT } from "@/lib/i18n";
import { Brand } from "@/components/argus-ui/brand";
import { ThemeButton } from "@/components/argus-ui/theme-button";
import { ConsoleAccount } from "@/components/console-account";

export function ConsoleNavigation() {
  const t = useT();
  return (
    <header className="border-b bg-background">
      <div className="mx-auto flex h-[4.25rem] w-full max-w-[100rem] items-center gap-2 px-5 md:px-8 xl:px-10 [@media(max-height:560px)]:h-12">
        <Link href="/workbench" prefetch={false} aria-label={t("Argus home")} className="mr-auto inline-flex"><Brand /></Link>
        <LanguageButton />
        <ThemeButton />
        <ConsoleAccount compact />
      </div>
    </header>
  );
}
